// 讓 Jarvis 動手：看螢幕、點滑鼠、拖曳、捲動、打字、按快捷鍵。
// 座標一律用「最近一次截圖」上的像素，這裡換算成螢幕上的實際位置。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { clipboard, screen } from 'electron';
import { captureScreens } from './screen.mjs';

const VK = {
  ctrl: 17, control: 17, alt: 18, shift: 16, win: 91, enter: 13, return: 13, tab: 9, esc: 27, escape: 27, space: 32,
  backspace: 8, delete: 46, del: 46, insert: 45, home: 36, end: 35, pageup: 33, pagedown: 34,
  left: 37, up: 38, right: 39, down: 40, printscreen: 44,
  '-': 189, '=': 187, ',': 188, '.': 190, '/': 191, ';': 186, "'": 222, '[': 219, ']': 221, '\\': 220, '`': 192,
};
for (let i = 1; i <= 12; i++) VK['f' + i] = 111 + i;

export class UserMoved extends Error {}

export class Control {
  constructor(dir) {
    this.dir = dir;
    this.proc = null;
    this.queue = Promise.resolve();
    this.waiting = null;
    this.buf = '';
    this.last = null;      // 最近一次截圖：是哪個螢幕、圖多大
    this.placed = null;    // 我們最後把滑鼠放在哪、什麼時候
  }

  helper() {
    if (this.proc) return this.ready;
    const p = spawn('powershell', ['-NoProfile', '-NoLogo', '-ExecutionPolicy', 'Bypass', '-File', path.join(this.dir, 'input-helper.ps1')],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.proc = p;
    this.ready = new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
      setTimeout(() => reject(new Error('滑鼠鍵盤小幫手啟動逾時')), 20000);
    });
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
    p.once('exit', () => {
      if (this.proc === p) this.proc = null;
      if (this.waiting) { this.waiting.reject(new Error('滑鼠鍵盤小幫手結束了')); this.waiting = null; }
    });
    return this.ready;
  }

  cmd(line) {
    const run = async () => {
      await this.helper();
      return new Promise((resolve, reject) => {
        this.waiting = { resolve, reject };
        this.proc.stdin.write(line + '\n');
      });
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  stop() {
    if (this.proc) { const p = this.proc; this.proc = null; p.kill(); }
  }

  async look(which = 'cursor') {
    const r = await captureScreens(which);
    this.last = r.shots.length === 1 ? r.shots[0] : null;   // 一次看多個螢幕時，座標不知道是指哪一個
    return r;
  }

  // 截圖上的 (x, y) → 螢幕實體像素
  toScreen(x, y) {
    const s = this.last;
    if (!s) throw new Error('還沒看過螢幕（或上次一次看了多個螢幕）。先用 look_at_screen 看單一個螢幕，再用那張圖上的座標。');
    if (x < 0 || y < 0 || x > s.width || y > s.height) throw new Error(`座標 (${x}, ${y}) 超出截圖範圍 ${s.width}×${s.height}。`);
    const d = screen.getAllDisplays().find((v) => v.id === s.displayId) || screen.getPrimaryDisplay();
    const dip = { x: d.bounds.x + (x / s.width) * d.bounds.width, y: d.bounds.y + (y / s.height) * d.bounds.height };
    const px = screen.dipToScreenPoint(dip);
    return { x: Math.round(px.x), y: Math.round(px.y) };
  }

  // 使用者自己動了滑鼠，就停手。
  async guard() {
    if (!this.placed || Date.now() - this.placed.at > 30000) return;
    const [, x, y] = (await this.cmd('pos')).split(' ').map(Number);
    if (Math.hypot(x - this.placed.x, y - this.placed.y) > 12) {
      this.placed = null;
      throw new UserMoved('使用者自己動了滑鼠，所以這一步沒有執行。先停手，口頭問使用者要不要繼續。');
    }
  }

  mark(p) { this.placed = { x: p.x, y: p.y, at: Date.now() }; }

  async click(x, y, button = 'left', count = 1) {
    await this.guard();
    const p = this.toScreen(x, y);
    await this.cmd(`click ${p.x} ${p.y} ${button} ${count}`);
    this.mark(p);
  }

  async drag(x1, y1, x2, y2) {
    await this.guard();
    const a = this.toScreen(x1, y1), b = this.toScreen(x2, y2);
    await this.cmd(`drag ${a.x} ${a.y} ${b.x} ${b.y}`);
    this.mark(b);
  }

  async scroll(x, y, direction, amount = 3) {
    await this.guard();
    const p = this.toScreen(x, y);
    await this.cmd(`scroll ${p.x} ${p.y} ${direction === 'up' ? amount : -amount}`);
    this.mark(p);
  }

  async keys(combo) {
    await this.guard();
    const vks = combo.toLowerCase().split('+').map((k) => k.trim()).filter(Boolean).map((k) => {
      if (VK[k]) return VK[k];
      if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
      throw new Error('不認得的按鍵：' + k);
    });
    await this.cmd('key ' + vks.join('+'));
  }

  // 打字：用貼上的方式，中文和符號都不會出錯；貼完把剪貼簿還原。
  async type(text) {
    await this.guard();
    const before = clipboard.readText();
    clipboard.writeText(text);
    await this.cmd('key 17+86');
    await new Promise((r) => setTimeout(r, 250));
    clipboard.writeText(before);
  }
}
