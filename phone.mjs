// 手機 App（Jarvis iPhone App）：取代 LINE 官方帳號。用自己的 App 跟這台 Jarvis 打字、傳語音、互傳任何檔案、直接通話。
// 這台電腦開一個只聽本機的小伺服器（預設 127.0.0.1:28792，路徑都在 /phone 底下），公開網址由 Cloudflare 通道轉進來，出門也連得到。
// 沒有則數上限：訊息都存在這台電腦的收件匣（phone/messages.jsonl），手機連上就補齊；App 關著時用 Apple 推播提醒（有設定才用）。
//
// 安全：Jarvis 能完全操作這台電腦，所以每支手機都要配對過。
// - 配對：電腦上顯示一次性配對碼（QR code），10 分鐘內有效、只能用一次、猜錯 5 次就作廢。
// - 手機在自己的 Secure Enclave 產生 P-256 金鑰，配對時只把公鑰交給電腦；之後每個請求都用私鑰簽章
//   （方法、路徑、時間、一次性編號、內容的雜湊），電腦用公鑰驗。電腦這邊沒有任何能冒充手機的密鑰。
// - 取消配對：從電腦（系統匣選單、跟 Jarvis 說）或手機自己都可以，取消之後那支手機的簽章一律不收。
// 這個檔不引用 Electron，單元測試（test/phonetest.mjs）可以直接跑。
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';
import { MediaError } from './media.mjs';
import { safeName, prepareFile } from './files.mjs';
import { paragraphize } from './textfmt.mjs';

export const MAX_FILE = 200e6;          // 單一檔案最大（兩個方向都一樣）
export const CHUNK = 8e6;               // 上傳一次送多少（Cloudflare 一個請求最多 100 MB，分段送）
const SKEW = 5 * 60000;                 // 簽章時間最多差多少
export const KEEP_ALIVE = 120000;       // 閒置連線留多久：要比 cloudflared 的 90 秒長（見 start()）
const PAIR_MS = 10 * 60000;             // 配對碼有效多久
const PAIR_TRIES = 5;                   // 配對碼最多猜錯幾次
const KEEP_DAYS = 60;                   // 訊息、檔案留多久
const MAX_TEXT = 20000;                 // 一則訊息最多幾個字
const MEDIA_MS = 150000;                // 一則語音、圖片整個處理最多多久
const MAX_IMAGES = 8;
const SR = 16000;

const b64u = (b) => Buffer.from(b).toString('base64url');
export const sha256 = (b) => crypto.createHash('sha256').update(b ?? '').digest('hex');
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const json = (res, code, body) => { const b = Buffer.from(JSON.stringify(body)); res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': b.length, 'cache-control': 'no-store' }).end(b); };
const fail = (res, code, error) => json(res, code, { error });

// 配對碼：10 個字，不用容易看錯的 0/O、1/I/L。
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export function pairCode() { let s = ''; for (let i = 0; i < 10; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]; return s; }

// 手機的公鑰：P-256，X9.63 未壓縮格式（0x04 + X + Y，65 bytes），base64url。CryptoKit 的 x963Representation 就是這個。
export function phoneKey(raw) {
  const b = Buffer.from(String(raw || ''), 'base64url');
  if (b.length !== 65 || b[0] !== 4) throw new Error('公鑰格式不對');
  return crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(b.subarray(1, 33)), y: b64u(b.subarray(33)) }, format: 'jwk' });
}

// 簽章的內容：方法、路徑（含查詢字串）、時間（毫秒）、一次性編號、內容的 SHA-256（hex）。用換行分開。
export function signedText(method, url, ts, nonce, bodyHash) { return [String(method).toUpperCase(), url, ts, nonce, bodyHash].join('\n'); }

// 手機那邊怎麼簽（測試、模擬手機用）：Jarvis-Auth: <裝置編號>.<時間>.<編號>.<DER 簽章 base64url>
export function authHeader(deviceId, privateKey, method, url, body = '', now = Date.now(), nonce = crypto.randomUUID()) {
  const sig = crypto.sign('sha256', Buffer.from(signedText(method, url, now, nonce, sha256(body))), { key: privateKey, dsaEncoding: 'der' });
  return `${deviceId}.${now}.${nonce}.${b64u(sig)}`;
}

const MIME = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.json': 'application/json', '.html': 'text/html; charset=utf-8', '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.ipa': 'application/octet-stream',
};
export const mimeOf = (name) => MIME[path.extname(String(name)).toLowerCase()] || 'application/octet-stream';

// ── 通話：從手機一路送來的聲音（16 kHz、16-bit 單聲道）裡，找出一句一句的話 ─────────────────
// 用音量判斷：先學背景噪音有多大，比它大很多就算在講話；講完靜下來 endMs 就算一句結束。
export class Endpointer {
  constructor({ onStart = () => {}, onUtterance = () => {}, endMs = 800, minSpeechMs = 250, maxMs = 30000, floor = 300 } = {}) {
    Object.assign(this, { onStart, onUtterance, endMs, minSpeechMs, maxMs });
    this.frame = SR / 50;               // 20 毫秒一格
    this.floor = floor;                 // 背景噪音（RMS）
    this.rest = new Int16Array(0);
    this.reset();
  }
  reset() { this.speaking = false; this.parts = []; this.pre = []; this.run = 0; this.voiced = 0; this.silence = 0; this.len = 0; }
  threshold() { return Math.max(500, this.floor * 3.5); }
  push(pcm) {
    let all = pcm;
    if (this.rest.length) { all = new Int16Array(this.rest.length + pcm.length); all.set(this.rest); all.set(pcm, this.rest.length); }
    let i = 0;
    for (; i + this.frame <= all.length; i += this.frame) this.step(all.slice(i, i + this.frame));
    this.rest = all.slice(i);
  }
  step(f) {
    let sum = 0;
    for (let i = 0; i < f.length; i++) sum += f[i] * f[i];
    const rms = Math.sqrt(sum / f.length), th = this.threshold(), ms = 20;
    if (!this.speaking) {
      this.pre.push(f);
      if (this.pre.length > 15) this.pre.shift();          // 開口前留 300 毫秒，句首才不會被切掉
      if (rms > th) { if (++this.run >= 3) { this.speaking = true; this.parts = [...this.pre]; this.len = this.parts.length * ms; this.voiced = this.run * ms; this.silence = 0; this.pre = []; this.onStart(); } }
      else { this.run = 0; this.floor = this.floor * 0.95 + Math.min(rms, this.floor * 4) * 0.05; }
      return;
    }
    this.parts.push(f);
    this.len += ms;
    if (rms > th * 0.6) { this.silence = 0; this.voiced += ms; } else this.silence += ms;
    if (this.silence >= this.endMs || this.len >= this.maxMs) this.finish();
  }
  finish() {
    const ok = this.voiced >= this.minSpeechMs, parts = this.parts;
    this.reset();
    if (!ok) return;
    const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    this.onUtterance(out);
  }
}

export class Phone extends EventEmitter {
  // o：{ dir（資料放哪裡）, name（這台電腦叫什麼，例如 Windows）, port, publicUrl, log, now,
  //      hear(buffer) → 文字（語音訊息）, see(buffer) → { mediaType, data }（圖片）, transcribe(pcm) → { text }（通話）,
  //      speak(text) → mp3 Buffer 或 null（通話時唸給手機聽）, apns（apns.mjs 的 Apns，沒設定就不推播）, pushPreview }
  constructor(o) {
    super();
    this.o = { port: 28792, name: 'Jarvis', pushPreview: true, ...o };
    this.log = o.log || (() => {});
    this.now = o.now || Date.now;
    this.dir = path.join(o.dir, 'phone');
    this.fileDir = path.join(this.dir, 'files');
    fs.mkdirSync(this.fileDir, { recursive: true });
    this.devices = new Map();           // 裝置編號 → { id, name, key, pairedAt, lastSeen, apnsToken }
    this.keys = new Map();              // 裝置編號 → KeyObject
    this.nonces = new Map();            // 用過的一次性編號 → 時間（防重送）
    this.messages = [];                 // { seq, at, from: 'me' | 'jarvis', device?, text, quick?, files?, call?, replyTo?: { seq?, from, text } }
    this.files = new Map();             // 檔案編號 → { id, name, size, mime, path, at, from }
    this.uploads = new Map();           // 上傳中 → { device, name, total, got, tmp, at }
    this.cids = new Map();              // 手機送來的訊息編號 → seq（重送不重複處理）
    this.live = new Set();              // 連著的即時連線 { ws, device }
    this.calls = new Map();             // 裝置編號 → 通話 { ws, ep, chain, playing }
    this.pairing = null;                // { code, until, tries }
    this.pairHits = [];                 // 最近一小時配對嘗試的時間（全部加起來限次數）
    this.jobs = Promise.resolve();      // 一則一則照順序處理（語音要先辨識完，後面的文字才不會插隊）
    this.seq = 0;
    this.server = null;
    this.stopped = false;
    this.load();
  }

  // ── 存檔 ───────────────────────────────────────────────
  load() {
    let d = {};
    try { d = JSON.parse(fs.readFileSync(path.join(this.dir, 'devices.json'), 'utf8')); } catch {}
    this.id = d.computerId || b64u(crypto.randomBytes(12));
    for (const x of d.devices || []) { try { this.keys.set(x.id, phoneKey(x.key)); this.devices.set(x.id, x); } catch {} }
    try { for (const f of JSON.parse(fs.readFileSync(path.join(this.dir, 'files.json'), 'utf8'))) this.files.set(f.id, f); } catch {}
    const cutoff = this.now() - KEEP_DAYS * 86400e3;
    let pruned = false;
    try {
      for (const line of fs.readFileSync(path.join(this.dir, 'messages.jsonl'), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { const m = JSON.parse(line); this.seq = Math.max(this.seq, m.seq); if (m.at >= cutoff) this.messages.push(m); else pruned = true; } catch {}
      }
    } catch {}
    for (const [id, f] of this.files) if (f.at < cutoff) { try { fs.unlinkSync(f.path); } catch {} this.files.delete(id); pruned = true; }
    if (pruned) { this.rewrite(); this.saveFiles(); }
    if (!d.computerId) this.saveDevices();
  }
  saveDevices() {
    fs.writeFileSync(path.join(this.dir, 'devices.json'), JSON.stringify({ computerId: this.id, devices: [...this.devices.values()] }, null, 2));
  }
  saveFiles() { fs.writeFileSync(path.join(this.dir, 'files.json'), JSON.stringify([...this.files.values()])); }
  rewrite() { fs.writeFileSync(path.join(this.dir, 'messages.jsonl'), this.messages.map((m) => JSON.stringify(m) + '\n').join('')); }

  // 有配對的手機時，給主程式當「LINE 帳號」用：所有手機共用一個收件匣，所以只有一個收件人。
  get owners() { return new Set(this.devices.size ? ['phone:*'] : []); }
  list() { return [...this.devices.values()].map((d) => ({ id: d.id, name: d.name, pairedAt: d.pairedAt, lastSeen: d.lastSeen, push: !!d.apnsToken, online: this.isOnline(d.id) })); }
  isOnline(id) { for (const c of this.live) if (c.device === id) return true; return false; }

  // ── 啟動、停止 ──────────────────────────────────────────
  start() {
    this.server = http.createServer((req, res) => { this.handle(req, res).catch((e) => { this.log('手機 App：處理請求出錯：' + e.message); if (!res.headersSent) fail(res, 500, '電腦這邊出錯了'); }); });
    // 前面是 cloudflared，它跟這裡的閒置連線會留 90 秒再重用。Node 預設 5 秒就關，cloudflared 剛好拿到剛被關的連線時：
    // GET 它會自己重送，POST（通過、留言、一次通過）不會，手機就收到 Cloudflare 的 502。所以這邊要撐得比它久，讓它先關。
    this.server.keepAliveTimeout = KEEP_ALIVE;
    this.server.headersTimeout = KEEP_ALIVE + 5000;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 1e6 });
    this.server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head));
    this.server.on('error', (e) => this.log('手機 App 伺服器出錯：' + e.message));
    this.server.listen(this.o.port, '127.0.0.1', () => this.log(`手機 App：在本機 ${this.o.port} 埠等連線`));
    this.sweep = setInterval(() => this.cleanup(), 10 * 60000);
    this.sweep.unref?.();
    return new Promise((r) => this.server.once('listening', r));
  }
  get port() { return this.server?.address()?.port || this.o.port; }
  stop() {
    this.stopped = true;
    clearInterval(this.sweep);
    for (const c of this.live) try { c.ws.terminate(); } catch {}
    for (const c of this.calls.values()) try { c.ws.terminate(); } catch {}
    try { this.server?.close(); } catch {}
  }
  cleanup() {
    const now = this.now();
    for (const [id, u] of this.uploads) if (now - u.at > 3600e3) { try { fs.unlinkSync(u.tmp); } catch {} this.uploads.delete(id); }
    for (const [k, t] of this.nonces) if (now - t > SKEW * 2) this.nonces.delete(k);
  }

  // ── 配對 ───────────────────────────────────────────────
  // 產生新的配對碼（舊的作廢）。回傳要做成 QR code 的連結：用 iPhone 相機或 App 裡的掃描都能開。
  newPairing(publicUrl = this.o.publicUrl) {
    this.pairing = { code: pairCode(), until: this.now() + PAIR_MS, tries: 0 };
    const base = String(publicUrl || '').replace(/\/+$/, '');
    const link = `jarvisapp://pair?u=${encodeURIComponent(base)}&c=${this.pairing.code}&n=${encodeURIComponent(this.o.name)}`;
    return { code: this.pairing.code, until: this.pairing.until, link, url: base };
  }
  cancelPairing() { this.pairing = null; }

  unpair(id, why = '') {
    const d = this.devices.get(id);
    if (!d) return false;
    this.devices.delete(id);
    this.keys.delete(id);
    this.saveDevices();
    for (const c of [...this.live]) if (c.device === id) { try { c.ws.close(4001, 'unpaired'); } catch {} this.live.delete(c); }
    this.calls.get(id)?.ws.close(4001, 'unpaired');
    this.log(`手機 App：取消配對「${d.name}」${why}`);
    this.emit('unpaired', d);
    return true;
  }
  find(name) {
    const s = String(name || '').trim().toLowerCase();
    return [...this.devices.values()].find((d) => d.id === name || d.name.toLowerCase() === s) || [...this.devices.values()].find((d) => s && d.name.toLowerCase().includes(s));
  }

  async pair(req, res) {
    const now = this.now();
    this.pairHits = this.pairHits.filter((t) => now - t < 3600e3);
    if (this.pairHits.length >= 30) return fail(res, 429, '配對嘗試太多次了，請一小時後再試。');
    this.pairHits.push(now);
    let b;
    try { b = JSON.parse((await this.body(req, 8000)).toString('utf8')); } catch { return fail(res, 400, '格式不對'); }
    const p = this.pairing;
    if (!p || now > p.until) return fail(res, 403, '配對碼過期了，請在電腦上重新產生一個。');
    if (!same(String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), p.code)) {
      if (++p.tries >= PAIR_TRIES) { this.pairing = null; this.log('手機 App：配對碼猜錯太多次，作廢'); }
      return fail(res, 403, '配對碼不對。');
    }
    let key;
    try { key = phoneKey(b.key); } catch (e) { return fail(res, 400, e.message); }
    this.pairing = null;
    const d = { id: b64u(crypto.randomBytes(16)), name: String(b.name || 'iPhone').replace(/[\r\n\t]/g, ' ').slice(0, 40), key: String(b.key), pairedAt: now, lastSeen: now };
    this.devices.set(d.id, d);
    this.keys.set(d.id, key);
    this.saveDevices();
    this.log(`手機 App：配對好了「${d.name}」`);
    this.emit('paired', d);
    json(res, 200, { deviceId: d.id, computerId: this.id, computer: this.o.name, last: this.seq });
  }

  // ── 驗證：每個請求都要有手機的簽章 ───────────────────────
  check(header, method, url, bodyHash) {
    const [id, ts, nonce, sig] = String(header || '').split('.');
    if (!id || !ts || !nonce || !sig) return { why: '沒有簽章' };
    const key = this.keys.get(id);
    if (!key) return { why: '這支手機沒有配對，或已經取消配對了' };
    const now = this.now();
    if (!(Math.abs(now - Number(ts)) <= SKEW)) return { why: '手機和電腦的時間差太多' };
    if (!/^[\w-]{8,80}$/.test(nonce) || this.nonces.has(id + nonce)) return { why: '重複的請求' };
    let ok = false;
    try { ok = crypto.verify('sha256', Buffer.from(signedText(method, url, ts, nonce, bodyHash)), { key, dsaEncoding: 'der' }, Buffer.from(sig, 'base64url')); } catch {}
    if (!ok) return { why: '簽章不對' };
    this.nonces.set(id + nonce, now);
    const d = this.devices.get(id);
    if (now - (d.lastSeen || 0) > 60000) { d.lastSeen = now; this.saveDevices(); }
    return { device: id };
  }

  body(req, max) {
    return new Promise((resolve, reject) => {
      const parts = [];
      let size = 0;
      req.on('data', (d) => { size += d.length; if (size > max) { reject(Object.assign(new Error('太大'), { code: 413 })); req.destroy(); } else parts.push(d); });
      req.on('end', () => resolve(Buffer.concat(parts)));
      req.on('error', reject);
    });
  }

  async handle(req, res) {
    const url = req.url || '/';
    const [p, q = ''] = url.split('?');
    const query = new URLSearchParams(q);
    // 外部 AI 助理 Astro 的通道（astro.mjs）：自己用密鑰驗證，跟手機的簽章分開；沒有接上就跟其他路徑一樣 404。
    if (this.o.astro && (p === '/astro' || p.startsWith('/astro/'))) return this.o.astro(req, res);
    // 外部 agent 的 MCP 伺服器（mcp.mjs）：/mcp、/oauth/*、/.well-known/oauth-*，自己用 OAuth 權杖驗證。
    if (this.o.mcp?.match(p)) return this.o.mcp.handle(req, res);
    if (!p.startsWith('/phone/')) return fail(res, 404, 'not found');
    if (req.method === 'GET' && p.startsWith('/phone/app')) return this.install(req, res, p);
    if (req.method === 'POST' && p === '/phone/pair') return this.pair(req, res);
    const max = p === '/phone/upload' ? CHUNK + 1024 : 256e3;
    let body;
    try { body = req.method === 'GET' ? Buffer.alloc(0) : await this.body(req, max); } catch (e) { return fail(res, e.code === 413 ? 413 : 400, e.code === 413 ? '太大了' : '讀不到內容'); }
    const a = this.check(req.headers['jarvis-auth'], req.method, url, sha256(body));
    if (!a.device) { this.log('手機 App：擋下一個請求（' + a.why + '）'); return fail(res, 401, a.why); }
    const dev = a.device;
    const jsonBody = () => { try { return JSON.parse(body.toString('utf8') || '{}'); } catch { return null; } };
    if (req.method === 'GET' && p === '/phone/sync') {
      const after = Number(query.get('after')) || 0, limit = Math.min(500, Number(query.get('limit')) || 200);
      const list = this.messages.filter((m) => m.seq > after);
      return json(res, 200, { computer: this.o.name, computerId: this.id, last: this.seq, messages: list.slice(0, limit), more: list.length > limit });
    }
    if (req.method === 'POST' && p === '/phone/send') { const b = jsonBody(); return b ? this.receive(dev, b, res) : fail(res, 400, '格式不對'); }
    if (req.method === 'POST' && p === '/phone/upload') return this.upload(dev, query, body, res);
    if (req.method === 'GET' && p.startsWith('/phone/file/')) return this.download(decodeURIComponent(p.slice(12)), req, res);
    if (req.method === 'POST' && p === '/phone/push-token') {
      const b = jsonBody();
      const t = String(b?.token || '');
      if (t && !/^[0-9a-f]{32,200}$/i.test(t)) return fail(res, 400, '推播權杖格式不對');
      this.devices.get(dev).apnsToken = t || undefined;
      this.saveDevices();
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && p === '/phone/unpair') { this.unpair(dev, '（手機自己取消的）'); return json(res, 200, { ok: true }); }
    if (req.method === 'GET' && p === '/phone/me') return json(res, 200, { computer: this.o.name, computerId: this.id, device: this.list().find((d) => d.id === dev), last: this.seq });
    // 主程式加掛的路徑（例如 phone-tasks.mjs 的背景工作清單）：一樣要先通過上面的簽章驗證。
    const extra = await this.o.routes?.(req.method, p, query, dev, body);
    if (extra?.file) return this.sendLocal(extra.file, res);
    if (extra) return json(res, extra.code || 200, extra.body);
    return fail(res, 404, 'not found');
  }

  // ── 訊息 ───────────────────────────────────────────────
  post(m) {
    const msg = { seq: ++this.seq, at: this.now(), ...m };
    this.messages.push(msg);
    fs.appendFileSync(path.join(this.dir, 'messages.jsonl'), JSON.stringify(msg) + '\n');
    this.broadcast({ type: 'message', message: msg });
    if (msg.from === 'jarvis') this.pushAway(msg);
    return msg;
  }
  broadcast(ev, except) {
    const s = JSON.stringify(ev);
    for (const c of this.live) if (c.device !== except) try { c.ws.send(s); } catch {}
  }

  // 手機送來一則訊息：{ cid, text, files: [{ id, kind: 'image' | 'voice' | 'file' }], replyTo?: { seq, text } }
  receive(dev, b, res) {
    const cid = String(b.cid || '').slice(0, 80);
    if (cid && this.cids.has(cid)) return json(res, 200, { seq: this.cids.get(cid), dup: true });
    const text = String(b.text || '').slice(0, MAX_TEXT).trim();
    const atts = [];
    for (const x of Array.isArray(b.files) ? b.files.slice(0, 20) : []) {
      const f = this.files.get(String(x.id));
      if (!f || f.device !== dev) return fail(res, 400, '找不到附件，請重新上傳。');
      atts.push({ f, kind: ['image', 'voice'].includes(x.kind) ? x.kind : 'file' });
    }
    if (!text && !atts.length) return fail(res, 400, '沒有內容');
    const replyTo = this.replyRef(b.replyTo);
    const msg = this.post({ from: 'me', device: dev, cid: cid || undefined, text, files: atts.length ? atts.map(({ f, kind }) => ({ ...this.pub(f), kind })) : undefined, replyTo });
    if (cid) { this.cids.set(cid, msg.seq); if (this.cids.size > 500) this.cids.delete(this.cids.keys().next().value); }
    json(res, 200, { seq: msg.seq });
    this.enqueue(() => this.prepare(dev, text, atts, msg));
  }

  // 右滑回覆：手機帶 replyTo: { seq, text }。有這則就用存檔裡的原文（不信手機給的），找不到才用手機給的字。
  // 舊版 App 不帶這個欄位，回傳 undefined，一切照舊。
  replyRef(r) {
    if (!r || typeof r !== 'object') return undefined;
    const seq = Number(r.seq) || 0;
    const orig = seq ? this.messages.find((m) => m.seq === seq) : null;
    let text = orig ? orig.text || (orig.files?.length ? orig.files.map((f) => `〔${f.kind === 'image' ? '圖片' : f.kind === 'voice' ? '語音' : '檔案'}：${f.name}〕`).join(' ') : '') : String(r.text || '');
    text = text.replace(/\s+/g, ' ').trim().slice(0, 300);
    if (!text && !orig) return undefined;
    return { seq: orig ? seq : undefined, from: orig ? orig.from : (r.from === 'me' ? 'me' : 'jarvis'), text };
  }

  enqueue(job) { this.jobs = this.jobs.then(job).catch((e) => this.log('手機 App：處理訊息出錯：' + e.message)); return this.jobs; }

  // 語音先辨識、圖片先縮小、檔案整理成大腦看得懂的樣子，再交給主程式（跟 LINE 的訊息長得一樣）。
  async prepare(dev, text, atts, posted) {
    const msg = { userId: 'phone:' + dev, via: 'phone', text, at: posted.at, replied: false };
    const images = [], files = [], heard = [];
    for (const { f, kind } of atts) {
      let timer;
      try {
        const buf = fs.readFileSync(f.path);
        const work = kind === 'voice' ? this.o.hear(buf).then((t) => heard.push(t))
          : kind === 'image' && images.length < MAX_IMAGES ? this.o.see(buf).then((x) => images.push(x))
          : Promise.resolve(files.push(prepareFile(f.path, buf, f.name)));
        await Promise.race([work, new Promise((_, rej) => { timer = setTimeout(() => rej(new MediaError('處理太久了，請再傳一次。')), MEDIA_MS); })]);
      } catch (e) {
        this.log(`手機 App：${f.name} 處理失敗：${e.message}${e.cause ? '（' + e.cause.message + '）' : ''}`);
        if (kind === 'image') { files.push(prepareFile(f.path, Buffer.alloc(0), f.name)); continue; }   // 圖片看不了就當成一般檔案交給大腦
        this.post({ from: 'jarvis', text: e instanceof MediaError ? e.message : `「${f.name}」處理失敗了，請再傳一次。` });
        if (!text && atts.length === 1) return;
      } finally { clearTimeout(timer); }
    }
    if (heard.length) { msg.voice = true; msg.text = [...heard, text].filter(Boolean).join('\n'); msg.heard = [...heard]; }
    if (images.length) msg.images = images;
    if (files.length) msg.files = files;
    if (!msg.text && !images.length && !files.length) return;
    const rt = posted.replyTo;
    if (rt?.text) {
      const q = rt.text.length > 200 ? rt.text.slice(0, 200) + '…' : rt.text;
      msg.replyTo = rt;
      msg.text = `（回覆${rt.from === 'me' ? '我自己' : '你'}之前說的：「${q}」）\n${msg.text || ''}`.trim();
    }
    if (this.stopped) return;
    msg.readyAt = this.now();
    this.emit('message', msg);
  }

  // 主程式回話（跟 Line.answer 一樣的用法）。通話中的那一輪：還沒唸過的話也唸給手機聽。
  async answer(msg, text, quick) {
    text = String(text || '').trim();
    if (!text) return;
    if (!msg?.call) text = paragraphize(text);   // 文字訊息自動分段；通話中的回答是要唸的，不動
    const m = this.post({ from: 'jarvis', text, quick: quick?.length ? quick : undefined, call: msg?.call || undefined });
    if (msg?.call && !msg.spoken) this.callSay(msg.userId, text);
    return m;
  }
  loading(userId, seconds = 60) { this.broadcast({ type: 'typing', seconds }); return Promise.resolve(); }

  // 把電腦上的檔案傳到手機。
  sendFile(file, note = '') {
    const st = fs.statSync(file);
    if (!st.isFile()) throw new Error('這不是檔案：' + file);
    if (st.size > MAX_FILE) throw new Error(`檔案太大了，最多 ${MAX_FILE / 1e6} MB。`);
    const name = path.basename(file);
    const id = b64u(crypto.randomBytes(12));
    const dest = path.join(this.fileDir, id + path.extname(name).slice(0, 12));
    fs.copyFileSync(file, dest);
    const f = { id, name, size: st.size, mime: mimeOf(name), path: dest, at: this.now(), from: 'jarvis' };
    this.files.set(id, f);
    this.saveFiles();
    return this.post({ from: 'jarvis', text: String(note || '').trim(), files: [{ ...this.pub(f), kind: f.mime.startsWith('image/') ? 'image' : 'file' }] });
  }
  pub(f) { return { id: f.id, name: f.name, size: f.size, mime: f.mime }; }

  // ── 檔案上傳（分段）：POST /phone/upload?id=上傳編號&offset=已送&total=總大小&name=檔名，body 是這一段的內容 ─────
  upload(dev, q, body, res) {
    const id = String(q.get('id') || ''), offset = Number(q.get('offset')), total = Number(q.get('total'));
    const name = String(q.get('name') || 'file').slice(0, 200);
    if (!/^[\w-]{8,64}$/.test(id) || !Number.isInteger(offset) || !Number.isInteger(total) || total <= 0) return fail(res, 400, '格式不對');
    if (total > MAX_FILE) return fail(res, 413, `檔案太大了，最多 ${MAX_FILE / 1e6} MB。`);
    let u = this.uploads.get(id);
    if (!u) {
      if (offset !== 0) return fail(res, 409, '找不到這個上傳，請重新上傳。');
      u = { device: dev, name, total, got: 0, tmp: path.join(this.fileDir, 'up-' + b64u(crypto.randomBytes(9))), at: this.now() };
      fs.writeFileSync(u.tmp, '');
      this.uploads.set(id, u);
    }
    if (u.device !== dev || u.total !== total) return fail(res, 409, '上傳資料對不上，請重新上傳。');
    if (offset !== u.got) return json(res, 409, { error: '段落順序不對', got: u.got });
    if (u.got + body.length > total) return fail(res, 400, '內容比說好的還多');
    fs.appendFileSync(u.tmp, body);
    u.got += body.length;
    u.at = this.now();
    if (u.got < total) return json(res, 200, { got: u.got });
    this.uploads.delete(id);
    const fid = b64u(crypto.randomBytes(12));
    const dest = path.join(this.fileDir, safeName(u.name, new Date(this.now())).replace(/^(\d{8}-\d{6})_/, `$1_${fid.slice(0, 6)}_`));
    fs.renameSync(u.tmp, dest);
    const f = { id: fid, name: path.basename(u.name.replace(/\\/g, '/')) || 'file', size: total, mime: mimeOf(u.name), path: dest, at: this.now(), from: 'me', device: dev };
    this.files.set(fid, f);
    this.saveFiles();
    this.log(`手機 App：收到檔案 ${f.name}（${total} bytes）`);
    json(res, 200, { got: total, fileId: fid });
  }

  // 加掛的路徑要回傳電腦上的檔案（例如待驗收的成果）：{ path, name, mime, size }，路徑由那個模組自己檢查過才會到這裡
  sendLocal(f, res) {
    let st;
    try { st = fs.statSync(f.path); } catch { return fail(res, 404, '檔案已經不在了'); }
    if (!st.isFile() || st.size > MAX_FILE) return fail(res, 403, '這個檔案不能給');
    res.writeHead(200, { 'content-type': f.mime || mimeOf(f.name || f.path), 'content-length': st.size, 'cache-control': 'no-store',
      'x-content-type-options': 'nosniff', 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name || path.basename(f.path))}` });
    fs.createReadStream(f.path).pipe(res);
  }

  download(id, req, res) {
    const f = this.files.get(id);
    if (!f || !fs.existsSync(f.path)) return fail(res, 404, '檔案已經不在了');
    res.writeHead(200, { 'content-type': f.mime, 'content-length': f.size, 'cache-control': 'no-store',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}` });
    fs.createReadStream(f.path).pipe(res);
  }

  // ── 安裝頁：iPhone 用 Safari 打開 /phone/app 就能直接安裝（ad hoc 簽章，只有註冊過的手機裝得起來，裡面沒有任何密鑰） ─────
  install(req, res, p) {
    const dir = path.join(this.dir, 'app');
    let info = {};
    try { info = JSON.parse(fs.readFileSync(path.join(dir, 'info.json'), 'utf8')); } catch {}
    const ipa = path.join(dir, 'Jarvis.ipa');
    if (!info.bundleId || !fs.existsSync(ipa)) return fail(res, 404, '還沒有可以安裝的版本');
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').replace(/[^\w.:-]/g, '');
    const base = `https://${host}`;
    const esc = (s) => String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
    if (p === '/phone/app/Jarvis.ipa') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': fs.statSync(ipa).size, 'cache-control': 'no-store' });
      return fs.createReadStream(ipa).pipe(res);
    }
    if (p === '/phone/app/manifest.plist') {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array><dict><key>kind</key><string>software-package</string><key>url</key><string>${esc(base)}/phone/app/Jarvis.ipa?v=${esc(info.build || '')}</string></dict></array>
<key>metadata</key><dict><key>bundle-identifier</key><string>${esc(info.bundleId)}</string><key>bundle-version</key><string>${esc(info.version || '1.0')}</string><key>kind</key><string>software</string><key>title</key><string>Jarvis</string></dict>
</dict></array></dict></plist>`;
      res.writeHead(200, { 'content-type': 'application/xml', 'cache-control': 'no-store' });
      return res.end(xml);
    }
    const link = `itms-services://?action=download-manifest&url=${encodeURIComponent(base + '/phone/app/manifest.plist?v=' + (info.build || ''))}`;
    const html = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>安裝 Jarvis</title>
<style>body{font:17px -apple-system,sans-serif;margin:0;padding:32px 24px;background:#f4f4f6;color:#111}h1{font-size:26px}a.b{display:block;text-align:center;background:#111;color:#fff;padding:16px;border-radius:14px;text-decoration:none;font-weight:600;margin:24px 0}p{line-height:1.5;color:#333}</style></head>
<body><h1>Jarvis iPhone App</h1><p>版本 ${esc(info.version || '')}（${esc(info.build || '')}）</p><a class="b" href="${esc(link)}">⬇︎ 安裝到這支 iPhone</a>
<p>按下去之後回到主畫面，等圖示裝好。只有註冊過的 iPhone 才裝得起來。</p><p>第一次打開 App，用它掃電腦上 Jarvis 顯示的配對 QR code。</p></body></html>`;
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  }

  // ── 即時連線：/phone/live（新訊息、輸入中）和 /phone/call（通話） ─────────────
  upgrade(req, socket, head) {
    const url = req.url || '', p = url.split('?')[0];
    const a = p === '/phone/live' || p === '/phone/call' ? this.check(req.headers['jarvis-auth'], 'GET', url, sha256('')) : { why: 'not found' };
    if (!a.device) { this.log('手機 App：擋下一個連線（' + a.why + '）'); socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
    this.wss.handleUpgrade(req, socket, head, (ws) => (p === '/phone/live' ? this.onLive(ws, a.device) : this.onCall(ws, a.device)));
  }

  onLive(ws, device) {
    const c = { ws, device, alive: true };
    this.live.add(c);
    ws.on('pong', () => { c.alive = true; });
    const ping = setInterval(() => { if (!c.alive) { ws.terminate(); return; } c.alive = false; try { ws.ping(); } catch {} }, 25000);
    ws.on('close', () => { clearInterval(ping); this.live.delete(c); });
    ws.on('error', () => {});
    ws.on('message', () => {});
    try { ws.send(JSON.stringify({ type: 'hello', computer: this.o.name, computerId: this.id, last: this.seq })); } catch {}
    if (this.netState) try { ws.send(JSON.stringify(this.netState)); } catch {}   // 正在等網路重連：剛連上的手機也要知道
  }

  // Jarvis 連不上伺服器、正在等網路重連時，手機 App 顯示「等網路重連中」而不是失敗。on = false 收掉。
  setNetStatus(on, text = '', since = 0) {
    this.netState = on ? { type: 'status', state: 'reconnecting', text, since } : null;
    this.broadcast(on ? this.netState : { type: 'status', state: 'ok', text: '', since: 0 });
  }

  // 通話：手機送 16 kHz 16-bit 單聲道 PCM（二進位），電腦找出一句一句的話、辨識、交給大腦；
  // 大腦的回答一句一句合成 mp3 傳回去（先送 {type:'say', text}，再送那句的聲音）。
  // 手機送 {type:'playing', on} 告訴電腦它正在播；這時又聽到你說話，就叫手機停播（插話）。
  onCall(ws, device) {
    this.calls.get(device)?.ws.close(4002, 'replaced');
    const userId = 'phone:' + device;
    const call = { ws, device, chain: Promise.resolve(), playing: false, gen: 0 };
    const sendJson = (o) => { try { ws.send(JSON.stringify(o)); } catch {} };
    call.ep = new Endpointer({
      onStart: () => { if (call.playing) { call.gen++; sendJson({ type: 'stop' }); } sendJson({ type: 'state', state: 'hearing' }); },
      onUtterance: (pcm) => {
        call.chain = call.chain.then(async () => {
          sendJson({ type: 'state', state: 'thinking' });
          let text = '';
          try { text = String((await this.o.transcribe(pcm)).text || '').trim(); } catch (e) { this.log('手機通話：辨識失敗：' + e.message); }
          if (!/[\p{L}\p{N}]/u.test(text)) { sendJson({ type: 'state', state: 'listening' }); return; }
          sendJson({ type: 'heard', text });
          const posted = this.post({ from: 'me', device, text, call: true });
          if (this.stopped || this.calls.get(device) !== call) return;
          this.emit('message', { userId, via: 'phone', text, call: true, at: posted.at, readyAt: this.now(), replied: false });
        }).catch(() => {});
      },
    });
    this.calls.set(device, call);
    this.log('手機 App：通話開始');
    this.emit('call', { device, on: true });
    ws.on('message', (data, binary) => {
      if (binary) {
        const b = Buffer.isBuffer(data) ? data : Buffer.concat(data);
        if (b.length >= 2) call.ep.push(new Int16Array(b.buffer.slice(b.byteOffset, b.byteOffset + (b.length & ~1))));
        return;
      }
      let m;
      try { m = JSON.parse(String(data)); } catch { return; }
      if (m.type === 'playing') { call.playing = !!m.on; if (!m.on) sendJson({ type: 'state', state: 'listening' }); }
      if (m.type === 'hangup') ws.close(1000, 'bye');
    });
    ws.on('close', () => { if (this.calls.get(device) === call) { this.calls.delete(device); this.log('手機 App：通話結束'); this.emit('call', { device, on: false }); } });
    ws.on('error', () => {});
    sendJson({ type: 'state', state: 'listening', computer: this.o.name });
  }
  inCall(userId) { return this.calls.has(String(userId || '').replace(/^phone:/, '')); }

  // 通話中唸一句給手機聽。照順序：前一句合成好、送出去了才送下一句。
  callSay(userId, text) {
    const call = this.calls.get(String(userId || '').replace(/^phone:/, '')) || (userId === 'phone:*' ? [...this.calls.values()][0] : null);
    if (!call || !String(text || '').trim()) return Promise.resolve();
    const gen = call.gen;
    const audio = this.o.speak ? this.o.speak(text) : Promise.resolve(null);
    call.chain = call.chain.then(async () => {
      const buf = await audio;
      if (gen !== call.gen || call.ws.readyState !== 1) return;
      call.ws.send(JSON.stringify({ type: 'say', text, audio: !!buf }));
      if (buf) { call.playing = true; call.ws.send(buf); }
    }).catch((e) => this.log('手機通話：送語音失敗：' + e.message));
    return call.chain;
  }
  // 大腦這一輪被打斷了：手機那邊還沒播的都不要播。
  callHush(userId) {
    const call = this.calls.get(String(userId || '').replace(/^phone:/, ''));
    if (!call) return;
    call.gen++;
    try { call.ws.send(JSON.stringify({ type: 'stop' })); } catch {}
  }

  // 每支有推播權杖的手機都推一則。不看「即時連線還在不在」：App 切到背景後，連線在伺服器這邊
  // 還會掛著幾十秒（iOS 已經把 App 凍結了），那段時間回的話以前就不會跳通知。App 開在前景時
  // 自己會把通知藏起來（willPresent 回傳空的），所以照推不會重複吵。
  // o.apns 可以是 Apns，也可以是每次呼叫才去拿的函式（金鑰檔晚一點才放進資料夾也不用重開）。
  pushAway(msg) {
    const apns = typeof this.o.apns === 'function' ? this.o.apns() : this.o.apns;
    if (!apns) {
      if ([...this.devices.values()].some((d) => d.apnsToken) && !this.warnedNoApns) { this.warnedNoApns = true; this.log('手機 App：手機要了推播，但這台電腦沒有推播金鑰，App 關著時不會跳通知（見 README「推播」）'); }
      return;
    }
    const body = this.o.pushPreview ? (msg.text || (msg.files?.length ? `傳來檔案：${msg.files.map((f) => f.name).join('、')}` : '有新訊息')).slice(0, 180) : '有新訊息';
    for (const d of this.devices.values()) {
      if (!d.apnsToken) continue;
      apns.send(d.apnsToken, { title: 'Jarvis（' + this.o.name + '）', body, seq: msg.seq, computerId: this.id }).then((r) => {
        if (r.status === 410 || (r.status === 400 && /BadDeviceToken/.test(r.reason || ''))) { d.apnsToken = undefined; this.saveDevices(); }
        else if (r.status !== 200) this.log(`手機 App：推播失敗 ${r.status} ${r.reason || ''}`);
        else if (!this.pushedOk) { this.pushedOk = true; this.log(`手機 App：推播送出（${d.name}）`); }
      }).catch((e) => this.log('手機 App：推播失敗：' + e.message));
    }
  }
}

// ── 給大腦的工具 ─────────────────────────────────────────────
export function phoneTools({ tool, z, phone, showPairing }) {
  const text = (t) => ({ content: [{ type: 'text', text: t }] });
  const bad = (t) => ({ content: [{ type: 'text', text: t }], isError: true });
  const opts = { alwaysLoad: true };
  return [
    tool('send_file_to_phone',
      '把這台電腦上的一個檔案（任何類型：PDF、圖片、影片、壓縮檔、程式…）傳到使用者的 iPhone Jarvis App。使用者要你「傳給我」「寄到我手機」、或用手機 App 交代的事做出了檔案時用。給完整路徑。最大 200 MB。',
      { path: z.string().describe('檔案的完整路徑'), note: z.string().optional().describe('附帶的一句說明') },
      async (a) => {
        if (!phone.devices.size) return bad('還沒有配對任何 iPhone。請使用者先在電腦上配對（說「配對手機」）。');
        try { phone.sendFile(a.path, a.note); return text(`已經傳到手機了：${path.basename(a.path)}`); } catch (e) { return bad(e.message); }
      }, opts),
    tool('pair_phone', '使用者要把 iPhone 的 Jarvis App 跟這台電腦配對時呼叫：會在電腦螢幕上打開配對視窗（QR code，10 分鐘內有效）。',
      {}, async () => { showPairing(); return text('配對視窗打開了。請使用者用 iPhone 的 Jarvis App 掃螢幕上的 QR code。'); }, opts),
    tool('list_phones', '列出已經配對的 iPhone（名稱、配對時間、上次連線、在不在線上）。',
      {}, async () => {
        const l = phone.list();
        const t = (ms) => (ms ? new Date(ms).toLocaleString('zh-TW', { hour12: false }) : '—');
        return text(l.length ? l.map((d) => `- ${d.name}：配對於 ${t(d.pairedAt)}，上次連線 ${t(d.lastSeen)}，${d.online ? '現在在線上' : '目前離線'}${d.push ? '，有開推播' : ''}`).join('\n') : '還沒有配對任何 iPhone。');
      }, opts),
    tool('unpair_phone', '取消某一支 iPhone 的配對（例如手機掉了、換手機）。取消後那支手機就連不進來了。',
      { name: z.string().describe('手機名稱（list_phones 列出的）') },
      async (a) => { const d = phone.find(a.name); return d && phone.unpair(d.id, '（使用者叫 Jarvis 取消的）') ? text(`已經取消「${d.name}」的配對。`) : bad('找不到這支手機：' + a.name); }, opts),
  ];
}
