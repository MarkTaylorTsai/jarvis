// Claude 登入狀態：登入失效時馬上用中文告訴使用者，重新登入後自己恢復；快到期前先提醒。
// 只讀登入狀態（claude auth status），不碰帳號密碼，登入一律由使用者自己做。
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

export const LOGIN_WHY = '這台電腦的 Claude 登入過期了，要重新登入（在終端機執行 claude auth login）';
export const LOGIN_SAY = '我的 Claude 登入過期了，所以現在沒辦法回答你。請在這台電腦上重新登入，登入好我會自己恢復。';

// code：SDK 給的錯誤代號；text：錯誤訊息。網路斷線、用量上限、伺服器忙都不算。
// 只拿來看「錯誤」的文字，不要拿一般回覆來比（使用者可能正好在聊登入的事）。
export function isLoginError(code, text = '') {
  if (code) return code === 'authentication_failed';
  return /^(failed to authenticate|not logged in)|please run \/login|returned an error result: (failed to authenticate|not logged in)/i.test(String(text).trim());
}

// SDK 自帶的 claude 執行檔；找不到就用 PATH 上的。
export function claudeExe(root) {
  const exe = path.join(root, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === 'win32' ? 'claude.exe' : 'claude');
  return fs.existsSync(exe) ? exe : 'claude';
}

// → { loggedIn, expiresAt }；查不到（執行檔打不開、逾時、看不懂）回 null，不當成登出。
export function readStatus(exe, env) {
  return new Promise((resolve) => {
    execFile(exe, ['auth', 'status'], { env, windowsHide: true, timeout: 20000 }, (_err, out) => {   // 未登入時結束代碼是 1，但內容照樣是 JSON
      try {
        const d = JSON.parse(out);
        if (typeof d.loggedIn !== 'boolean') return resolve(null);
        const t = d.loginExpiresAt ? Date.parse(d.loginExpiresAt) : NaN;
        resolve({ loggedIn: d.loggedIn, expiresAt: Number.isFinite(t) ? t : 0 });
      } catch { resolve(null); }
    });
  });
}

// 事件：'lost'（失效，只發一次）、'back'（恢復）、'soon'（快到期，帶到期時間，一天最多一次）
export class LoginWatch extends EventEmitter {
  constructor({ status, log = () => {}, every = 15000, checkEvery = 6 * 3600000, warnDays = 3, now = Date.now }) {
    super();
    Object.assign(this, { status, log, every, checkEvery, warnDays, now });
    this.lost = false;
    this.sawOut = false;      // 失效後真的看到「未登入」過，之後變成已登入才算恢復
    this.seen = null;         // 失效當下的到期時間：之後變了也代表重新登入過
    this.warnedAt = 0;
    this.poll = this.daily = null;
  }

  start() {
    this.check();
    this.daily = setInterval(() => this.check(), this.checkEvery);
  }
  stop() { clearInterval(this.poll); clearInterval(this.daily); this.poll = this.daily = null; }

  // 沒登入，或狀態還寫著已登入但期限已經過了
  out(s) { return !s.loggedIn || (s.expiresAt > 0 && s.expiresAt <= this.now()); }

  // 啟動時和每隔幾小時看一次：已經登出就說，快到期先提醒。
  async check() {
    const s = await this.status();
    if (!s) return;
    if (this.out(s)) { this.fail('檢查登入狀態'); return; }
    const left = s.expiresAt - this.now();
    if (s.expiresAt && left > 0 && left < this.warnDays * 86400000 && this.now() - this.warnedAt > 86400000) {
      this.warnedAt = this.now();
      this.emit('soon', s.expiresAt);
    }
  }

  fail(where) {
    if (this.lost) return;
    this.lost = true;
    this.sawOut = false;
    this.seen = null;
    this.log(`Claude 登入失效（${where}），等使用者重新登入`);
    this.emit('lost', where);
    this.poll = setInterval(() => this.look(), this.every);
    this.look();
  }

  async look() {
    const s = await this.status();
    if (!this.lost || !s) return;
    if (this.out(s)) { this.sawOut = true; return; }
    // 狀態一直說有登入、但實際用不了（例如權杖被撤銷）：不能只看狀態，要等到期時間變了（重新登入過）或大腦真的成功一次。
    if (this.seen === null) this.seen = s.expiresAt;
    if (this.sawOut || s.expiresAt !== this.seen) this.ok('看到重新登入了');
  }

  // 大腦成功回答了一次，或看到重新登入
  ok(why = '大腦回答成功') {
    if (!this.lost) return;
    this.lost = false;
    clearInterval(this.poll);
    this.poll = null;
    this.log(`Claude 登入恢復了（${why}）`);
    this.emit('back', why);
  }
}
