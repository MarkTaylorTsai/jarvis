// LINE 官方帳號：用手機 LINE 打字給 Jarvis，他做完用 LINE 回你。
// 這台電腦開一個只聽本機的小伺服器接 LINE 的 webhook，公開網址由 Cloudflare 通道轉進來（cloudflared，見 README）。
// Jarvis 能完全操作這台電腦，所以只接受「配對過的 LINE 帳號」，其他人傳什麼都不理、也不回。
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

const API = 'https://api.line.me/v2/bot';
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

export class Line extends EventEmitter {
  // opts：{ channelSecret, channelAccessToken, port, path, owners, cloudflaredConfig, dataFile, log, fetch, now }
  constructor(opts) {
    super();
    this.o = { port: 28790, path: '/line/webhook', ...opts };
    this.log = opts.log || (() => {});
    this.fetch = opts.fetch || globalThis.fetch;
    this.now = opts.now || Date.now;
    this.owners = new Set(opts.owners || []);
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
    if (this.o.cloudflaredConfig) this.runTunnel();
  }

  stop() {
    this.stopped = true;
    try { this.server?.close(); } catch {}
    try { this.tunnel?.kill(); } catch {}
  }

  // 公開網址：跑 cloudflared，斷了就隔一段時間再接（最多一分鐘）。
  runTunnel(fails = 0) {
    if (this.stopped) return;
    const exe = this.o.cloudflared || 'cloudflared';
    const p = spawn(exe, ['--config', this.o.cloudflaredConfig, '--no-autoupdate', 'tunnel', 'run'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    this.tunnel = p;
    const started = this.now();
    let said = false;
    p.stderr.on('data', (d) => {
      const s = String(d);
      if (!said && /Registered tunnel connection/.test(s)) { said = true; this.log('LINE：Cloudflare 通道接上了'); this.emit('tunnel', true); }
      if (/\bERR\b/.test(s)) this.log('LINE 通道：' + s.trim().split('\n').pop().slice(0, 160));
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
        this.reply(ev.replyToken, '配對好了。之後直接在這裡打字給我就行，我做完會回你。').catch(() => {});
      } else this.log('LINE：不認得的帳號傳來訊息，不理它');
      return;
    }
    if (!text) { this.reply(ev.replyToken, '我目前只看得懂文字訊息。').catch(() => {}); return; }
    this.emit('message', { userId, text, replyToken: ev.replyToken, at: this.now(), replied: false });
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

  // messages：字串或訊息物件；字串會照長度切開。quick：快速回覆按鈕的文字。
  build(text, quick) {
    const msgs = chunks(text).map((t) => ({ type: 'text', text: t }));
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
