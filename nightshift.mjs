// 夜班：每天晚上（預設 21:00～04:00）使用者沒在用電腦時，Jarvis 自己經營 LinkedIn 和 YouTube。
//   做什麼、怎麼做寫在夜班流程檔（cfg.nightshift.playbook），這裡只管「什麼時候、誰來做、使用者回來就停」。
//   一晚分成幾段，每段交給一個新的背景工作者（自己的 Claude Code 工作階段），各段之間靠紀錄檔接力：
//     make     做影片（只跑指令、不碰畫面，開工就做，使用者在也不停）
//     linkedin LinkedIn 發文、回留言、去別人的貼文留言（要操作畫面）
//     upload   YouTube 上傳、排程公開（要操作畫面；影片做好、或到了 uploadBy 就開始）
//     wrapup   讀數字、寫每日紀錄和早報（要操作畫面；前兩段做完、或到了 wrapupBy 就開始）
//   要操作畫面的段落：滑鼠鍵盤閒置 idleMinutes 分鐘、沒鎖定、Jarvis 有空才開始；
//   做到一半只要有「不是 Jarvis 自己送的」滑鼠鍵盤動作，就立刻停手、把畫面還原，等再閒置夠久才從紀錄接著做。
//   早上 reportAt 用 LINE 傳早報（只傳一次，送不出去就算了）。
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';

export const NIGHT_DEFAULTS = {
  enabled: false,
  start: '21:00',          // 開工
  end: '04:00',            // 收工（隔天）
  idleMinutes: 15,         // 要操作畫面前，滑鼠鍵盤至少閒置這麼久
  uploadBy: '02:00',       // 影片還沒做完也要開始上傳（先傳做好的）
  wrapupBy: '03:10',       // 一定要開始寫紀錄和早報的時間（還在上傳就先停）
  reportAt: '07:30',       // 早報
  reportUntil: '12:00',    // Jarvis 早上晚開機的話，最晚補送到這時候
  playbook: '',            // 夜班流程檔（必填）
  logDir: '',              // 每日紀錄資料夾（每晚一個子資料夾）
  maxRuns: 6,              // 同一段一晚最多重新開始幾次（被打斷後接著做也算）
  line: true,              // 早報、需要使用者處理的事用 LINE 傳
};

export const PHASES = [
  { id: 'make', title: '做影片', screen: false },
  { id: 'linkedin', title: 'LinkedIn', screen: true },
  { id: 'upload', title: 'YouTube 上傳', screen: true, after: ['make'], orAt: 'uploadBy' },
  { id: 'wrapup', title: '數字與早報', screen: true, after: ['linkedin', 'upload'], orAt: 'wrapupBy' },
];

export function nightConfig(cfg) {
  const n = { ...NIGHT_DEFAULTS, ...(cfg?.nightshift || {}) };
  const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Number(v))) : d);
  n.idleMinutes = num(n.idleMinutes, 1, 120, 15);
  n.maxRuns = num(n.maxRuns, 1, 20, 6);
  for (const k of ['start', 'end', 'uploadBy', 'wrapupBy', 'reportAt', 'reportUntil']) if (!/^\d{1,2}:\d{2}$/.test(String(n[k]))) n[k] = NIGHT_DEFAULTS[k];
  return n;
}

const pad = (n) => String(n).padStart(2, '0');
export const dayOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const mins = (hm) => { const [h, m] = String(hm).split(':').map(Number); return h * 60 + m; };
const hm = (t = Date.now()) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

// 現在落在哪一晚的夜班裡：回傳那一晚開工那天的日期（例如 12/07 凌晨兩點 → '2026-12-06'），不在夜班時段回傳 ''。
export function nightOf(now, start, end) {
  const d = new Date(now), m = d.getHours() * 60 + d.getMinutes(), s = mins(start), e = mins(end);
  if (s < e) return m >= s && m < e ? dayOf(d) : '';
  if (m >= s) return dayOf(d);
  if (m < e) { const y = new Date(d); y.setDate(y.getDate() - 1); return dayOf(y); }
  return '';
}

// 某一晚的某個時刻（HH:MM）是哪個絕對時間：比開工早的時刻算隔天。
export function atOfNight(night, time, start) {
  const [y, mo, da] = night.split('-').map(Number);
  const d = new Date(y, mo - 1, da, 0, 0, 0, 0);
  if (mins(time) < mins(start)) d.setDate(d.getDate() + 1);
  d.setMinutes(mins(time));
  return d.getTime();
}

export class NightShift extends EventEmitter {
  // host：
  //   makeWorker({ screen }) → 一個像 Brain 的背景工作者（start、send、interrupt、stop；發出 text／done／error／closed）
  //   canAct() → '' 可以操作畫面，不然回傳原因（Jarvis 在忙、鎖定中…，不含閒置時間）
  //   idleSeconds() → 滑鼠鍵盤多少秒沒動
  //   userInput() → '' 沒事；不然回傳原因（使用者動了滑鼠鍵盤、鎖定了）——只在有段落正在操作畫面時每秒問一次
  //   hold(reason) → 讓滑鼠鍵盤工具先停手（reason 空字串 = 恢復）
  //   screen(mode) → 'save'｜'restore'｜'close'：記住、還原畫面（Promise）
  //   send(text) → 用 LINE 傳給使用者（Promise）；notify(title, text)
  constructor({ cfg, host, stateFile, log = () => {}, now = Date.now }) {
    super();
    this.cfg = cfg;           // () => 設定
    this.host = host;
    this.stateFile = stateFile;
    this.log = log;
    this.now = now;
    this.state = this.load();
    if (!this.state.since) { this.state.since = this.now(); this.save(); }   // 夜班啟用的時間：之前的晚上不補早報
    this.workers = {};        // 段落 id → { worker, screen, text }
    this.timer = null;
    this.watch = null;
    this.forced = null;       // 手動「現在跑一次」：{ night, test }
  }

  c() { return nightConfig(this.cfg()); }

  load() {
    try { return JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { return { nights: {} }; }
  }
  save() {
    const keep = Object.keys(this.state.nights || {}).sort().slice(-14);
    this.state.nights = Object.fromEntries(keep.map((k) => [k, this.state.nights[k]]));
    try { fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2)); } catch (e) { this.log('夜班狀態寫不進去：' + e.message); }
  }

  logDir(night) {
    const base = this.c().logDir || path.join(path.dirname(this.stateFile), 'nightshift');
    return path.join(base, night);
  }
  note(night, line) {
    const dir = this.logDir(night);
    try { fs.mkdirSync(dir, { recursive: true }); fs.appendFileSync(path.join(dir, 'jarvis-排程紀錄.log'), `${hm(this.now())} ${line}\n`); } catch {}
    this.log('夜班：' + line);
  }

  night(id) {
    const n = (this.state.nights ||= {});
    if (!n[id]) n[id] = { phases: Object.fromEntries(PHASES.map((p) => [p.id, { status: 'pending', runs: 0 }])), pauses: 0, report: '' };
    return n[id];
  }

  // 使用者多久沒碰滑鼠鍵盤（秒）。系統的閒置時間會被 Jarvis 自己送的動作歸零，所以另外記：
  // 每秒看一次，有「不是 Jarvis 送的」動作才算使用者動過。
  userIdle() {
    if (this.lastUser == null) this.lastUser = this.now() - this.host.idleSeconds() * 1000;
    return Math.max(this.host.idleSeconds(), (this.now() - this.lastUser) / 1000);
  }
  sampleUser() {
    if (this.lastUser == null) this.lastUser = this.now() - this.host.idleSeconds() * 1000;
    if (this.host.userInput()) this.lastUser = this.now();
  }

  start() {
    clearInterval(this.timer);
    clearInterval(this.sampler);
    this.sampler = setInterval(() => { try { this.sampleUser(); } catch {} }, 1000);
    this.timer = setInterval(() => this.tick().catch((e) => this.log('夜班出錯：' + e.message)), 30000);
    setTimeout(() => this.tick().catch((e) => this.log('夜班出錯：' + e.message)), 5000);
  }
  stop() {
    clearInterval(this.timer); this.timer = null;
    clearInterval(this.sampler); this.sampler = null;
    clearInterval(this.watch); this.watch = null;
    for (const id of Object.keys(this.workers)) this.halt(id, 'Jarvis 關閉', 'paused');
  }

  // 手動跑一次（測試用）：不管時段，照樣等閒置；test = 照流程檔的「測試模式」做。
  runNow({ test = false, minutes = 0 } = {}) {
    const night = dayOf(new Date(this.now())) + (test ? '-test' : '');
    this.forced = { night, test, until: this.now() + (minutes > 0 ? minutes : 7 * 60) * 60000 };
    const n = this.night(night);
    for (const p of PHASES) if (n.phases[p.id].status !== 'done') n.phases[p.id] = { status: 'pending', runs: 0 };
    this.save();
    this.note(night, `手動開始一輪夜班${test ? '（測試模式）' : ''}`);
    setTimeout(() => this.tick().catch((e) => this.log('夜班出錯：' + e.message)), 500);
    return night;
  }

  running() { return Object.keys(this.workers); }
  screenBusy() { return Object.values(this.workers).some((w) => w.screen); }
  active() { return this.running().length > 0; }

  // 現在要不要／能不能做事
  async tick() {
    const c = this.c();
    const t = this.now();
    let night = '', end = 0, test = false;
    if (this.forced && t < this.forced.until) { night = this.forced.night; end = this.forced.until; test = this.forced.test; }
    else {
      if (this.forced) { this.note(this.forced.night, '手動那一輪時間到，收工'); await this.finishNight(this.forced.night); this.forced = null; }
      if (c.enabled) { night = nightOf(t, c.start, c.end); if (night) end = atOfNight(night, c.end, c.start); }
    }
    await this.maybeReport(t);
    if (!night) {
      // 收工時間過了還有人在做：停掉，畫面收乾淨
      if (this.active()) { const cur = this.current; this.note(cur, '收工時間到，還沒做完的先停'); await this.finishNight(cur); }
      return;
    }
    this.current = night;
    const n = this.night(night);
    if (n.closed) return;
    const at = (k) => (test ? t : atOfNight(night.replace(/-test$/, ''), c[k], c.start));
    for (const p of PHASES) {
      const s = n.phases[p.id];
      if (s.status === 'done' || s.status === 'failed' || this.workers[p.id]) continue;
      if (s.runs >= c.maxRuns) { s.status = 'failed'; s.why = `一晚重來了 ${s.runs} 次還沒做完`; this.note(night, `${p.title}：放棄（${s.why}）`); this.save(); continue; }
      const deps = (p.after || []).every((d) => ['done', 'failed'].includes(n.phases[d].status));
      const timeUp = p.orAt && !test && t >= at(p.orAt);
      if (!deps && !timeUp) continue;
      if (p.screen) {
        if (this.screenBusy()) {
          // 到了一定要寫早報的時間，還在上傳就先停（下一晚接著傳）
          if (p.id === 'wrapup' && timeUp && this.workers.upload) { this.note(night, '到了寫早報的時間，上傳先停，剩下的明晚接著做'); await this.halt('upload', '時間到', 'failed'); }
          else continue;
        }
        const why = this.host.canAct();
        if (why) { this.waitWhy(night, why); continue; }
        const idle = this.userIdle();
        if (idle < c.idleMinutes * 60) { this.waitWhy(night, `使用者 ${Math.round(idle / 60)} 分鐘前還在用電腦（要閒置 ${c.idleMinutes} 分鐘）`); continue; }
      }
      await this.launch(night, p, end, test);
      if (p.screen) break;   // 一次只開一個要操作畫面的段落
    }
    // 全部做完：收工
    if (PHASES.every((p) => ['done', 'failed'].includes(n.phases[p.id].status)) && !this.active() && !n.closed) await this.finishNight(night);
  }

  waitWhy(night, why) {
    const key = why.replace(/\d+/g, '#');   // 只有分鐘數不同的算同一件事，不要每分鐘記一行
    if (this.lastWhy === key) return;
    this.lastWhy = key;
    this.note(night, '等待：' + why);
  }

  async launch(night, p, end, test) {
    const c = this.c();
    const n = this.night(night);
    const s = n.phases[p.id];
    s.status = 'running'; s.runs++; s.started = this.now();
    this.save();
    this.lastWhy = '';
    const dir = this.logDir(night);
    fs.mkdirSync(dir, { recursive: true });
    if (p.screen) {
      this.host.hold('');
      if (!this.screenSaved) { try { this.note(night, '記住畫面：' + (await this.host.screen('save'))); this.screenSaved = true; } catch (e) { this.note(night, '記不住畫面：' + e.message); } }
      this.startWatch(night);
    }
    const worker = this.host.makeWorker({ screen: p.screen, title: p.title });
    const w = { worker, screen: p.screen, text: '' };
    this.workers[p.id] = w;
    const done = (status, why) => {
      if (this.workers[p.id] !== w) return;
      delete this.workers[p.id];
      try { worker.stop(); } catch {}
      const s2 = this.night(night).phases[p.id];
      if (s2.status === 'running') { s2.status = status; s2.ended = this.now(); if (why) s2.why = String(why).slice(0, 300); }
      s2.result = w.text.trim().slice(-1500);
      this.save();
      this.note(night, `${p.title}：${status === 'done' ? '完成' : status === 'paused' ? '暫停' : '沒有完成'}${why ? '（' + String(why).slice(0, 120) + '）' : ''}${s2.result ? '｜' + s2.result.replace(/\s+/g, ' ').slice(-200) : ''}`);
      if (p.screen && !this.screenBusy()) this.stopWatch();
      setTimeout(() => this.tick().catch((e) => this.log('夜班出錯：' + e.message)), 2000);
    };
    worker.on('text', (d) => { w.text += d; if (w.text.length > 20000) w.text = w.text.slice(-10000); });
    worker.on('done', (r) => done(r.ok ? 'done' : 'failed', r.ok ? '' : r.error || '工作者回報失敗'));
    worker.on('error', (e) => done('failed', e.message));
    worker.on('closed', () => done('failed', '工作階段意外結束'));
    this.note(night, `開始 ${p.title}（第 ${s.runs} 次）`);
    worker.start();
    worker.send(this.prompt(night, p, s.runs, end, test, dir));
  }

  prompt(night, p, run, end, test, dir) {
    const c = this.c();
    const until = hm(Math.min(end, p.id === 'upload' && !test ? atOfNight(night.replace(/-test$/, ''), c.wrapupBy, c.start) : end) - 10 * 60000);
    return `[夜班 ${night}｜段落：${p.id}（${p.title}）｜第 ${run} 次｜現在 ${hm(this.now())}｜最晚 ${until} 前收尾${test ? '｜測試模式' : ''}]
你現在是 Jarvis 的夜班工作者。使用者已經交代：每晚他不在電腦前時，由你自己經營他的 LinkedIn 和 YouTube，貼文和影片直接發布，不用問他，早上再用 LINE 給他清單。

1. 先完整讀夜班流程檔：${c.playbook}
2. 只做其中「段落：${p.id}」那一節${test ? '，並照「測試模式」那一節的調整' : ''}。其他段落由別的工作者負責，不要做。
3. 今晚的紀錄資料夾：${dir}（已建立）。開始前先讀裡面的 夜班紀錄.md（如果有），看今晚已經做了什麼；${run > 1 ? '這一段之前被打斷過（使用者回到電腦前，或時間到），從紀錄接著做，已經發過、上傳過的絕對不要重複。' : '這是這一段第一次執行。'}
4. 每做完一件事就馬上在 夜班紀錄.md 加一行（時間、做了什麼、連結），被打斷時下一個工作者才接得上。
5. ${p.screen ? '這一段要操作畫面。使用者一動滑鼠鍵盤，滑鼠鍵盤工具會回錯誤「使用者自己動了滑鼠」或「先別動手」：那就馬上停，在紀錄寫下停在哪一步，直接結束這一輪，不要再碰畫面。' : '這一段不准操作畫面（不要用看螢幕以外的滑鼠鍵盤工具），只用指令和檔案。'}
6. 隨時用指令看時間，最晚 ${until} 前收尾並寫好紀錄。
7. 最後回覆一段三到五句的摘要（做了什麼、連結、卡在哪），這段只會寫進紀錄，不會唸出來。`;
  }

  async halt(id, why, status = 'paused') {
    const w = this.workers[id];
    if (!w) return;
    const night = this.current;
    delete this.workers[id];
    const s = this.night(night).phases[id];
    if (s) { s.status = status === 'paused' ? 'pending' : status; s.why = why; s.ended = this.now(); s.result = w.text.trim().slice(-1500); }
    this.save();
    try { await w.worker.interrupt(); } catch {}
    try { w.worker.stop(); } catch {}
    this.note(night, `${PHASES.find((p) => p.id === id)?.title || id}：${status === 'paused' ? '暫停' : '停止'}（${why}）`);
  }

  startWatch(night) {
    if (this.watch) return;
    this.watch = setInterval(async () => {
      if (!this.screenBusy()) { this.stopWatch(); return; }
      const why = this.host.userInput();
      if (!why) return;
      this.lastUser = this.now();
      this.host.hold('使用者回到電腦前了，夜班先停手。不要再操作畫面，在紀錄寫下停在哪一步，直接結束這一輪。');
      this.stopWatch();
      const n = this.night(night);
      n.pauses = (n.pauses || 0) + 1;
      for (const [id, w] of Object.entries(this.workers)) if (w.screen) await this.halt(id, why, 'paused');
      try { this.note(night, '還原畫面：' + (await this.host.screen('restore'))); } catch (e) { this.note(night, '還原畫面失敗：' + e.message); }
      this.save();
    }, 1000);
  }
  stopWatch() { clearInterval(this.watch); this.watch = null; }

  async finishNight(night) {
    if (!night) return;
    for (const id of Object.keys(this.workers)) await this.halt(id, '收工', 'failed');
    const n = this.night(night);
    n.closed = true;
    this.save();
    this.stopWatch();
    this.host.hold('');
    if (this.screenSaved) { try { this.note(night, '收工、關掉夜班開的視窗：' + (await this.host.screen('close'))); } catch (e) { this.note(night, '收工還原失敗：' + e.message); } this.screenSaved = false; }
    if (night.endsWith('-test') && !n.report) await this.sendReport(night);   // 測試那一輪做完就馬上傳早報
    this.emit('finished', night);
  }

  // 早報：夜班資料夾裡的 早報.txt；沒有的話用排程紀錄拼一份。每晚只送一次，送不出去就算了。
  reportText(night) {
    const n = this.night(night);
    let body = '';
    try { body = fs.readFileSync(path.join(this.logDir(night), '早報.txt'), 'utf8').trim(); } catch {}
    const status = PHASES.map((p) => { const s = n.phases[p.id]; return `${p.title}：${s.status === 'done' ? '完成' : s.status === 'pending' && !s.runs ? '沒開始' : '沒做完'}${s.status !== 'done' && s.why ? '（' + s.why.slice(0, 60) + '）' : ''}`; }).join('、');
    if (!body) body = `夜班早報（${night}）\n昨晚沒有寫出早報。各段狀態：${status}。${n.pauses ? `中途因為你回到電腦前暫停了 ${n.pauses} 次。` : ''}紀錄在 ${this.logDir(night)}`;
    return body.slice(0, 4800);
  }

  async maybeReport(t) {
    const c = this.c();
    const d = new Date(t), m = d.getHours() * 60 + d.getMinutes();
    if (m < mins(c.reportAt) || m >= mins(c.reportUntil)) return;
    const y = new Date(d); y.setDate(y.getDate() - 1);
    const night = dayOf(y);
    let n = this.state.nights?.[night];
    if (!n && (!c.enabled || atOfNight(night, c.start, c.start) < (this.state.since || 0))) return;
    n ||= this.night(night);
    if (n.report) return;
    await this.sendReport(night, t);
  }

  async sendReport(night, t = this.now()) {
    const n = this.night(night);
    n.report = 'sent ' + hm(t);
    this.save();
    const text = this.reportText(night);
    this.note(night, '傳早報');
    try { await this.host.send(text); } catch (e) { this.note(night, '早報送不出去（不重送）：' + e.message); }
  }

  status() {
    const night = this.current || '';
    const n = night ? this.state.nights?.[night] : null;
    if (!n) return '夜班：' + (this.c().enabled ? `每晚 ${this.c().start}～${this.c().end}` : '關閉');
    return `夜班 ${night}：` + PHASES.map((p) => `${p.title} ${n.phases[p.id].status}`).join('、');
  }
}
