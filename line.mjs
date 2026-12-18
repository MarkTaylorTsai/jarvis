// LINE 官方帳號：用手機 LINE 打字、傳語音或圖片給 Jarvis，他做完用 LINE 回你。
// 這台電腦開一個只聽本機的小伺服器接 LINE 的 webhook，公開網址由 Cloudflare 通道轉進來（cloudflared，見 README）。
// Jarvis 能完全操作這台電腦，所以只接受「配對過的 LINE 帳號」，其他人傳什麼都不理、也不回。
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import { MediaError, MAX_VOICE_SECONDS } from './media.mjs';
import { MAX_FILE_BYTES, saveFile, prepareFile, describeFile } from './files.mjs';
import { paragraphize } from './textfmt.mjs';

const API = 'https://api.line.me/v2/bot';
const DATA_API = 'https://api-data.line.me/v2/bot';
const MAX_BYTES = 12e6;          // 語音、圖片最大的下載大小
const DOWNLOAD_MS = 100000;      // 一則媒體從開始下載（含等 LINE 準備好、斷線重試）最多多久
const ATTEMPT_MS = 20000;        // 單獨一次連線最多等多久：網路卡住時早點放掉重連，不要把全部時間耗在一條死掉的連線上
const MEDIA_MS = 150000;         // 一則媒體整個處理（含辨識）最多多久，免得卡住後面的訊息
const MAX_TRIES = 8;             // LINE 回 202（還在準備）時最多試幾次
const NET_TRIES = 4;             // 網路一時斷掉（連不上、DNS 查不到）最多試幾次
const MAX_IMAGES = 8;            // 一輪最多給大腦看幾張圖
const MAX_FILES = 5;             // 一輪最多給大腦幾個檔案（PDF 直接附在訊息裡，太多會太大）
const MAX_TEXT = 4900;           // LINE 一則文字最多 5000 字，留一點空間
const REPLY_FRESH = 50000;       // 回覆權杖只能在收到訊息後短時間內用，超過就改用推播

// 簽章：LINE 用頻道密鑰對整個 body 做 HMAC-SHA256，放在 x-line-signature。
export function signature(secret, body) {
  return crypto.createHmac('sha256', secret).update(body).digest('base64');
}
export function verify(secret, body, sig) {
  if (!secret || !sig) return false;
  const a = Buffer.from(signature(secret, body)), b = Buffer.from(String(sig));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// 太長的回覆切成好幾則（一次最多 5 則），盡量在換行或句號切。
export function chunks(text, max = MAX_TEXT) {
  const out = [];
  let rest = String(text || '').trim();
  while (rest.length > max) {
    let cut = Math.max(rest.lastIndexOf('\n', max), rest.lastIndexOf('。', max) + 1);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  if (out.length > 5) { out.length = 5; out[4] = out[4].slice(0, max - 20) + '\n（太長了，後面省略）'; }
  return out;
}

// 在 LINE 上回答「可以嗎？」：明確說好才算同意，有「不」「別」或其他字一律當作不要。
export function isYes(text) {
  const t = String(text || '').trim();
  return /^(好(?!像)|可以|是|對|同意|確定|做吧|去吧|沒問題|ok|okay|yes|go)(?![a-z])/i.test(t) && !/不|別|沒有|no(?![a-z])|don/i.test(t.replace(/沒問題/g, ''));
}

// 正在等「可以嗎」時收到的訊息算什麼：yes、no，或 null（發問之前就傳出來的，只是處理得慢，不是在回答）。圖片一律不算同意。
export function consentOf(ask, m) {
  if (m.at < ask.at) return null;
  return m.images?.length || m.files?.length ? 'no' : isYes(m.text) ? 'yes' : 'no';
}

// 從排隊的訊息裡拿出這一輪要處理的（圖片太多就留到下一輪），合成交給大腦的內容。
// 檔案：PDF 小的整份附上（files[].doc），其他的把路徑和抽出的文字寫進訊息。
export function takeTurn(queue) {
  let images = 0, files = 0, n = 0;
  const fits = (m) => images + (m.images?.length || 0) <= MAX_IMAGES && files + (m.files?.length || 0) <= MAX_FILES;
  while (n < queue.length && (n === 0 || fits(queue[n]))) { images += queue[n].images?.length || 0; files += queue[n].files?.length || 0; n++; }
  const all = queue.splice(0, n);
  const pics = all.flatMap((m) => m.images || []);
  const docs = all.flatMap((m) => m.files || []);
  const lines = all.filter((m) => m.text).map((m) => (m.voice ? '〔語音〕' : '') + m.text);
  const noText = !lines.length;
  if (pics.length) lines.push(`〔使用者傳了 ${pics.length} 張圖片，附在這則訊息裡〕`);
  if (docs.length) {
    const inline = docs.filter((f) => f.doc).length;
    const where = inline === docs.length ? '，附在這則訊息裡' : inline ? '，PDF 附在這則訊息裡，其他的說明如下' : '，說明如下';
    lines.push(`〔使用者傳了 ${docs.length} 個檔案：${docs.map((f) => f.name).join('、')}${where}〕`);
    for (const f of docs) lines.push(describeFile(f));
  }
  if ((pics.length || docs.length) && noText) {
    const what = pics.length && docs.length ? '圖和檔案' : pics.length ? '圖' : '檔案';
    lines.push(`（沒有附文字：請看${what}，照剛才的對話處理；看不出要做什麼就說${pics.length && !docs.length ? '圖' : '內容'}的重點）`);
  }
  return { ...all[all.length - 1], text: lines.join('\n'), voice: all.some((m) => m.voice), images: pics, files: docs, heard: all.filter((m) => m.voice).map((m) => m.text) };
}

// 一次選好幾張傳來的圖片，LINE 會拆成好幾則：還沒到齊就先等一下（最後一張到之後最多等 4 秒）。
export function waitingForSet(queue, now) {
  const last = queue[queue.length - 1], set = last?.imageSet;
  return !!set?.id && queue.filter((m) => m.imageSet?.id === set.id).length < set.total && now - last.readyAt < 4000;
}

// 從 cloudflared 設定檔找出公開網址（第一個 hostname），給通道卡住檢查用；找不到就回空字串。
export function probeUrl(file, webhookPath = '/line/webhook') {
  try {
    const m = fs.readFileSync(file, 'utf8').match(/^[\s-]*hostname:\s*['"]?([^\s'"#]+)/m);
    return m ? `https://${m[1]}${webhookPath}` : '';
  } catch { return ''; }
}

export class Line extends EventEmitter {
  // opts：{ channelSecret, channelAccessToken, port, path, owners, cloudflaredConfig, dataFile, log, fetch, now,
  //         hear(buffer) → 文字, see(buffer) → { mediaType, data }, sleep,
  //         fileDir：LINE 傳來的檔案存在哪裡（預設 dataFile 旁邊的 line-files） }
  constructor(opts) {
    super();
    this.o = { port: 28790, path: '/line/webhook', ...opts };
    this.o.fileDir ||= path.join(opts.dataFile ? path.dirname(opts.dataFile) : os.tmpdir(), opts.dataFile ? 'line-files' : 'jarvis-line-files');
    this.log = opts.log || (() => {});
    this.fetch = opts.fetch || globalThis.fetch;
    this.now = opts.now || Date.now;
    this.owners = new Set(opts.owners || []);
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.seen = new Set();   // 最近處理過的事件編號（重送的不重複處理）
    this.jobs = [];          // 照收到的順序處理；前面有媒體還在下載時，後面的文字排在它後面
    this.working = false;
    this.code = '';
    this.server = null;
    this.tunnel = null;
    this.stopped = false;
    this.load();
  }

  load() {
    try { for (const id of JSON.parse(fs.readFileSync(this.o.dataFile, 'utf8')).owners || []) this.owners.add(id); } catch {}
  }
  save() {
    if (!this.o.dataFile) return;
    fs.mkdirSync(path.dirname(this.o.dataFile), { recursive: true });
    fs.writeFileSync(this.o.dataFile, JSON.stringify({ owners: [...this.owners] }, null, 2));
  }

  // 還沒有配對過的帳號：產生一組一次性的配對碼（只顯示在這台電腦上），用 LINE 傳這組數字給官方帳號就配對好了。
  newCode() {
    this.code = String(crypto.randomInt(100000, 1000000));
    this.emit('pair-code', this.code);
    return this.code;
  }

  start() {
    this.server = http.createServer((req, res) => this.handle(req, res));
    this.server.on('error', (e) => this.log('LINE 伺服器出錯：' + e.message));
    this.server.listen(this.o.port, '127.0.0.1', () => this.log(`LINE：在本機 ${this.o.port} 埠等訊息`));
    if (!this.owners.size) this.newCode();
    if (this.o.cloudflaredConfig) { this.runTunnel(); this.watchTunnel(); }
  }

  stop() {
    this.stopped = true;
    clearInterval(this.tunnelTimer);
    try { this.server?.close(); } catch {}
    try { this.tunnel?.kill(); } catch {}
  }

  // 通道卡住檢查：換網路（例如改用手機熱點）後，cloudflared 有時沒結束、卻再也連不回 Cloudflare，
  // 外面連進來（LINE、手機 App）都拿到 530，上面的「斷了就重接」也不會發生。
  // 所以每分鐘從外面打一次自己的網址：連續兩次 530 就把通道關掉，讓 exit 那邊重接。
  // 只看 530（Cloudflare 找不到通道）；本機網路不通、其他狀態碼都不算，剛接上的 90 秒內不檢查。
  watchTunnel() {
    const url = this.o.tunnelProbeUrl ?? probeUrl(this.o.cloudflaredConfig, this.o.path);
    if (!url) return;
    this.probeUrl = url;
    this.probeBad = 0;
    this.tunnelTimer = setInterval(() => this.checkTunnel(), this.o.tunnelProbeMs || 60000);
    this.tunnelTimer.unref?.();
  }

  async checkTunnel() {
    if (this.stopped || !this.tunnel || this.now() - (this.tunnelStarted || 0) < 90000) { this.probeBad = 0; return 'skip'; }
    let status;
    try {
      const r = await this.fetch(`${this.probeUrl}?probe=${this.now()}`, { method: 'GET', signal: AbortSignal.timeout(15000) });
      status = r.status;
    } catch { return 'offline'; }
    if (status !== 530) { this.probeBad = 0; return 'ok'; }
    if (++this.probeBad < 2) return 'bad';
    this.probeBad = 0;
    this.log('LINE：外面連不到這台電腦（530），通道卡住了，重開通道');
    try { this.tunnel.kill(); } catch {}
    return 'restart';
  }

  // 公開網址：跑 cloudflared，斷了就隔一段時間再接（最多一分鐘）。
  runTunnel(fails = 0) {
    if (this.stopped) return;
    const exe = this.o.cloudflared || 'cloudflared';
    const p = spawn(exe, ['--config', this.o.cloudflaredConfig, '--no-autoupdate', 'tunnel', 'run'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    this.tunnel = p;
    const started = this.tunnelStarted = this.now();
    let said = false;
    p.stderr.on('data', (d) => {
      const s = String(d);
      if (!said && /Registered tunnel connection/.test(s)) { said = true; this.log('LINE：Cloudflare 通道接上了'); this.emit('tunnel', true); }
      if (/\bERR\b/.test(s)) this.log('LINE 通道：' + s.trim().split('\n').pop().slice(0, 400));   // 留長一點：502 這類錯誤的原因在後半段
    });
    p.on('error', (e) => this.log('LINE：cloudflared 啟動不了：' + e.message));
    p.on('exit', (c) => {
      if (this.stopped) return;
      this.emit('tunnel', false);
      const n = this.now() - started > 120000 ? 0 : fails + 1;
      const wait = Math.min(60000, 2000 * 2 ** Math.min(n, 5));
      this.log(`LINE：Cloudflare 通道斷了（${c}），${Math.round(wait / 1000)} 秒後再接`);
      setTimeout(() => this.runTunnel(n), wait);
    });
  }

  handle(req, res) {
    if (req.method !== 'POST' || req.url.split('?')[0] !== this.o.path) { res.writeHead(404).end(); return; }
    const parts = [];
    let size = 0;
    req.on('data', (d) => { size += d.length; if (size > 1e6) req.destroy(); else parts.push(d); });
    req.on('end', () => {
      const body = Buffer.concat(parts);
      if (!verify(this.o.channelSecret, body, req.headers['x-line-signature'])) {
        this.log('LINE：簽章不對，丟掉這個請求');
        res.writeHead(401).end();
        return;
      }
      res.writeHead(200).end('ok');          // 先回 200，LINE 才不會重送；後面的事慢慢做
      let events = [];
      try { events = JSON.parse(body.toString('utf8')).events || []; } catch {}
      for (const ev of events) {
        try { this.event(ev); } catch (e) { this.log('LINE 事件處理出錯：' + e.message); }
      }
    });
  }

  event(ev) {
    if (ev.type !== 'message' || ev.source?.type !== 'user') return;
    // LINE 後台開了「Webhook 重新傳送」時，沒送到的事件會重送，偶爾同一則會來兩次：看過的不再處理。
    const eid = ev.webhookEventId;
    if (eid) {
      if (this.seen.has(eid)) { this.log('LINE：重複送來的事件，略過'); return; }
      this.seen.add(eid);
      if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value);
    }
    const userId = ev.source.userId;
    const text = ev.message?.type === 'text' ? String(ev.message.text || '').trim() : '';
    if (!this.owners.has(userId)) {
      // 不是配對過的人：只有傳對配對碼才收，其他一律不理、也不回（不讓陌生人知道後面接的是什麼）。
      if (this.code && text === this.code) {
        this.owners.add(userId);
        this.code = '';
        this.save();
        this.log('LINE：配對好了');
        this.emit('paired', userId);
        this.reply(ev.replyToken, '配對好了。之後直接在這裡打字、傳語音、圖片或檔案（PDF、Word、Excel…）給我就行，我做完會回你。').catch(() => {});
      } else this.log('LINE：不認得的帳號傳來訊息，不理它');
      return;
    }
    const msg = { userId, text, replyToken: ev.replyToken, at: this.now(), replied: false };
    const type = ev.message?.type;
    if (type === 'audio' || type === 'image') {
      this.loading(userId);
      this.enqueue(() => this.media(msg, ev.message));
    } else if (type === 'file') {
      this.loading(userId);
      this.enqueue(() => this.file(msg, ev.message));
    } else if (text) this.enqueue(() => { this.emit('message', msg); });
    else this.enqueue(() => { this.tell(msg, '目前看得懂文字、語音、圖片和檔案，這種訊息還不行。'); });
  }

  tell(msg, text) { this.answer(msg, text).catch((e) => this.log('LINE 傳送失敗：' + e.message)); }

  // 前面沒有東西在處理就馬上做，不然排隊，保持使用者傳送的先後。
  enqueue(job) {
    this.jobs.push(job);
    if (this.working) return;
    this.working = true;
    const next = () => {
      while (this.jobs.length) {
        if (this.stopped) { this.jobs = []; break; }
        let p;
        try { p = this.jobs.shift()(); } catch (e) { this.log('LINE 事件處理出錯：' + e.message); }
        if (p?.then) { p.catch((e) => this.log('LINE 事件處理出錯：' + e.message)).then(next); return; }
      }
      this.working = false;
    };
    next();
  }

  async media(msg, message) {
    const voice = message.type === 'audio';
    let timer;
    try {
      const provider = message.contentProvider?.type;
      if (provider && provider !== 'line') throw new MediaError('我只能處理直接用 LINE 傳來的語音和圖片。');
      if (voice && message.duration > MAX_VOICE_SECONDS * 1000) throw new MediaError('這段語音太長了，請控制在五分鐘以內。');
      const work = (async () => {
        const buf = await this.download(message.id);
        return voice ? { text: await this.o.hear(buf), voice: true } : { images: [await this.o.see(buf)], imageSet: message.imageSet };
      })();
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new MediaError('處理太久了，請再傳一次或改用打字。')), MEDIA_MS); });
      Object.assign(msg, await Promise.race([work, late]));
    } catch (e) {
      this.log(`LINE ${voice ? '語音' : '圖片'}處理失敗：${e.message}${e.cause ? '（' + e.cause.message + '）' : ''}`);
      this.tell(msg, e instanceof MediaError ? e.message : `這${voice ? '段語音' : '張圖片'}處理失敗了，請再傳一次。`);
      return;
    } finally { clearTimeout(timer); }
    if (this.stopped) return;
    msg.readyAt = this.now();
    this.emit('message', msg);
  }

  // 檔案（PDF、Word、Excel、文字檔…）：下載、存到 fileDir（檔名前面加時間，不會蓋掉舊的），整理成大腦看得懂的樣子。
  async file(msg, message) {
    const name = String(message.fileName || 'file');
    let timer;
    try {
      if (Number(message.fileSize) > MAX_FILE_BYTES) throw new MediaError(`這個檔案太大了，我最多收 ${MAX_FILE_BYTES / 1e6} MB。`);
      const work = (async () => {
        const buf = await this.download(message.id, MAX_FILE_BYTES);
        const saved = saveFile(this.o.fileDir, name, buf, new Date(this.now()));
        this.log(`LINE 檔案存好了：${saved}（${buf.length} bytes）`);
        return { files: [prepareFile(saved, buf, name)] };
      })();
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new MediaError('處理太久了，請再傳一次。')), MEDIA_MS); });
      Object.assign(msg, await Promise.race([work, late]));
    } catch (e) {
      this.log(`LINE 檔案處理失敗：${e.message}${e.cause ? '（' + e.cause.message + '）' : ''}`);
      this.tell(msg, e instanceof MediaError ? e.message : `檔案「${name}」處理失敗了，請再傳一次。`);
      return;
    } finally { clearTimeout(timer); }
    if (this.stopped) return;
    msg.readyAt = this.now();
    this.emit('message', msg);
  }

  // 下載使用者傳來的檔案。202 表示 LINE 還在準備、或網路一時連不上，隔一下再試；大小、時間、次數都有上限。
  async download(id, max = MAX_BYTES) {
    if (!/^\d+$/.test(String(id))) throw new MediaError('這則訊息的內容讀不到，請再傳一次。');
    const signal = AbortSignal.timeout(DOWNLOAD_MS);
    const tooBig = () => new MediaError(`這個檔案太大了，我最多收 ${max / 1e6} MB。`);
    let netFails = 0;
    try {
      for (let i = 0; i < MAX_TRIES; i++) {
        if (i) await this.sleep(Math.min(4000, 500 * 2 ** (i - 1)));
        if (signal.aborted) throw new Error('逾時');
        const once = AbortSignal.any([signal, AbortSignal.timeout(ATTEMPT_MS)]);
        let r, sent = false;
        try {
          r = await this.fetch(`${DATA_API}/message/${id}/content`, { headers: { authorization: 'Bearer ' + this.o.channelAccessToken }, signal: once, redirect: 'error' });
          sent = true;
          if (r.status === 202) { await r.body?.cancel(); continue; }
          if (!r.ok) { await r.body?.cancel(); throw new Error('HTTP ' + r.status); }
          if (Number(r.headers.get('content-length')) > max) { await r.body?.cancel(); throw tooBig(); }
          const parts = [];
          let size = 0;
          for await (const d of r.body || []) {
            size += d.length;
            if (size > max) throw tooBig();      // 離開迴圈會順便取消下載
            parts.push(d);
          }
          if (!size) throw new Error('內容是空的');
          return Buffer.concat(parts);
        } catch (e) {
          // 連不上、或這一次卡太久（包含下載到一半斷掉）：重連再試。LINE 明確回了錯誤、檔案太大就不用再試。
          const net = !sent || once.aborted || /terminated|aborted|ECONNRESET|socket/i.test(String(e.cause?.code || e.message));
          if (e instanceof MediaError || /^HTTP |內容是空的/.test(e.message) || !net) throw e;
          if (signal.aborted || ++netFails >= NET_TRIES) throw e;
          this.log(`LINE 下載${sent ? '到一半斷了' : '連不上'}（${e.cause?.code || e.message}），再試一次`);
          continue;
        }
      }
    } catch (e) {
      if (e instanceof MediaError) throw e;
      throw new MediaError('從 LINE 下載失敗了，請再傳一次。', { cause: e });
    }
    throw new MediaError('LINE 那邊一直還沒準備好這個檔案，請稍後再傳一次。');
  }

  async call(url, body) {
    const r = await this.fetch(API + url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + this.o.channelAccessToken },
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      let why = '';
      try { why = (await r.text()).slice(0, 200); } catch {}
      throw new Error(`LINE ${url} ${r.status} ${why}`);
    }
  }

  // messages：字串或訊息物件；字串會先自動分段（模型忘了分段時的保底），再照長度切開。quick：快速回覆按鈕的文字。
  build(text, quick) {
    const msgs = chunks(paragraphize(text)).map((t) => ({ type: 'text', text: t }));
    if (quick?.length && msgs.length) msgs[msgs.length - 1].quickReply = { items: quick.map((q) => ({ type: 'action', action: { type: 'message', label: q, text: q } })) };
    return msgs;
  }
  reply(token, text, quick) { return this.call('/message/reply', { replyToken: token, messages: this.build(text, quick) }); }
  push(to, text, quick) { return this.call('/message/push', { to, messages: this.build(text, quick) }); }

  // 回給某一則訊息：回覆權杖還新鮮就用回覆（不算免費則數），太久了或用過了改用推播。
  async answer(msg, text, quick) {
    if (!String(text || '').trim()) return;
    if (msg.replyToken && !msg.replied && this.now() - msg.at < REPLY_FRESH) {
      msg.replied = true;
      try { await this.reply(msg.replyToken, text, quick); return; } catch (e) { this.log('LINE 回覆失敗，改用推播：' + e.message); }
    }
    await this.push(msg.userId, text, quick);
  }

  // 對話框裡顯示「輸入中」動畫（最多 60 秒，傳出訊息就消失）。
  loading(userId, seconds = 60) {
    return this.call('/chat/loading/start', { chatId: userId, loadingSeconds: Math.max(5, Math.min(60, Math.round(seconds / 5) * 5)) })
      .catch((e) => this.log('LINE 輸入中動畫失敗：' + e.message));
  }
}
