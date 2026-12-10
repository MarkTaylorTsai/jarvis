// 主機狀態燈：每 5 分鐘（可設定 5～10 分鐘）看一次這些服務正不正常，手機 App 一眼看到。
//   DGX：用 ssh 跑一段「只看不動」的指令（GPU、記憶體、即時翻譯的三個常駐程式在不在、兩個模型服務回不回應）
//   即時翻譯網站：translate.pbgo-drts.com、livetrans.pb-go.org 的 /healthz
//   兩台電腦的 Jarvis：手機連進來的公開網址有沒有回應（沒簽章應該回 401，回了就表示活著）
//   DGX 現在給誰用：平常只給即時翻譯；每晚 18:00 到隔天 06:15 讓給台電法律案（這段時間模型服務停掉是正常的，不算異常）
// 狀態從正常變異常（連續兩次才算，避免網路抖一下就吵）、或恢復正常時推播；同一個問題不重複推。
// 這裡絕對不重開、停止或修改任何服務：DGX 上只讀檔案、看程序表、對本機的健康檢查網址發 GET。
//
// 設定（config.json 的 phone.hosts，可以不寫）：{ minutes: 5～10, enabled: false 就整個關掉, dgx, lend, sites, jarvis }
// API：GET /phone/hosts  → { at, minutes, owner, summary, checks }
//      POST /phone/hosts/check → 馬上看一次（30 秒內最多一次）
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';

const pad = (n) => String(n).padStart(2, '0');
const mins = (s) => { const [h, m] = String(s).split(':').map(Number); return h * 60 + m; };
const hm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

export const HOST_DEFAULTS = {
  minutes: 5,
  dgx: { host: 'y2kk@100.126.144.18', key: path.join(os.homedir(), '.ssh', 'realtime_translate_poc_ed25519'), dir: '~/ai/projects/realtime-translate-poc', ports: { 18782: '語音辨識（Breeze）', 18785: '翻譯（Gemma）' }, minFreeGiB: 10 },
  lend: { from: '18:00', to: '06:15', who: '台電法律案', normal: '即時翻譯' },
  sites: [
    { id: 'translate', name: '即時翻譯網站（translate.pbgo-drts.com）', url: 'https://translate.pbgo-drts.com/healthz' },
    { id: 'livetrans', name: '口譯筆記網站（livetrans.pb-go.org）', url: 'https://livetrans.pb-go.org/healthz' },
  ],
  jarvis: [
    { id: 'jarvis-windows', name: 'Windows 的 Jarvis', url: 'https://jarvis.marktsai.uk/phone/me' },
    { id: 'jarvis-mac', name: 'Mac 的 Jarvis', url: 'https://jarvis-mac-line.belult.app/phone/me' },
  ],
};

// DGX 上跑的指令：全部只讀。程序在不在用 pgrep 看指令列，不送任何訊號。
export function dgxScript(c) {
  const ports = Object.keys(c.ports).map((p) => `echo "PORT_${p}=$(curl -s -m4 -o /dev/null -w '%{http_code}' http://127.0.0.1:${p}/health)"`).join('\n');
  return `set +e
echo "GPU=$(nvidia-smi --query-gpu=utilization.gpu,temperature.gpu --format=csv,noheader,nounits 2>/dev/null | head -1)"
awk '/MemTotal/{t=$2}/MemAvailable/{a=$2}END{printf "MEM=%.1f/%.1f\\n", a/1048576, t/1048576}' /proc/meminfo
${ports}
# 用程序的指令列找（pid 檔有時是舊的）。指令是從 stdin 餵進來的，ssh 那一行只有 bash -s，不會被自己比對到。
chk() { if pgrep -u "$(id -u)" -f "$2" >/dev/null 2>&1; then echo "PID_$1=up"; else echo "PID_$1=down"; fi; }
chk server 'python[^ ]* serve/server[.]py( |$)'
chk edge 'python[^ ]* serve/edge_proxy[.]py'
chk cloudflared-named 'cloudflared .*cloudflared-named[.]yml'
echo "LOAD=$(cut -d' ' -f1 /proc/loadavg)"
echo "END=1"`;
}

const PROC_NAME = { server: '網站主程式', edge: '連線轉接', 'cloudflared-named': '對外通道' };

// 看 DGX 回來的文字，判斷正不正常。lent：現在是不是讓給別的案子的時段（模型服務停掉不算異常）。
export function readDgx(out, c, lent) {
  const kv = {};
  for (const line of String(out || '').split(/\r?\n/)) { const m = /^([A-Z_a-z0-9-]+)=(.*)$/.exec(line.trim()); if (m) kv[m[1]] = m[2].trim(); }
  if (!kv.END) return { ok: false, text: '連不上 DGX，或指令沒跑完', details: [] };
  const details = [], bad = [];
  const [util, temp] = String(kv.GPU || '').split(',').map((s) => s.trim());
  if (util) details.push({ label: 'GPU 使用率', value: `${util}%${temp ? `，${temp}°C` : ''}` });
  const [free, total] = String(kv.MEM || '').split('/').map(Number);
  if (Number.isFinite(free)) {
    details.push({ label: '可用記憶體', value: `${free.toFixed(0)} / ${total.toFixed(0)} GB` });
    if (free < c.minFreeGiB) bad.push(`可用記憶體只剩 ${free.toFixed(1)} GB`);
  }
  for (const n of ['server', 'edge', 'cloudflared-named']) {
    const up = kv['PID_' + n] === 'up';
    details.push({ label: PROC_NAME[n], value: up ? '在跑' : '沒在跑', ok: up });
    if (!up) bad.push(PROC_NAME[n] + '沒在跑');
  }
  for (const [p, name] of Object.entries(c.ports)) {
    const code = kv['PORT_' + p] || '000', up = code === '200';
    details.push({ label: name, value: up ? '正常回應' : lent ? '停著（讓出時段，正常）' : `沒回應（${code}）`, ok: up || lent });
    if (!up && !lent) bad.push(name + '沒回應');
  }
  if (kv.LOAD) details.push({ label: '系統負載', value: kv.LOAD });
  return { ok: !bad.length, text: bad.length ? bad.join('、') : lent ? '正常（模型服務照排程讓出）' : '正常', details };
}

// 現在 DGX 給誰用（照排程）。
export function dgxOwner(t, lend) {
  const d = new Date(t), m = d.getHours() * 60 + d.getMinutes(), a = mins(lend.from), b = mins(lend.to);
  const lent = a > b ? m >= a || m < b : m >= a && m < b;
  const next = new Date(d);
  const [h, mi] = (lent ? lend.to : lend.from).split(':').map(Number);
  next.setHours(h, mi, 0, 0);
  if (next.getTime() <= t) next.setDate(next.getDate() + 1);
  return { lent, who: lent ? lend.who : lend.normal, until: next.getTime(), text: lent ? `讓給${lend.who}，${hm(next)} 還給即時翻譯` : `${lend.normal}專用，${hm(next)} 起讓給${lend.who}`, schedule: `每晚 ${lend.from} 到隔天 ${lend.to} 讓給${lend.who}，其他時間只給${lend.normal}` };
}

function sshRun(c, script, timeout = 40000) {
  return new Promise((resolve) => {
    execFile('ssh', ['-i', c.key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', 'StrictHostKeyChecking=yes', c.host, 'bash -s'],
      { timeout, windowsHide: true, maxBuffer: 1e6 }, (e, out, err) => resolve({ out: String(out || ''), err: e ? String(err || e.message).trim().slice(0, 200) : '' }))
      .stdin.end(script);
  });
}

async function httpCheck(url, timeoutMs = 12000) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'manual', headers: { 'user-agent': 'jarvis-status/1' } });
    let body = '';
    try { body = (await r.text()).slice(0, 2000); } catch {}
    return { status: r.status, body, ms: Date.now() - t0 };
  } catch (e) { return { status: 0, error: e.name === 'TimeoutError' ? '逾時' : e.message, ms: Date.now() - t0 }; }
}

export class HostWatch {
  // o：{ dir, cfg() → 覆蓋 HOST_DEFAULTS 的設定, push({ title, body }), log, now, run: { ssh, http }（測試用） }
  constructor(o) {
    this.o = o;
    this.now = o.now || Date.now;
    this.log = o.log || (() => {});
    this.ssh = o.run?.ssh || sshRun;
    this.http = o.run?.http || httpCheck;
    this.file = path.join(o.dir, 'phone', 'hosts.json');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.state = { checks: {}, at: 0 };
    try { this.state = { ...this.state, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; } catch {}
    this.busy = null;
    this.timer = null;
  }
  c() {
    const u = this.o.cfg?.() || {};
    const c = { ...HOST_DEFAULTS, ...u, dgx: { ...HOST_DEFAULTS.dgx, ...(u.dgx || {}) }, lend: { ...HOST_DEFAULTS.lend, ...(u.lend || {}) } };
    c.minutes = Math.min(10, Math.max(5, Number(c.minutes) || 5));
    return c;
  }
  save() { try { fs.writeFileSync(this.file, JSON.stringify(this.state, null, 1)); } catch (e) { this.log('主機狀態存不進去：' + e.message); } }

  start() {
    this.stop();
    if (this.c().enabled === false) return;            // 設定 phone.hosts.enabled = false：這台不檢查（例如 Mac，交給 Windows 那台看）
    const loop = () => { this.timer = setTimeout(async () => { await this.check().catch((e) => this.log('主機狀態檢查出錯：' + e.message)); loop(); }, this.c().minutes * 60000); this.timer.unref?.(); };
    setTimeout(() => this.check().catch(() => {}), 20000).unref?.();
    loop();
  }
  stop() { clearTimeout(this.timer); this.timer = null; }

  check() {
    if (!this.busy) this.busy = this.run().finally(() => { this.busy = null; });
    return this.busy;
  }

  async run() {
    const c = this.c(), t = this.now();
    const owner = dgxOwner(t, c.lend);
    const results = [];
    const tasks = [];
    tasks.push((async () => {
      const r = await this.ssh(c.dgx, dgxScript(c.dgx));
      const x = readDgx(r.out, c.dgx, owner.lent);
      if (!r.out && r.err) x.text = '連不上 DGX：' + r.err.replace(/\s+/g, ' ').slice(0, 120);
      x.details.unshift({ label: '現在給誰用', value: owner.text });
      results.push({ id: 'dgx', name: 'DGX 超級電腦', group: 'DGX', ...x });
    })());
    for (const s of c.sites) tasks.push((async () => {
      const r = await this.http(s.url);
      let j = null; try { j = JSON.parse(r.body || ''); } catch {}
      const ok = r.status === 200 && (!j || j.status === 'ok');
      const details = [{ label: '回應時間', value: r.ms + ' 毫秒' }];
      if (j && Number.isFinite(j.sessions)) details.push({ label: '正在進行的場次', value: String(j.sessions) });
      results.push({ id: s.id, name: s.name, group: '即時翻譯網站', ok, text: ok ? '正常' : r.status ? `回應不正常（${r.status}${j?.status ? '，' + j.status : ''}）` : '連不上：' + (r.error || ''), details });
    })());
    for (const s of c.jarvis) tasks.push((async () => {
      const r = await this.http(s.url);
      const ok = r.status === 401 || r.status === 200;   // 沒簽章回 401 就表示手機伺服器和通道都活著
      results.push({ id: s.id, name: s.name, group: 'Jarvis', ok, text: ok ? '正常' : r.status ? `回應不正常（${r.status}）` : '連不上：' + (r.error || ''), details: [{ label: '回應時間', value: r.ms + ' 毫秒' }] });
    })());
    await Promise.all(tasks);
    const order = ['dgx', ...c.sites.map((s) => s.id), ...c.jarvis.map((s) => s.id)];
    results.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    const alerts = [];
    for (const x of results) {
      const prev = this.state.checks[x.id] || { state: 'ok', fails: 0, since: t };
      const fails = x.ok ? 0 : (prev.fails || 0) + 1;
      // 連續兩次異常才算異常；恢復一次就算恢復。
      const state = x.ok ? 'ok' : fails >= 2 ? 'bad' : prev.state === 'bad' ? 'bad' : 'ok';
      const since = state !== prev.state ? t : prev.since || t;
      if (state === 'bad' && prev.state !== 'bad') alerts.push({ x, kind: 'down' });
      if (state === 'ok' && prev.state === 'bad') alerts.push({ x, kind: 'up', was: prev.text });
      Object.assign(x, { state, since, fails, checkedAt: t, flaky: !x.ok && state === 'ok' });
      this.state.checks[x.id] = { state, since, fails, text: x.text };
    }
    this.state.at = t;
    this.state.last = results;
    this.state.owner = owner;
    this.save();
    for (const a of alerts) {
      const title = a.kind === 'down' ? `異常：${a.x.name}` : `恢復正常：${a.x.name}`;
      const body = a.kind === 'down' ? a.x.text : `${hm(t)} 恢復正常${a.was ? `（剛才是：${a.was}）` : ''}`;
      this.log(`主機狀態：${title}｜${body}`);
      try { await this.o.push?.({ title, body, id: a.x.id }); } catch (e) { this.log('主機狀態推播失敗（不重送）：' + e.message); }
    }
    return this.view();
  }

  view() {
    const checks = (this.state.last || []).map((x) => ({ ...x, statusText: x.state === 'bad' ? '異常' : x.flaky ? '剛剛沒回應，再確認中' : '正常' }));
    const bad = checks.filter((x) => x.state === 'bad');
    const owner = dgxOwner(this.now(), this.c().lend);
    return { at: this.state.at, minutes: this.c().minutes, owner,
      summary: { total: checks.length, ok: checks.length - bad.length, bad: bad.length, text: !checks.length ? '還沒檢查過' : bad.length ? `${bad.length} 項異常：${bad.map((x) => x.name).join('、')}` : `${checks.length} 項都正常` },
      checks };
  }

  routes() {
    return async (method, p) => {
      if (!p.startsWith('/phone/hosts') || this.c().enabled === false) return null;   // 關掉時回 404，App 就改看另一台的
      if (method === 'GET' && p === '/phone/hosts') return { code: 200, body: this.view() };
      if (method === 'POST' && p === '/phone/hosts/check') {
        if (!this.busy && this.now() - (this.state.at || 0) < 30000) return { code: 200, body: { ...this.view(), note: '30 秒內剛看過，先給你剛才的結果' } };
        return { code: 200, body: await this.check() };
      }
      return null;
    };
  }
}
