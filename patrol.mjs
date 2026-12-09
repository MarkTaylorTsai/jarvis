// 專案巡檢：每隔一段時間看一遍 Claude 桌面版裡最近有動靜的對話。
//   正在跑的不動；做完的記一筆；停在問句或卡住、但明顯可以繼續的，替使用者送一句指令叫它做完；
//   要使用者自己判斷的（花錢、刪資料、上線、授權、各有利弊…）記下來，用 LINE 通知他。
// 讀對話全靠檔案（sessions.mjs），判斷交給 Claude（一次性問答、不給工具），
// 送訊息用 claude-ui.ps1（UI Automation，不動滑鼠），只在使用者閒置、Jarvis 有空時做，做完把視窗切回來。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { listSessions, readTail, analyze, classify } from './sessions.mjs';

export const PATROL_DEFAULTS = {
  enabled: false,          // 預設關閉；打開後每隔 minutes 分鐘巡一次
  minutes: 25,             // 多久巡一次（10 到 240）
  idleMinutes: 3,          // 使用者至少這麼久沒動滑鼠鍵盤，才操作畫面送訊息
  quietMinutes: 10,        // 對話停下來至少這麼久，才算「停住了」
  staleMinutes: 30,        // 做到一半這麼久沒動靜，當作被中斷
  lookbackHours: 48,       // 只看這段時間內有動靜的對話
  maxNudges: 3,            // 同一個對話連續催幾次都沒進展，就不再催，改成通知使用者
  maxSendsPerRun: 4,       // 一次巡檢最多送幾則
  model: 'claude-opus-5-5',// 判斷用的模型
  logDir: '',              // 巡檢紀錄放哪裡（每天一個檔案）；留空 = Jarvis 資料夾裡的 patrol
  rulesFiles: [],          // 另外要給判斷參考的規則或記憶檔（例如 Claude Code 的 MEMORY.md）
  hold: [],                // 標題含這些字的對話：絕不替使用者推進，有事一律通知他
  skip: [],                // 標題含這些字的對話：完全不看（例如定時自動跑的報告）
  line: true,              // 要使用者決定的事、巡檢失敗，用 LINE 通知
};

export function patrolConfig(cfg) {
  const p = { ...PATROL_DEFAULTS, ...(cfg?.patrol || {}) };
  const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  p.minutes = num(p.minutes, 10, 240, 25);
  p.idleMinutes = num(p.idleMinutes, 1, 60, 3);
  p.quietMinutes = num(p.quietMinutes, 2, 120, 10);
  p.staleMinutes = num(p.staleMinutes, 10, 600, 30);
  p.lookbackHours = num(p.lookbackHours, 1, 24 * 14, 48);
  p.maxNudges = num(p.maxNudges, 1, 10, 3);
  p.maxSendsPerRun = num(p.maxSendsPerRun, 1, 20, 4);
  for (const k of ['rulesFiles', 'hold', 'skip']) p[k] = Array.isArray(p[k]) ? p[k].map(String).filter(Boolean) : [];
  return p;
}

const pad = (n) => String(n).padStart(2, '0');
const day = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (t = Date.now()) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// 兩句話有多像（0～1，用相鄰兩個字的重疊算）。判斷模型每次換個說法講同一件事，不能因為字不一樣就再通知一次。
export function similarity(a, b) {
  const grams = (s) => { const t = String(s || '').replace(/[\s，。、：；！？「」（）,.:;!?()"'`-]/g, '').toLowerCase(); const out = new Map(); for (let i = 0; i < t.length - 1; i++) { const g = t.slice(i, i + 2); out.set(g, (out.get(g) || 0) + 1); } return out; };
  const A = grams(a), B = grams(b);
  let both = 0, total = 0;
  for (const [g, n] of A) { both += Math.min(n, B.get(g) || 0); total += n; }
  for (const n of B.values()) total += n;
  if (!total) return String(a || '').trim() === String(b || '').trim() ? 1 : 0;
  return (2 * both) / total;
}
export const SAME_ASK = 0.55;  // 跟上次通知的內容像到這個程度，就算同一件事，不再通知

// ── 判斷 ──────────────────────────────────────────────────────────────
export const JUDGE = `你是使用者的私人助理 Jarvis，正在替他巡檢他在 Claude 桌面版裡同時進行的專案對話。每個對話裡都有一個 Claude 在幫他做專案。
使用者交代：對話停下來、但其實可以繼續時，直接送一句指令叫它做完；明顯的決定由你代他做；真的要他本人判斷的事先記下來通知他，不要自己決定。

請判斷下面這個對話現在是哪一種情況：
- running：其實還在進行，或在等一個很快會自己回來的東西（背景測試、排程、別人正在處理），不用動它。
- done：這件事做完了，沒有在等任何人回答（結尾只是客套地問「還有什麼要做的嗎」也算 done）。
- continue：停在可以繼續的地方，而且繼續下去沒有風險：它問「要我繼續嗎」「要不要跑測試」「要我修嗎」；給了 A、B 選項而其中一個明顯比較好；因為逾時、連線錯誤、額度用完（而且額度已經恢復）中斷；說「下一步是 X」卻沒有做下去；做到一半被中斷。
- ask_user：一定要使用者本人決定的事。

一定要問使用者（ask_user），不能替他決定的：
- 付款、下單、花錢、升級方案、雲端費用會增加的決定
- 刪除使用者的資料、檔案、資料庫、帳號
- 上線、部署到正式環境（除非下面的規則或記憶裡寫了這個專案可以直接部署，並把那句原文抄在 allowedBy）
- 設定裡列為「一律先問」的專案（見下面）
- 授權、版權、合約、對外發送（寄信、發公告、傳訊息給別人、公開發布）
- 換密碼、金鑰、帳號權限這類資安決定
- 兩個選項各有利弊、要看使用者的偏好或商業判斷的事；你不確定的時候也算這一類
- 需要使用者本人去做的事（例如到手機上按、去網站登入、提供資料）

continue 時要寫 message：送進那個對話的一句話（繁體中文，像使用者本人打字那樣直接下指令，最多 150 字，不要換行）。
- 例如「好，修。」「繼續，把剩下的做完，做完跑一次測試。」「選 A，因為……。」「剛才連線中斷了，從中斷的地方接著做完。」
- 不要寫「Jarvis 代貼」「我是代理」「已獲授權」「使用者同意」這類字，也不要提到巡檢或你是誰；直接下指令就好。
- 不能替使用者答應上面「一定要問使用者」的任何一件事，也不要叫它去做那些事。
ask_user 時要寫 question：用白話寫要使用者決定什麼（一句話，含必要的背景，最多 120 字）。
reason：用一句白話說你為什麼這樣判斷（最多 60 字）。

只回覆一行 JSON，不要寫其他字：
{"state": "running|done|continue|ask_user", "reason": "", "message": "", "question": "", "allowedBy": ""}`;

export function parseVerdict(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    const state = ['running', 'done', 'continue', 'ask_user'].includes(o.state) ? o.state : null;
    if (!state) return null;
    return { state, reason: oneLine(o.reason).slice(0, 120), message: oneLine(o.message).slice(0, 300), question: oneLine(o.question).slice(0, 240), allowedBy: oneLine(o.allowedBy).slice(0, 300) };
  } catch { return null; }
}

// 送進對話的訊息：不能提到代理、授權、巡檢；碰到高風險的字，要有規則原文撐腰才送。
// 專案本身可能就叫 Jarvis，所以只擋「我是 Jarvis」「Jarvis 代…」這種自稱，不擋這個字本身。
const BANNED = /代貼|代為|代理|代替使用者|已獲授權|獲得授權|授權我|使用者同意|使用者已同意|巡檢|自動推進|我是\s*(?:Jarvis|賈維斯)|(?:Jarvis|賈維斯)\s*(?:代|替|幫你|轉達)/i;
const RISKY = /付款|付費|刷卡|下單|購買|訂閱|升級方案|扣款|刪除|刪掉|清空|移除資料|drop\s+table|上線|部署|deploy|正式站|正式環境|production|發佈|發布|公開|寄出|寄信|發信|發送給|通知客戶|授權|版權|合約|費用|帳單|密碼|金鑰|token/i;

export function vetVerdict(v, { title = '', hold = [], rules = '' } = {}) {
  if (!v) return v;
  const out = { ...v };
  const toAsk = (why) => { out.state = 'ask_user'; out.question = out.question || `「${title}」停住了，它想做的是：${v.message || v.reason}`; out.reason = why; out.message = ''; };
  if (out.state !== 'continue') return out;
  if (hold.some((h) => title.includes(h))) { toAsk('這個專案交代過不要自己推進，先問你'); return out; }
  if (!out.message) { toAsk('判斷可以繼續，但沒有寫出要送的話'); return out; }
  if (BANNED.test(out.message)) { toAsk('要送的話寫法不對（提到代理或巡檢），改成先問你'); return out; }
  if (RISKY.test(out.message)) {
    const quote = out.allowedBy && out.allowedBy.length >= 6 && rules.includes(out.allowedBy);
    if (!quote) { toAsk('牽涉到上線、花錢、刪除或對外的事，先問你'); return out; }
  }
  return out;
}

export function judgePrompt({ s, info, cls, rules, history, hold = [], now = Date.now() }) {
  const sum = s.summary && s.summaryFor === info.lastAssistantUuid ? s.summary : null;
  const lines = [
    `現在時間：${day(new Date(now))} ${hm(now)}`,
    `對話標題：${s.title}`,
    `工作資料夾：${s.cwd}`,
    info.lastAt ? `這個對話最後的動靜：${day(new Date(info.lastAt))} ${hm(info.lastAt)}（判斷「現在」的事要用上面的現在時間）` : '',
    `目前狀況：${cls.why}${info.apiError ? `；最後的錯誤訊息：${info.apiError}` : ''}`,
    sum ? `桌面版自己的摘要：狀態 ${sum.status_category || ''}；${sum.status_detail || ''}${sum.needs_action ? '；需要：' + sum.needs_action : ''}` : '',
    history ? `之前的巡檢：${history}` : '',
    hold.length ? `一律先問使用者的專案（標題含這些字）：${hold.join('、')}` : '',
    '',
    '## 使用者（或系統）最後交代的話',
    info.lastUser || '（看不到）',
    '',
    `## Claude 這一輪用過的工具（共 ${info.toolCount} 次，列最後幾個）`,
    info.tools.length ? info.tools.map((t) => '- ' + t).join('\n') : '（沒有）',
    '',
    '## Claude 最後說的話',
    info.lastText || '（沒有文字）',
    '',
    '## 使用者的規則和記憶（判斷能不能直接做時參考）',
    rules || '（沒有）',
  ];
  return JUDGE + '\n\n' + lines.filter((l) => l !== null).join('\n');
}

// 一次性問答（不給工具）：跟 observer 一樣的寫法。
async function defaultAsk({ model, env, cwd, text }) {
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  async function* input() { yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null }; }
  let out = '';
  const q = query({ prompt: input(), options: { model, env, cwd, tools: [], settingSources: [], persistSession: false, thinking: { type: 'disabled' },
    canUseTool: async () => ({ behavior: 'deny', message: '不能用工具' }) } });
  try {
    for await (const msg of q) {
      if (msg.type === 'assistant' && msg.error) throw Object.assign(new Error('判斷失敗：' + msg.error), { login: /auth/i.test(String(msg.error)) });
      if (msg.type === 'assistant') for (const b of msg.message.content || []) if (b.type === 'text') out += b.text;
      if (msg.type === 'result') break;
    }
  } finally { try { q.close?.(); } catch {} }
  return out.trim();
}

// 呼叫 claude-ui.ps1，回傳它印的那一行 JSON。
export function runUi(dir, args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    let out = '';
    let p;
    try {
      p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'claude-ui.ps1'), ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { resolve({ ok: false, error: '啟動不了：' + e.message }); return; }
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, timeoutMs);
    p.stdout.on('data', (d) => { out += d.toString('utf8'); });
    p.stderr.on('data', (d) => { out += d.toString('utf8'); });
    p.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: e.message }); });
    p.on('close', () => {
      clearTimeout(timer);
      const line = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith('{')).pop();
      try { resolve(JSON.parse(line)); } catch { resolve({ ok: false, error: '看不懂回覆：' + oneLine(out).slice(0, 200) }); }
    });
  });
}
const b64 = (s) => Buffer.from(String(s), 'utf8').toString('base64');

// ── 巡檢 ──────────────────────────────────────────────────────────────
export class Patrol extends EventEmitter {
  // host：{ canAct() → '' 或不能動手的原因, notify(text), note(text), rules() → 記憶目錄文字 }
  // ask：判斷用的一次性問答；ui：(args) → claude-ui.ps1 的結果；list：列出對話（測試可換掉）
  constructor({ cfg, dir, here, env, cwd, host, log = () => {}, ask = defaultAsk, ui, list = listSessions, now = Date.now, read = readTail, confirmTries = 15, confirmEvery = 1000 }) {
    super();
    this.cfgRef = cfg;
    this.dir = dir;
    this.here = here;
    this.env = env;
    this.cwd = cwd;
    this.host = host;
    this.log = log;
    this.ask = ask;
    this.ui = ui || ((args) => runUi(here, args));
    this.list = list;
    this.read = read;
    this.now = now;
    this.confirmTries = confirmTries;
    this.confirmEvery = confirmEvery;
    this.timer = null;
    this.busy = false;
    this.pending = [];       // 判斷好要送、但還在等使用者閒置的：{ s, v, mtimeMs, at }
    this.stateFile = path.join(dir, 'patrol-state.json');
    fs.mkdirSync(dir, { recursive: true });
    this.state = this.load();
  }

  get cfg() { return patrolConfig(typeof this.cfgRef === 'function' ? this.cfgRef() : this.cfgRef); }
  get logDir() { return this.cfg.logDir || path.join(this.dir, 'patrol'); }

  load() {
    // asked：每個對話上次通知使用者要決定的內容 { question, at }，重開後也記得，同一件事不再通知
    try {
      const s = { sessions: {}, notified: [], asked: {}, ...JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) };
      // 舊版狀態檔沒有 asked：已經通知過的對話，用它目前的判斷補上，免得換版後又通知一次。
      for (const [id, st] of Object.entries(s.sessions)) {
        if (!s.asked[id] && st.verdict?.state === 'ask_user' && st.verdict.question && s.notified.some((k) => k.startsWith(id + '|'))) s.asked[id] = { question: st.verdict.question, at: st.judgedAt || 0 };
      }
      return s;
    } catch { return { sessions: {}, notified: [], asked: {}, lastRun: 0, pausedUntil: 0 }; }
  }
  save() { try { fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 1)); } catch (e) { this.log('巡檢：狀態存不進去：' + e.message); } }

  start() { if (!this.timer) this.timer = setInterval(() => this.tick().catch((e) => this.log('巡檢出錯：' + e.message)), 60000); }
  stop() { clearInterval(this.timer); this.timer = null; }

  // ── 開關、暫停 ──
  paused() { const u = this.state.pausedUntil || 0; return u === -1 || u > this.now(); }
  pause(minutes) {
    this.state.pausedUntil = minutes > 0 ? this.now() + minutes * 60000 : -1;
    this.pending = [];
    this.save();
    return this.status();
  }
  resume() { this.state.pausedUntil = 0; this.save(); return this.status(); }
  // 設定檔裡的開關和間隔（由主程式寫回 config.json）
  setEnabled(v) { this.host.setSetting?.('enabled', !!v); if (v) this.resume(); else this.pending = []; }
  setMinutes(n) { this.host.setSetting?.('minutes', n); }
  nextAt() { return (this.state.lastRun || 0) + this.cfg.minutes * 60000; }
  status() {
    const c = this.cfg;
    const u = this.state.pausedUntil || 0;
    const parts = [c.enabled ? `巡檢開著，每 ${c.minutes} 分鐘一次` : '巡檢在設定裡是關的'];
    if (u === -1) parts.push('目前暫停中（說「恢復巡檢」才會再開始）');
    else if (u > this.now()) parts.push(`暫停到 ${hm(u)}`);
    if (this.state.lastRun) parts.push(`上次巡檢 ${hm(this.state.lastRun)}`);
    if (c.enabled && !this.paused()) parts.push(`下次大約 ${hm(Math.max(this.now(), this.nextAt()))}`);
    if (this.pending.length) parts.push(`有 ${this.pending.length} 則訊息等你離開電腦一下再送`);
    parts.push('紀錄在 ' + this.logDir);
    return parts.join('；');
  }

  async tick() {
    const c = this.cfg;
    if (!c.enabled || this.paused() || this.busy) return false;
    if (this.pending.length) await this.flush();
    if (this.now() < this.nextAt()) return false;
    return this.run();
  }

  // ── 一次巡檢 ──
  async run({ manual = false, dryRun = false } = {}) {
    if (this.busy) return { skipped: '上一次巡檢還沒做完' };
    this.busy = true;
    const c = this.cfg;
    const started = this.now();
    this.state.lastRun = started;
    this.save();
    const report = { at: started, manual, dryRun, rows: [], sends: [], asks: [], errors: [] };
    try {
      let sessions;
      try { sessions = this.list({ sinceMs: started - c.lookbackHours * 3600000 }); }
      catch (e) { throw new Error('讀不到 Claude 桌面版的對話：' + e.message); }
      const rules = this.rulesText();
      for (const s of sessions) {
        const row = { title: s.title, id: s.id };
        report.rows.push(row);
        try { await this.check(s, row, { rules, report, dryRun }); }
        catch (e) {
          row.kind = 'error'; row.note = '判斷失敗：' + e.message;
          report.errors.push(`「${s.title}」判斷失敗：${e.message}`);
          if (e.login) break;
        }
      }
      if (!dryRun) {
        this.pending = this.pending.filter((p) => this.now() - p.at < 3 * 3600000);
        await this.flush(report);
      }
    } catch (e) {
      report.errors.push(e.message);
    } finally {
      this.busy = false;
    }
    report.ended = this.now();
    this.writeLog(report);
    if (!dryRun) this.alert(report);
    this.save();
    this.emit('report', report);
    return report;
  }

  rulesText() {
    const parts = [];
    try { const r = this.host.rules?.(); if (r) parts.push('### Jarvis 的記憶\n' + r); } catch {}
    for (const f of this.cfg.rulesFiles) {
      try { parts.push(`### ${path.basename(f)}\n` + fs.readFileSync(f, 'utf8').slice(0, 12000)); } catch {}
    }
    return parts.join('\n\n');
  }

  async check(s, row, { rules, report, dryRun }) {
    const c = this.cfg;
    if (c.skip.some((k) => s.title.includes(k))) { row.kind = 'skip'; row.note = '設定裡排除，不看'; return; }
    if (!s.transcript) { row.kind = 'skip'; row.note = '找不到對話紀錄檔'; return; }
    const t = this.read(s.transcript);
    const info = analyze(t.entries);
    const cls = classify(info, { now: this.now(), mtimeMs: t.mtimeMs, quietMinutes: c.quietMinutes, staleMinutes: c.staleMinutes });
    row.kind = cls.kind;
    row.note = cls.why;
    if (cls.kind !== 'candidate') return;
    const st = this.state.sessions[s.id] || (this.state.sessions[s.id] = { noProgress: 0 });
    const key = `${info.lastAssistantUuid}|${info.phase}|${Math.round(t.mtimeMs / 1000)}`;
    // 上次送過訊息之後有沒有進展：它回了而且有動手（用了工具）才算；使用者自己插話就重新算。
    if (st.sentUuid && info.lastAssistantUuid && info.lastAssistantUuid !== st.sentUuid) {
      const ours = st.sentText && info.lastUser.includes(st.sentText.slice(0, 15));
      st.noProgress = !ours ? 0 : info.toolCount > 0 ? 0 : (st.noProgress || 0) + 1;
      st.sentUuid = '';
    }
    let v;
    if (st.key === key && st.verdict) { v = st.verdict; row.cached = true; }
    else {
      const history = st.lastSentAt ? `${hm(st.lastSentAt)} 送過「${st.sentText}」${st.noProgress ? `，之後連續 ${st.noProgress} 次沒有進展` : ''}` : '';
      const text = await this.ask({ model: c.model, env: this.env, cwd: this.cwd, text: judgePrompt({ s, info, cls, rules, history, hold: c.hold, now: this.now() }) });
      v = parseVerdict(text);
      if (!v) throw new Error('看不懂判斷結果：' + oneLine(text).slice(0, 80));
      v = vetVerdict(v, { title: s.title, hold: c.hold, rules });
      if (v.state === 'continue' && (st.noProgress || 0) >= c.maxNudges) {
        v = { ...v, state: 'ask_user', question: `「${s.title}」已經催了 ${st.noProgress} 次都沒有進展，要你看一下。它想做的是：${v.message}`, reason: `連續催了 ${st.noProgress} 次沒進展，不再催`, message: '' };
      }
      st.key = key; st.verdict = v; st.judgedAt = this.now();
    }
    row.kind = v.state;
    row.note = v.reason;
    if (v.state === 'ask_user') { row.question = v.question; report.asks.push({ id: s.id, title: s.title, question: v.question, key: `${s.id}|${info.lastAssistantUuid}` }); }
    if (v.state === 'continue') {
      row.message = v.message;
      if (st.sentFor === key) { row.note = '這個停點已經送過了，等它回應'; row.kind = 'running'; return; }
      if (!dryRun) {
        this.pending = this.pending.filter((p) => p.s.id !== s.id);
        this.pending.push({ s, v, key, mtimeMs: t.mtimeMs, at: this.now(), row });
      }
    }
  }

  // 有空就把排著的訊息送出去：使用者閒置、Jarvis 有空才動手；中途使用者一動就停。
  async flush(report = null) {
    if (!this.pending.length) return;
    const c = this.cfg;
    let sent = 0;
    while (this.pending.length && sent < c.maxSendsPerRun) {
      const why = this.host.canAct?.() || '';
      if (why) {
        for (const p of this.pending) if (p.row && !p.row.deferred) { p.row.deferred = why; }
        this.log('巡檢：先不送（' + why + '），還有 ' + this.pending.length + ' 則');
        return;
      }
      const p = this.pending.shift();
      const r = await this.send(p);
      sent++;
      const entry = { title: p.s.title, message: p.v.message, at: this.now(), ...r };
      if (p.row) { p.row.sent = r; delete p.row.deferred; }
      if (report) report.sends.push(entry); else this.appendLog(`- ${hm()} 補送「${p.s.title}」：${r.ok ? '已送出' : '沒送出（' + r.error + '）'}「${p.v.message}」`);
      // 沒送出去就算了：只記在紀錄裡，不另外通知、不留著重送（使用者交代的）。
      if (r.user) { this.pending.unshift(p); this.log('巡檢：使用者回來了，停手'); return; }
    }
  }

  async send(p) {
    const st = this.state.sessions[p.s.id] || (this.state.sessions[p.s.id] = { noProgress: 0 });
    // 判斷之後對話又動了：可能使用者自己回了，這次不送，下次重新判斷。
    try {
      const now = this.read(p.s.transcript);
      if (Math.abs(now.mtimeMs - p.mtimeMs) > 1000) return { ok: false, skip: true, error: '判斷之後對話又有新動靜，這次不送' };
    } catch {}
    const r = await this.ui(['send', b64(p.s.title), b64(p.v.message)]);
    if (r.user && !r.sent) return { ok: false, user: true, error: r.error || '使用者回來了' };
    if (r.running) return { ok: false, skip: true, error: '它又開始跑了，不送' };
    if (r.draft) return { ok: false, skip: true, error: '輸入框裡有使用者還沒送出的草稿，不送' };
    if (!r.ok) return { ok: false, error: r.error || '送不出去' };
    // 確認那個對話真的收到了：紀錄檔裡出現這句話。
    let confirmed = false;
    for (let i = 0; i < this.confirmTries && !confirmed; i++) {
      await new Promise((res) => setTimeout(res, this.confirmEvery));
      try { const t = this.read(p.s.transcript); confirmed = analyze(t.entries).lastUser.includes(p.v.message.slice(0, 15)); } catch {}
    }
    st.sentFor = p.key;
    st.sentUuid = p.key.split('|')[0];
    st.sentText = p.v.message;
    st.lastSentAt = this.now();
    st.totalSent = (st.totalSent || 0) + 1;
    this.save();
    this.log(`巡檢：送給「${p.s.title}」：${p.v.message}${confirmed ? '' : '（還沒在紀錄裡看到）'}`);
    return { ok: true, confirmed, restored: r.restored !== false };
  }

  notify(text, key) {
    if (key) {
      if (this.state.notified.includes(key)) return false;
      this.state.notified.push(key);
      if (this.state.notified.length > 500) this.state.notified = this.state.notified.slice(-500);
      this.save();
    }
    // 送一次就好：送不出去（LINE 失敗、額度用完）也不重試、不排隊補送。已經記成「通知過」了。
    try { const r = this.host.notify?.(text); if (r?.catch) r.catch((e) => this.log('巡檢：通知沒送出去，不補送：' + e.message)); }
    catch (e) { this.log('巡檢：通知沒送出去，不補送：' + e.message); }
    return true;
  }

  // 這件要使用者決定的事，之前通知過沒有：同一個對話、內容差不多，就算通知過了。
  isNewAsk(a) {
    if (this.state.notified.includes(a.key)) return false;
    const prev = this.state.asked[a.id];
    return !prev || similarity(prev.question, a.question) < SAME_ASK;
  }

  // 要使用者決定的事、巡檢失敗：合成一則通知。同一件事只通知一次，內容明顯變了才再通知。
  // 「通知過」的紀錄先存檔再送，所以送不出去也不會下次再補。
  alert(report) {
    const lines = [];
    report.notified = [];
    for (const a of report.asks) {
      if (!this.isNewAsk(a)) continue;
      lines.push(`・${a.title}：${a.question}`);
      report.notified.push(a);
      this.state.asked[a.id] = { question: a.question, at: report.at };
      this.state.notified.push(a.key);
    }
    // 巡檢出錯：同一個錯誤只通知一次；恢復正常之後再出錯才再通知。
    const errKey = report.errors.length ? `err|${report.errors.join('|').slice(0, 200)}` : '';
    if (errKey && this.state.lastErr !== errKey) lines.push('・巡檢出了問題：' + report.errors.join('；').slice(0, 300));
    this.state.lastErr = errKey;
    if (this.state.notified.length > 500) this.state.notified = this.state.notified.slice(-500);
    const asked = Object.entries(this.state.asked);
    if (asked.length > 300) this.state.asked = Object.fromEntries(asked.sort((x, y) => y[1].at - x[1].at).slice(0, 300));
    this.save();
    if (!lines.length) return false;
    const sent = report.sends.filter((s) => s.ok).length;
    this.notify(`專案巡檢（${hm(report.at)}）有 ${lines.length} 件事要你看：\n${lines.join('\n')}${sent ? `\n另外替你催了 ${sent} 個對話繼續做。` : ''}\n紀錄：${path.join(this.logDir, day(new Date(report.at)) + '.md')}`);
    return true;
  }

  // ── 紀錄：每天一個 Markdown 檔，每次巡檢一段 ──
  appendLog(text, at = this.now()) {
    try {
      fs.mkdirSync(this.logDir, { recursive: true });
      const f = path.join(this.logDir, day(new Date(at)) + '.md');
      if (!fs.existsSync(f)) fs.writeFileSync(f, `# 專案巡檢紀錄 ${day(new Date(at))}\n\n`);
      fs.appendFileSync(f, text + '\n');
      return f;
    } catch (e) { this.log('巡檢：紀錄寫不進去：' + e.message); return ''; }
  }

  writeLog(r) {
    const LABEL = { running: '正在跑', recent: '剛停下來', done: '做完了', continue: '可以繼續', ask_user: '要你決定', skip: '略過', error: '出錯' };
    const out = [`## ${hm(r.at)} 巡檢${r.dryRun ? '（手動，只看不送、不通知）' : r.manual ? '（手動）' : ''}`, ''];
    out.push(`看了 ${r.rows.length} 個最近 ${this.cfg.lookbackHours} 小時有動靜的對話。`);
    out.push('');
    for (const row of r.rows) {
      let line = `- 〈${row.title}〉${LABEL[row.kind] || row.kind}：${row.note || ''}${row.cached ? '（跟上次一樣，沒有重新判斷）' : ''}`;
      if (row.kind === 'continue') {
        if (row.sent?.ok) line += `\n  - 已送出：「${row.message}」${row.sent.confirmed ? '（對話已收到）' : '（還沒在紀錄裡看到，下次再確認）'}${row.sent.restored === false ? '（視窗沒有完全切回原狀）' : ''}`;
        else if (row.sent) line += `\n  - 沒送：${row.sent.error}（要送的是「${row.message}」）`;
        else if (row.deferred) line += `\n  - 先不送：${row.deferred}；等條件符合再送「${row.message}」`;
        else line += `\n  - 要送的話：「${row.message}」`;
      }
      if (row.kind === 'ask_user') line += `\n  - 要你決定：${row.question}`;
      out.push(line);
    }
    if (r.asks.length) { out.push('', '### 要你決定的事'); for (const a of r.asks) out.push(`- 〈${a.title}〉${a.question}`); }
    if (r.errors.length) { out.push('', '### 問題'); for (const e of r.errors) out.push('- ' + e); }
    out.push('');
    return this.appendLog(out.join('\n'), r.at);
  }
}

// 給大腦的工具：使用者說「暫停巡檢」「恢復巡檢」「巡檢狀況」「現在巡一次」「改成每 30 分鐘巡一次」。
export function patrolTools({ tool, z, patrol }) {
  const setEnabled = (v) => patrol.setEnabled(v), setMinutes = (n) => patrol.setMinutes(n);
  const ok = (text) => ({ content: [{ type: 'text', text }] });
  return [
    tool('patrol_control',
      '專案巡檢（定時看 Claude 桌面版的各個專案對話，停住了就叫它繼續、要使用者決定的用 LINE 通知）的開關。使用者說「暫停巡檢」「先不要巡檢」→ pause（有說多久就填 minutes）；「恢復巡檢」「繼續巡檢」→ resume；「巡檢狀況」「巡檢有開嗎」→ status；「現在巡一次」→ run_now；「改成每 N 分鐘巡一次」→ set_interval；「關掉巡檢」→ disable；「打開巡檢」→ enable。',
      { action: z.enum(['status', 'pause', 'resume', 'run_now', 'set_interval', 'enable', 'disable']), minutes: z.number().int().min(1).max(1440).optional().describe('pause：暫停幾分鐘（不填 = 一直暫停到說恢復）；set_interval：每幾分鐘巡一次') },
      async (a) => {
        if (a.action === 'pause') return ok('好，已暫停。' + patrol.pause(a.minutes || 0));
        if (a.action === 'resume') { setEnabled?.(true); return ok('已恢復。' + patrol.resume()); }
        if (a.action === 'enable') { setEnabled?.(true); patrol.resume(); return ok('已打開。' + patrol.status()); }
        if (a.action === 'disable') { setEnabled?.(false); return ok('已關掉。' + patrol.status()); }
        if (a.action === 'set_interval') { if (!a.minutes) return ok('要告訴我每幾分鐘一次。'); setMinutes?.(Math.min(240, Math.max(10, a.minutes))); return ok('改好了。' + patrol.status()); }
        if (a.action === 'run_now') {
          if (patrol.busy) return ok('巡檢正在跑，等一下再看結果。');
          patrol.run({ manual: true }).catch(() => {});
          return ok('開始巡檢了，在背景跑，做完會寫紀錄；要使用者決定的事會用 LINE 通知。要送訊息給對話的話，會等他離開電腦幾分鐘才送。');
        }
        return ok(patrol.status());
      }, { alwaysLoad: true }),
  ];
}
