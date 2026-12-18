// 鎖定畫面小工具和即時動態（E）：
//   小工具：GET /phone/summary → 進行中的工作數、待決定件數、主機狀態摘要。數字變了就送一則「背景推播」叫醒 App 更新小工具
//          （不跳通知；Apple 會限制次數，這裡最多兩分鐘一次）。
//   即時動態：長時間的背景工作（跑超過 startAfter，預設 2 分鐘）在鎖定畫面和動態島顯示標題和目前步驟。
//     - App 把「遠端開始」的權杖（iOS 17.2 起才有）交給電腦：POST /phone/activity { kind: 'start-token', token }
//       電腦就能在工作跑久了的時候直接用推播開一個即時動態。
//     - 即時動態開起來之後，App 把那一個的更新權杖交給電腦：POST /phone/activity { kind: 'update-token', task, token }
//       之後每多做一步就用 liveactivity 推播更新（同一件最多 20 秒一次），做完推「結束」，15 分鐘後從鎖定畫面消失。
//     - App 關掉某一個：POST /phone/activity { kind: 'ended', task }
import fs from 'node:fs';
import path from 'node:path';
import { pushRaw, backgroundAll, deadToken } from './phone-push.mjs';
import { phoneStep } from './tasks.mjs';

const STATUS_TEXT = { running: '進行中', done: '完成', failed: '沒有完成', cancelled: '已取消' };
const clip = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
export const ATTRIBUTES_TYPE = 'JarvisTaskAttributes';

export function glance({ phone, apns, tasks, inbox, hosts, log = () => {}, now = Date.now, startAfter = 120000, updateGap = 20000, bgGap = 120000, name = '' }) {
  const getApns = () => (typeof apns === 'function' ? apns() : apns);
  const file = path.join(phone.dir, 'live-activity.json');
  let st = { start: {}, acts: {} };
  try { st = { ...st, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch {}
  const save = () => { try { fs.writeFileSync(file, JSON.stringify(st, null, 1)); } catch (e) { log('即時動態存不進去：' + e.message); } };

  const summary = () => {
    const run = tasks?.running?.() || [];
    const h = hosts?.view?.() || { summary: { total: 0, bad: 0, text: '還沒檢查過' }, checks: [] };
    const bad = (h.checks || []).filter((x) => x.state === 'bad');
    return {
      computer: name || phone.o?.name || '', at: now(),
      running: run.length, runningTitles: run.slice(0, 3).map((t) => clip(t.title, 30)),
      pending: inbox?.openCount?.() || 0, pendingTitles: (inbox?.open?.() || []).slice(0, 3).map((x) => clip(x.title, 40)),
      hosts: { total: h.summary.total, bad: h.summary.bad, ok: h.summary.total - h.summary.bad, text: h.summary.text, badNames: bad.map((x) => x.name), owner: h.owner?.who || '' },
    };
  };

  // ── 小工具：數字變了就背景推播（最多 bgGap 一次，期間的變化合成最後一次） ──
  let lastSig = '', lastBg = 0, bgTimer = null;
  const sigOf = (s) => JSON.stringify([s.running, s.pending, s.hosts.bad, s.hosts.total]);
  const changed = () => {
    if (bgTimer) return;
    const wait = Math.max(0, lastBg + bgGap - now());
    bgTimer = setTimeout(async () => {
      bgTimer = null;
      const s = summary(), sig = sigOf(s);
      if (sig === lastSig) return;
      lastSig = sig; lastBg = now();
      phone.broadcast?.({ type: 'summary', summary: s });
      try { await backgroundAll({ phone, apns: getApns, log }, s); } catch (e) { log('小工具背景推播失敗：' + e.message); }
    }, wait);
    bgTimer.unref?.();
  };

  // ── 即時動態 ──
  const topic = () => (getApns()?.bundleId || 'uk.marktsai.jarvis') + '.push-type.liveactivity';
  const stateOf = (t) => {
    const last = (t.steps || []).slice(-1)[0];
    return { title: clip(t.title, 40), step: clip((last && phoneStep(last)) || (t.status === 'running' ? '剛開始，還在想' : ''), 60), steps: (t.steps || []).length,
      status: t.status, statusText: STATUS_TEXT[t.status] || t.status, startedAt: Math.floor(t.started / 1000), endedAt: t.ended ? Math.floor(t.ended / 1000) : 0 };
  };
  const send = async (token, payload, priority, key) => {
    const a = getApns();
    if (!a) return { status: 0 };
    try {
      const r = await pushRaw(a, token, { type: 'liveactivity', topic: topic(), priority, payload });
      if (r.status !== 200) log(`即時動態推播 ${r.status} ${r.reason || ''}（${key}）`);
      return r;
    } catch (e) { log('即時動態推播失敗：' + e.message); return { status: 0 }; }
  };
  const startFor = async (t) => {
    const key = 't' + t.id;
    if (st.acts[key]?.startedAt) return;
    const tokens = Object.entries(st.start).filter(([dev]) => phone.devices.has(dev));
    if (!tokens.length) return;
    st.acts[key] = { ...(st.acts[key] || {}), startedAt: now() };
    save();
    const ts = Math.floor(now() / 1000);
    for (const [dev, token] of tokens) {
      const r = await send(token, { aps: { timestamp: ts, event: 'start', 'content-state': stateOf(t), 'attributes-type': ATTRIBUTES_TYPE,
        attributes: { computer: name || phone.o?.name || '', computerId: phone.id, task: key }, alert: { title: 'Jarvis 背景工作', body: clip(t.title, 60) } } }, 10, key);
      if (deadToken(r)) { delete st.start[dev]; save(); }
    }
    log(`即時動態：開始顯示「${clip(t.title, 30)}」`);
  };
  const update = async (t, final = false) => {
    const key = 't' + t.id, a = st.acts[key];
    if (!a?.token) return;
    if (!final && now() - (a.sentAt || 0) < updateGap) { a.dirty = true; return; }
    a.sentAt = now(); a.dirty = false;
    const ts = Math.floor(now() / 1000);
    const aps = { timestamp: ts, event: final ? 'end' : 'update', 'content-state': stateOf(t) };
    if (final) aps['dismissal-date'] = ts + 15 * 60;
    const r = await send(a.token, { aps }, final ? 10 : 5, key);
    if (final || deadToken(r)) { delete st.acts[key]; }
    save();
  };

  const onStep = (t) => update(t);
  const onFinished = (t) => { update(t, true); changed(); };
  tasks?.on?.('step', onStep);
  tasks?.on?.('finished', onFinished);
  tasks?.on?.('change', changed);
  inbox?.on?.('change', changed);
  // 每 15 秒看一下：跑超過 startAfter 的開一個即時動態；被節流擋下的更新補送。
  const tick = setInterval(() => scan(), 15000);
  const scan = () => {
    for (const t of tasks?.running?.() || []) {
      if (now() - t.started >= startAfter) startFor(t).catch(() => {});
      const a = st.acts['t' + t.id];
      if (a?.dirty && now() - (a.sentAt || 0) >= updateGap) update(t).catch(() => {});
    }
    if (sigOf(summary()) !== lastSig) changed();      // 主機狀態變了也要更新小工具
  };
  tick.unref?.();

  const routes = async (method, p, query, dev, body) => {
    if (method === 'GET' && p === '/phone/summary') return { code: 200, body: summary() };
    if (method !== 'POST' || p !== '/phone/activity') return null;
    let b;
    try { b = JSON.parse(Buffer.from(body || '').toString('utf8') || '{}'); } catch { return { code: 400, body: { error: '格式不對' } }; }
    const token = String(b.token || '');
    if (b.kind !== 'ended' && !/^[0-9a-f]{32,400}$/i.test(token)) return { code: 400, body: { error: '權杖格式不對' } };
    if (b.kind === 'start-token') { st.start[dev] = token; save(); return { code: 200, body: { ok: true } }; }
    const key = String(b.task || '');
    if (!/^t\d{1,9}$/.test(key)) return { code: 400, body: { error: '工作編號不對' } };
    if (b.kind === 'update-token') {
      st.acts[key] = { ...(st.acts[key] || {}), token, device: dev, startedAt: st.acts[key]?.startedAt || now() };
      save();
      const t = tasks?.get?.(Number(key.slice(1)));
      if (t && t.status !== 'running') await update(t, true);     // 工作在交權杖之前就做完了：直接結束
      else if (t) { st.acts[key].sentAt = 0; await update(t); }
      return { code: 200, body: { ok: true } };
    }
    if (b.kind === 'ended') { delete st.acts[key]; save(); return { code: 200, body: { ok: true } }; }
    return { code: 400, body: { error: '不認得的種類' } };
  };

  return {
    routes, summary, changed, scan,
    stop: () => { clearInterval(tick); clearTimeout(bgTimer); tasks?.off?.('step', onStep); tasks?.off?.('finished', onFinished); tasks?.off?.('change', changed); inbox?.off?.('change', changed); },
    state: () => st,
  };
}
