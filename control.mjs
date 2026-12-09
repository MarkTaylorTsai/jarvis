// 讓 Jarvis 動手：看螢幕、點滑鼠、拖曳、捲動、打字、按快捷鍵。
// 座標一律用「最近一次截圖」上的像素，這裡換算成螢幕上的實際位置。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { screen } from 'electron';
import { captureScreens } from './screen.mjs';

const VK = {
  ctrl: 17, control: 17, alt: 18, shift: 16, win: 91, enter: 13, return: 13, tab: 9, esc: 27, escape: 27, space: 32,
  backspace: 8, delete: 46, del: 46, insert: 45, home: 36, end: 35, pageup: 33, pagedown: 34,
  left: 37, up: 38, right: 39, down: 40, printscreen: 44,
  '-': 189, '=': 187, ',': 188, '.': 190, '/': 191, ';': 186, "'": 222, '[': 219, ']': 221, '\\': 220, '`': 192,
};
for (let i = 1; i <= 12; i++) VK['f' + i] = 111 + i;

const START_TIMEOUT = 30000;   // 第一次要編譯一小段程式，冷機或有防毒時會比較慢
const CMD_TIMEOUT = 15000;

export class UserMoved extends Error {}

export class Control {
  constructor(dir) {
    this.dir = dir;
    this.proc = null;
    this.ready = null;
    this.queue = Promise.resolve();
    this.waiting = null;   // 正在等小幫手回一行的那個請求
    this.buf = '';
    this.last = null;      // 最近一次截圖：是哪個螢幕、圖多大
    this.placed = null;    // 我們最後把滑鼠放在哪、什麼時候
    this.shield = null;    // 外面提供：(on) => 讓 Jarvis 自己的視窗暫時可以被點穿
    this.ownAt = 0;        // 我們自己最後一次送出滑鼠鍵盤動作的時間（夜班用來分辨是不是使用者在動）
    this.inflight = 0;     // 正在送的動作數
    this.hold = '';        // 不是空字串 = 先別動手（例如夜班發現使用者回來了），原因寫在這裡
  }

  // 等小幫手回一行；逾時就把它關掉，下次會重新啟動一個，不會永遠卡住。
  expect(ms, what) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiting === slot) this.waiting = null;
        this.kill();
        reject(new Error(what + '沒有回應，已經重新啟動滑鼠鍵盤小幫手，請再試一次。'));
      }, ms);
      const slot = {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      this.waiting = slot;
    });
  }

  kill() {
    const p = this.proc;
    this.proc = null;
    this.ready = null;
    if (p) { try { p.kill(); } catch {} }
  }

  helper() {
    if (this.proc && this.ready) return this.ready;
    const p = spawn('powershell', ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.dir, 'input-helper.ps1')],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.proc = p;
    this.buf = '';
    const fail = (why) => {
      if (this.proc === p) { this.proc = null; this.ready = null; }
      if (this.waiting) { const w = this.waiting; this.waiting = null; w.reject(new Error(why)); }
    };
    p.once('error', (e) => fail('滑鼠鍵盤小幫手啟動不了：' + e.message));
    p.once('exit', () => fail('滑鼠鍵盤小幫手結束了'));
    p.stdin.on('error', () => {});          // 小幫手已經關掉時寫入會出錯，交給上面的 exit 處理
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        const w = this.waiting;
        if (!w || !line) continue;
        this.waiting = null;
        line.startsWith('ERR') ? w.reject(new Error(line.slice(4))) : w.resolve(line);
      }
    });
    this.ready = this.expect(START_TIMEOUT, '啟動時');
    this.ready.catch(() => {});
    return this.ready;
  }

  cmd(line) {
    const run = async () => {
      await this.helper();
      const reply = this.expect(CMD_TIMEOUT, '這個動作');
      this.inflight++;
      this.ownAt = Date.now();
      this.proc.stdin.write(line + '\n');
      try { return await reply; } finally { this.inflight--; this.ownAt = Date.now(); }
    };
    const job = this.queue.then(run, run);
    this.queue = job.catch(() => {});
    return job;
  }

  stop() { this.kill(); }

  async look(which = 'cursor') {
    const r = await captureScreens(which);
    this.last = r.shots.length === 1 ? r.shots[0] : null;   // 一次看多個螢幕時，座標不知道是指哪一個
    return r;
  }

  // 截圖上的 (x, y) → 螢幕實體像素
  toScreen(x, y) {
    const s = this.last;
    if (!s) throw new Error('還沒看過螢幕（或上次一次看了多個螢幕）。先用 look_at_screen 看單一個螢幕，再用那張圖上的座標。');
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > s.width || y > s.height) throw new Error(`座標 (${x}, ${y}) 超出截圖範圍 ${s.width}×${s.height}。`);
    const d = screen.getAllDisplays().find((v) => v.id === s.displayId);
    if (!d) throw new Error('截圖的那個螢幕已經不在了（可能拔掉了），請重新看一次螢幕。');
    const dip = { x: d.bounds.x + (x / s.width) * d.bounds.width, y: d.bounds.y + (y / s.height) * d.bounds.height };
    const px = screen.dipToScreenPoint(dip);
    return { x: Math.round(px.x), y: Math.round(px.y) };
  }

  // 使用者自己動了滑鼠，就停手。
  async guard() {
    if (this.hold) throw new UserMoved(this.hold);
    if (!this.placed || Date.now() - this.placed.at > 30000) return;
    const [, x, y] = (await this.cmd('pos')).split(' ').map(Number);
    // 門檻 40 像素：碰到桌子或滑鼠輕微飄移（十幾像素）不算，使用者真的伸手去動才算。
    if (process.env.JARVIS_DEBUG) console.log('guard: 滑鼠在', x, y, '原本放在', this.placed.x, this.placed.y);
    if (Math.hypot(x - this.placed.x, y - this.placed.y) > 40) {
      this.placed = null;
      throw new UserMoved('使用者自己動了滑鼠，所以這一步沒有執行。先停手，口頭問使用者要不要繼續。');
    }
  }

  mark(p) { this.placed = { x: p.x, y: p.y, at: Date.now() }; }

  // 動滑鼠的期間讓 Jarvis 自己的視窗可以被點穿，才不會點到自己。
  async through(fn) {
    try { this.shield?.(true); } catch {}
    try { return await fn(); } finally { try { this.shield?.(false); } catch {} }
  }

  async click(x, y, button = 'left', count = 1) {
    await this.guard();
    const p = this.toScreen(x, y);
    await this.through(() => this.cmd(`click ${p.x} ${p.y} ${['left', 'right', 'middle'].includes(button) ? button : 'left'} ${count === 2 ? 2 : 1}`));
    this.mark(p);
  }

  async drag(x1, y1, x2, y2) {
    await this.guard();
    const a = this.toScreen(x1, y1), b = this.toScreen(x2, y2);
    await this.through(() => this.cmd(`drag ${a.x} ${a.y} ${b.x} ${b.y}`));
    this.mark(b);
  }

  async scroll(x, y, direction, amount = 3) {
    await this.guard();
    const p = this.toScreen(x, y);
    const n = Math.max(1, Math.min(20, Math.round(amount) || 3));
    await this.through(() => this.cmd(`scroll ${p.x} ${p.y} ${direction === 'up' ? n : -n}`));
    this.mark(p);
  }

  async keys(combo) {
    await this.guard();
    const vks = String(combo).toLowerCase().split('+').map((k) => k.trim()).filter(Boolean).map((k) => {
      if (VK[k]) return VK[k];
      if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
      throw new Error('不認得的按鍵：' + k);
    });
    if (!vks.length || vks.length > 5) throw new Error('按鍵組合不對：' + combo);
    await this.cmd('key ' + vks.join('+'));
  }

  // 打字：把文字直接當成鍵盤輸入送出去，不經過剪貼簿，所以不會動到使用者複製的東西。
  async type(text) {
    await this.guard();
    const s = String(text);
    if (!s) return;
    if (s.length > 5000) throw new Error('一次最多打 5000 個字，長內容請寫進檔案。');
    await this.cmd('text ' + Buffer.from(s, 'utf16le').toString('base64'));
  }
}
