// 斷線自動重連：網路斷了、伺服器暫時出錯（5xx、過載、連線逾時）時不要直接算失敗，
// 指數退避（5 秒、10 秒、20 秒…最多 5 分鐘一次）一直重試，預設撐 35 分鐘（cfg.reconnectMinutes）。
// 恢復之後在同一個工作階段裡接著做：模型看得到自己已經做過哪些步驟，所以不會重頭來、不會重複已完成的動作。
// 這個檔不引用 Electron，單元測試（test/reconnecttest.mjs）可以直接跑。

export const BASE_MS = 5000;
export const MAX_DELAY_MS = 5 * 60000;
export const DEFAULT_MINUTES = 35;

// 第 n 次重試（從 1 開始）要等多久：5、10、20、40、80、160 秒，之後每次 5 分鐘。加一點隨機，免得幾個工作者同時打。
export function backoff(n, rand = Math.random, first = BASE_MS) {
  const base = Math.min(MAX_DELAY_MS, first * 2 ** Math.max(0, n - 1));
  return Math.round(base * (0.9 + 0.2 * rand()));
}

// 最多撐多久（毫秒）。設定小於 30 分鐘一律拉到 30 分鐘（使用者要求至少 30 分鐘），最多 12 小時。
export function limitMs(cfg) {
  const m = Number(cfg?.reconnectMinutes);
  return Math.min(720, Math.max(30, Number.isFinite(m) && m > 0 ? m : DEFAULT_MINUTES)) * 60000;
}

// Claude Code 自己每個 API 請求重試幾次（小幫手 subagent 也吃這個設定）。預設 10 次大約撐 5 分鐘，
// 拉到 60 次（每次最多等 32 秒左右）大約半小時：小幫手做到一半斷線，也是在它自己的進度上等網路回來。
export function cliRetries(cfg) {
  const n = Number(cfg?.apiRetries);
  return String(Number.isFinite(n) && n >= 0 ? Math.min(200, Math.round(n)) : 60);
}

// Agent SDK 的錯誤代號裡，哪些是「等一下就會好」的。
const TRANSIENT_CODES = new Set(['server_error', 'overloaded']);
// 結果文字裡看得出是網路或伺服器暫時的問題。
const TRANSIENT_TEXT = /connection|connect|network|socket|timed?\s?out|timeout|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|fetch failed|overloaded|internal server error|bad gateway|service unavailable|gateway timeout|\b5\d\d\b|529|stream (?:ended|closed)|premature close|斷線|連不上|逾時/i;
// 這些不是網路問題，重試也沒用：用量上限、登入、請求本身有錯。
const PERMANENT_TEXT = /usage limit|limit reached|rate limit.*(?:reset|resets)|out of extra usage|credit balance|authentication|unauthori[sz]ed|forbidden|invalid api key|oauth|login|logged out|invalid_request|prompt is too long|model_not_found|not_found_error/i;

// code：Agent SDK assistant 訊息的 error 欄位（可省略）；text：結果或錯誤的文字。
export function isTransient(code, text = '') {
  const t = String(text || '');
  if (PERMANENT_TEXT.test(t)) return false;
  if (code === 'rate_limit') return !/usage|limit reached|reset/i.test(t);   // 短暫的 429 才重試，用量上限不重試
  if (code && TRANSIENT_CODES.has(code)) return true;
  if (code && code !== 'unknown') return false;
  return TRANSIENT_TEXT.test(t);   // 'unknown' 或沒有代號：看文字像不像網路問題
}

// 網路回來之後送給大腦的那一句：叫它接著做，不要重做。
export const RESUME_NOTE = '[系統通知：剛才連不上伺服器（網路斷線或伺服器暫時出錯），你上一則回覆沒有完成。現在重新連上了。從中斷的地方接著做：已經做完的步驟（改過的檔案、執行過的指令、送出的訊息、派出去的工作）不要重做；不確定做到哪裡就先檢查目前狀態再繼續。不用跟使用者解釋斷線的事，直接把原本的事做完。]';

export const WAITING_TEXT = '等網路重連中';

// 給大腦用的小狀態機：記住第一次斷線的時間、第幾次重試、下一次什麼時候。
export class Retry {
  constructor(cfg, now = () => Date.now()) {
    this.cfg = cfg;
    this.now = now;
    this.reset();
  }
  reset() { this.since = 0; this.n = 0; this.next = 0; }
  get active() { return this.since > 0; }
  // 開始或繼續等。回傳 { delay, attempt, since, left } 或 null（等太久了，放棄）。
  schedule(since = 0) {
    const now = this.now();
    if (!this.since) this.since = since || now;
    const used = now - this.since;
    const limit = limitMs(this.cfg);
    if (used >= limit) return null;
    this.n++;
    const first = Number(this.cfg?.reconnectBaseMs) > 0 ? Number(this.cfg.reconnectBaseMs) : BASE_MS;   // 測試用：把等待縮短
    const delay = Math.min(backoff(this.n, Math.random, first), Math.max(Math.min(1000, first), limit - used));
    this.next = now + delay;
    return { delay, attempt: this.n, since: this.since, left: limit - used };
  }
}
