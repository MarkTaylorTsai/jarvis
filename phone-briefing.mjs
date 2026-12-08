// 晨間簡報卡：每天早上（預設 04:00，App 裡可以改）推播一張卡給手機。
//   昨晚夜班做了什麼（YouTube「Marky AI」、LinkedIn 發了哪些）← 夜班資料夾裡的 早報.txt、夜班紀錄.md、nightshift-state.json
//   哪些背景工作完成或失敗 ← 背景工作清單（這台的、派給另一台的）
//   今天的提醒和待辦 ← 提醒與待辦（planner.json）
//   還有幾件等你決定 ← 收件匣
// 找不到的資料不亂填：那一段寫「沒有資料」，原因放在 missing。
//
// API：GET /phone/briefing（最新一張；今天還沒做就先做一張不推播的預覽）
//      GET /phone/briefing/list（最近 14 張的標題）  GET /phone/briefing/<日期>
//      POST /phone/briefing/now（馬上重做一張，{ push: true } 才推播）
//      POST /phone/briefing/settings { at: 'HH:MM', enabled }
import fs from 'node:fs';
import path from 'node:path';

const pad = (n) => String(n).padStart(2, '0');
export const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const md = (d) => `${d.getMonth() + 1}/${d.getDate()}`;
const WEEK = '日一二三四五六';
const clip = (s, n) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const PHASE_TITLE = { make: '做影片', linkedin: 'LinkedIn', upload: 'YouTube 上傳', wrapup: '數字與早報' };
const PHASE_STATUS = { done: '完成', failed: '沒做完', running: '進行中', pending: '沒開始', paused: '暫停' };

// 早報.txt 分段：【標題】開頭的行是新的一段。
export function splitReport(text) {
  const out = {};
  let cur = '';
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^【(.+?)】\s*(.*)$/.exec(line.trim());
    if (m) { cur = m[1]; out[cur] = m[2] ? [m[2]] : []; continue; }
    if (cur && line.trim()) out[cur].push(line.trim());
  }
  return out;
}

// 從早報裡找出昨晚發了哪些：YouTube 每支一行（有連結），LinkedIn 那一行。
export function nightPosts(report) {
  const parts = splitReport(report);
  const sent = parts['發了什麼'] || Object.entries(parts).find(([k]) => /發|上傳|貼文/.test(k))?.[1] || [];
  const youtube = [];
  for (const line of String(report || '').split(/\r?\n/)) {
    const url = /(https?:\/\/(?:youtu\.be|(?:www\.)?youtube\.com)\/\S+)/.exec(line)?.[1];
    if (!url || youtube.some((y) => y.url === url)) continue;
    const title = /「(.+?)」/.exec(line)?.[1] || clip(line.replace(url, ''), 80);
    const when = /排\s*([^\s，,]+\s*[^\s，,]*)/.exec(line)?.[1] || '';
    youtube.push({ title: clip(title, 100), url, kind: /shorts/i.test(url) || /^\s*Short/i.test(line) ? 'Short' : '長片', when: clip(when, 30) });
  }
  const linkedin = sent.filter((l) => /^LinkedIn/i.test(l)).map((l) => clip(l.replace(/^LinkedIn\s*[：:]\s*/i, ''), 240));
  const stuck = (parts['卡住、要你處理'] || Object.entries(parts).find(([k]) => /卡住|要你/.test(k))?.[1] || []).filter((l) => !/^\d+\.\s*其他沒有/.test(l));
  return { youtube, linkedin, stuck: stuck.map((l) => clip(l, 240)) };
}

export class Briefing {
  // o：{ dir（資料夾）, nightDir() → 夜班紀錄資料夾, nightState() → nightshift-state.json 的路徑,
  //      tasks, peer() , planner(), inbox, push(card) → 推播, now, log, defaults: { at, enabled } }
  constructor(o) {
    this.o = o;
    this.now = o.now || Date.now;
    this.log = o.log || (() => {});
    this.file = path.join(o.dir, 'phone', 'briefing.json');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.state = { at: o.defaults?.at || '04:00', enabled: o.defaults?.enabled !== false, cards: [], lastDay: '' };
    try { Object.assign(this.state, JSON.parse(fs.readFileSync(this.file, 'utf8'))); } catch {}
    this.timer = null;
  }
  save() {
    this.state.cards = this.state.cards.slice(-14);
    try { const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(this.state, null, 1)); fs.renameSync(tmp, this.file); } catch (e) { this.log('晨間簡報存不進去：' + e.message); }
  }

  start() { this.stop(); this.timer = setInterval(() => this.tick().catch((e) => this.log('晨間簡報出錯：' + e.message)), 30000); this.timer.unref?.(); setTimeout(() => this.tick().catch(() => {}), 5000).unref?.(); }
  stop() { clearInterval(this.timer); this.timer = null; }

  // 到了設定的時間、今天還沒送：做一張、推播。Jarvis 晚開機的話，6 小時內補送，超過就不補。
  async tick(t = this.now()) {
    if (!this.state.enabled) return false;
    const d = new Date(t), today = dayOf(d);
    if (this.state.lastDay === today) return false;
    const [h, m] = this.state.at.split(':').map(Number);
    const due = new Date(d); due.setHours(h, m, 0, 0);
    if (t < due.getTime() || t - due.getTime() > 6 * 3600e3) return false;
    this.state.lastDay = today;
    this.save();
    const card = this.make(t);
    try { await this.o.push?.(card); } catch (e) { this.log('晨間簡報推播失敗（不重送）：' + e.message); }
    return card;
  }

  make(t = this.now(), save = true) {
    const card = this.build(t);
    if (save) {
      this.state.cards = this.state.cards.filter((c) => c.id !== card.id);
      this.state.cards.push(card);
      this.save();
    }
    return card;
  }

  readNight(night) {
    const out = { night, report: '', log: '', phases: null, missing: [] };
    const dir = this.o.nightDir ? path.join(this.o.nightDir(), night) : '';
    if (!dir) { out.missing.push('不知道夜班紀錄放在哪裡（設定檔的 nightshift.logDir）'); return out; }
    try { out.report = fs.readFileSync(path.join(dir, '早報.txt'), 'utf8').trim(); } catch { out.missing.push(`${night} 晚上的早報.txt 還沒有（夜班 03:10 才開始寫，或那晚沒開夜班）`); }
    try { out.log = fs.readFileSync(path.join(dir, '夜班紀錄.md'), 'utf8'); } catch {}
    try { out.phases = JSON.parse(fs.readFileSync(this.o.nightState(), 'utf8')).nights?.[night]?.phases || null; } catch {}
    return out;
  }

  build(t = this.now()) {
    const d = new Date(t);
    const y = new Date(d); y.setDate(y.getDate() - 1);
    const night = dayOf(y);
    const missing = [];
    const sections = [];

    // 1. 昨晚夜班
    const n = this.readNight(night);
    missing.push(...n.missing);
    const posts = nightPosts(n.report);
    if (!n.report && n.log) {             // 沒有早報：從夜班紀錄撈發過的連結
      for (const m of n.log.matchAll(/(https?:\/\/(?:youtu\.be|(?:www\.)?youtube\.com)\/\S+)/g)) if (!posts.youtube.some((x) => x.url === m[1])) posts.youtube.push({ title: '（標題見夜班紀錄）', url: m[1], kind: /shorts/.test(m[1]) ? 'Short' : '長片', when: '' });
    }
    const night1 = [];
    if (posts.youtube.length) for (const v of posts.youtube) night1.push({ text: `YouTube ${v.kind}：「${v.title}」${v.when ? '，排 ' + v.when : ''}`, url: v.url, icon: v.kind === 'Short' ? 'play.rectangle.on.rectangle' : 'play.rectangle' });
    else night1.push({ text: n.report ? 'YouTube：昨晚的早報裡沒有新影片' : 'YouTube：沒有資料', icon: 'questionmark.circle' });
    if (posts.linkedin.length) for (const l of posts.linkedin) night1.push({ text: 'LinkedIn：' + l, icon: 'text.bubble' });
    else { night1.push({ text: 'LinkedIn：沒有資料', icon: 'questionmark.circle' }); if (n.report) missing.push('早報裡沒有 LinkedIn 那一行'); }
    if (n.phases) night1.push({ text: '各段：' + Object.entries(n.phases).map(([k, v]) => `${PHASE_TITLE[k] || k} ${PHASE_STATUS[v.status] || v.status}`).join('、'), icon: 'list.bullet' });
    else missing.push(`找不到 ${night} 晚上的夜班狀態`);
    for (const s of posts.stuck) night1.push({ text: '要你處理：' + s.replace(/^\d+\.\s*/, ''), icon: 'exclamationmark.triangle', warn: true });
    sections.push({ key: 'night', title: `昨晚夜班（${md(y)}）`, lines: night1 });

    // 2. 背景工作：上一張簡報之後（最多 24 小時）結束的，加上還在跑的
    const prev = this.state.cards.filter((c) => c.at < t).slice(-1)[0];
    const since = Math.max(t - 24 * 3600e3, prev ? prev.at : 0);
    const tasks = [];
    for (const x of this.o.tasks?.list || []) {
      if (x.status === 'running') tasks.push({ text: `進行中：「${x.title}」`, icon: 'hourglass' });
      else if ((x.ended || 0) >= since) tasks.push({ text: `${x.status === 'done' ? '完成' : x.status === 'cancelled' ? '取消' : '失敗'}：「${x.title}」${x.status === 'failed' && x.error ? '（' + clip(x.error, 60) + '）' : ''}`, icon: x.status === 'done' ? 'checkmark.circle' : x.status === 'cancelled' ? 'minus.circle' : 'exclamationmark.triangle', warn: x.status === 'failed' });
    }
    const p = this.o.peer?.();
    for (const x of p?.state?.sent || []) {
      if (x.status === 'running') tasks.push({ text: `${p.o.peerName} 進行中：「${x.title}」`, icon: 'hourglass' });
      else if ((x.ended || 0) >= since) tasks.push({ text: `${p.o.peerName} ${x.status === 'done' ? '完成' : '失敗'}：「${x.title}」`, icon: x.status === 'done' ? 'checkmark.circle' : 'exclamationmark.triangle', warn: x.status !== 'done' });
    }
    const doneN = tasks.filter((x) => x.icon === 'checkmark.circle').length, failN = tasks.filter((x) => x.warn).length;
    sections.push({ key: 'tasks', title: '背景工作', lines: tasks.length ? tasks : [{ text: '這段時間沒有背景工作', icon: 'checkmark.circle' }] });

    // 3. 今天的提醒和待辦
    const today = [];
    const pl = this.o.planner?.();
    if (pl) {
      const end = new Date(d); end.setHours(23, 59, 59, 999);
      for (const r of pl.reminders()) if (r.at <= end.getTime()) today.push({ text: `${hm(r.at)} 提醒：${r.text}`, icon: 'bell' });
      for (const x of pl.todos().slice(0, 10)) today.push({ text: '待辦：' + x.text, icon: 'circle' });
    } else missing.push('讀不到提醒和待辦');
    sections.push({ key: 'today', title: '今天', lines: today.length ? today : [{ text: '今天沒有提醒，待辦清單是空的', icon: 'checkmark.circle' }] });

    // 4. 等你決定
    const open = this.o.inbox?.open() || [];
    sections.push({ key: 'inbox', title: '等你決定', count: open.length,
      lines: open.length ? open.slice(0, 5).map((x) => ({ text: x.title, icon: 'questionmark.bubble' })) : [{ text: '沒有等你決定的事', icon: 'checkmark.circle' }] });

    const yt = posts.youtube.length, reminders = today.filter((x) => x.icon === 'bell').length;
    const summary = `YouTube ${yt} 支、LinkedIn ${posts.linkedin.length ? (/^(沒發|沒有發|未發|沒有更新)/.test(posts.linkedin[0]) ? '沒發' : '有更新') : '沒資料'}｜工作完成 ${doneN}、失敗 ${failN}｜今天提醒 ${reminders}｜待決定 ${open.length}`;
    const speech = [
      `早安，這是 ${d.getMonth() + 1} 月 ${d.getDate()} 日的晨間簡報。`,
      yt ? `昨晚夜班 YouTube 做了 ${yt} 支：${posts.youtube.map((v) => v.title).slice(0, 4).join('；')}。` : '昨晚夜班沒有 YouTube 的資料。',
      posts.linkedin.length ? 'LinkedIn：' + posts.linkedin.join('；') : 'LinkedIn 沒有資料。',
      posts.stuck.length ? `要你處理的有 ${posts.stuck.length} 件：${posts.stuck.map((s) => s.replace(/^\d+\.\s*/, '')).join('；')}` : '',
      tasks.length ? `背景工作完成 ${doneN} 件、失敗 ${failN} 件。` : '這段時間沒有背景工作。',
      today.length ? `今天有 ${reminders} 個提醒、${today.length - reminders} 件待辦。` + today.slice(0, 5).map((x) => x.text).join('；') : '今天沒有提醒和待辦。',
      open.length ? `還有 ${open.length} 件等你決定。` : '沒有等你決定的事。',
    ].filter(Boolean).join('\n');
    return { id: dayOf(d), at: t, title: `晨間簡報 ${md(d)}（週${WEEK[d.getDay()]}）`, summary, sections, speech, full: n.report || '', night, missing };
  }

  latest() { return this.state.cards.slice(-1)[0] || null; }

  routes() {
    return async (method, p, query, dev, body) => {
      if (!p.startsWith('/phone/briefing')) return null;
      const settings = { at: this.state.at, enabled: this.state.enabled };
      if (method === 'GET' && p === '/phone/briefing') {
        const today = dayOf(new Date(this.now()));
        const c = this.latest();
        return { code: 200, body: { settings, preview: !c || c.id !== today, card: c && c.id === today ? c : this.make(this.now(), false) } };
      }
      if (method === 'GET' && p === '/phone/briefing/list') return { code: 200, body: { settings, cards: this.state.cards.map((c) => ({ id: c.id, at: c.at, title: c.title, summary: c.summary })).reverse() } };
      const m = /^\/phone\/briefing\/(\d{4}-\d{2}-\d{2})$/.exec(p);
      if (method === 'GET' && m) { const c = this.state.cards.find((x) => x.id === m[1]); return c ? { code: 200, body: { settings, card: c } } : { code: 404, body: { error: '那天沒有簡報' } }; }
      let b = {};
      try { b = JSON.parse(Buffer.from(body || '').toString('utf8') || '{}'); } catch { return { code: 400, body: { error: '格式不對' } }; }
      if (method === 'POST' && p === '/phone/briefing/now') {
        const c = this.make();
        if (b.push === true) { try { await this.o.push?.(c); } catch (e) { return { code: 502, body: { error: '推播失敗：' + e.message, card: c } }; } }
        return { code: 200, body: { settings, card: c } };
      }
      if (method === 'POST' && p === '/phone/briefing/settings') {
        if (b.at !== undefined) {
          const mm = /^(\d{1,2}):(\d{2})$/.exec(String(b.at));
          if (!mm || Number(mm[1]) > 23 || Number(mm[2]) > 59) return { code: 400, body: { error: '時間格式要像 04:00' } };
          this.state.at = `${pad(Number(mm[1]))}:${mm[2]}`;
          // 改到今天還沒到的時間：今天就照新時間再送一次
          const t = this.now(), due = new Date(t); due.setHours(Number(mm[1]), Number(mm[2]), 0, 0);
          if (due.getTime() > t && this.state.lastDay === dayOf(new Date(t))) this.state.lastDay = '';
        }
        if (b.enabled !== undefined) this.state.enabled = !!b.enabled;
        this.save();
        return { code: 200, body: { settings: { at: this.state.at, enabled: this.state.enabled } } };
      }
      return null;
    };
  }
}
