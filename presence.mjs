// 判斷你是不是正在用電腦。沒有鏡頭，只看滑鼠鍵盤：每五秒問一次系統「多久沒動了」，
// 記下哪幾個五秒裡有動過。剛剛有動、而且最近幾分鐘不是只碰一下，才算你在電腦前。
export class Presence {
  // idleSeconds()：滑鼠鍵盤多少秒沒動；locked()：是不是鎖定了
  constructor({ idleSeconds, locked = () => false, every = 5000, now = Date.now }) {
    this.idleSeconds = idleSeconds;
    this.locked = locked;
    this.every = every;
    this.now = now;
    this.hits = [];          // 有動過的取樣時間
    this.timer = null;
    this.onSample = null;
  }

  sample() {
    const t = this.now();
    if (this.idleSeconds() * 1000 < this.every) this.hits.push(t);
    const cut = t - 15 * 60000;
    while (this.hits.length && this.hits[0] < cut) this.hits.shift();
  }

  start() {
    this.sample();
    this.timer = setInterval(() => { this.sample(); try { this.onSample?.(); } catch {} }, this.every);
  }
  stop() { clearInterval(this.timer); this.timer = null; }

  recent(ms) { const cut = this.now() - ms; return this.hits.filter((h) => h >= cut).length; }

  // within 秒內動過，而且最近 window 毫秒裡至少有 hits 個五秒有動過。
  using({ within = 15, window = 120000, hits = 3 } = {}) {
    if (this.locked()) return false;
    return this.idleSeconds() < within && this.recent(window) >= hits;
  }

  // 定時觀察前：一分鐘內動過，最近五分鐘有在用
  canLook() { return this.using({ within: 60, window: 5 * 60000, hits: 3 }); }
  // 主動開口前：十五秒內動過，最近兩分鐘有在用（剛回來的話，要動個十幾秒才開口）
  canSpeak() { return this.using({ within: 15, window: 2 * 60000, hits: 3 }); }
}
