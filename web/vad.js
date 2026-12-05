// 判斷「你講完了沒」和「他說話時你是不是開口了」的小狀態機。
// 畫面端（app.js）用 <script> 載入；測試（test/endpointtest.mjs）用 node 的 vm 載入，所以這裡不能用 import/export。
(function (root) {
  // 講完了沒：靜音滿 endSilenceMs（預設 2 秒）先把目前錄到的送去辨識（'check'），
  // 主程式看文字像沒講完（語助詞、「然後」「因為」結尾）就回 unfinished，這裡再多等 extendMs；
  // 最多延長 maxExtends 次，整段也不超過 maxMs，所以不會永遠聽下去。
  class Endpointer {
    constructor(o = {}) {
      this.endSilenceMs = o.endSilenceMs > 0 ? o.endSilenceMs : 2000;
      this.extendMs = o.extendMs > 0 ? o.extendMs : 1800;
      this.maxExtends = o.maxExtends >= 0 ? o.maxExtends : 3;
      this.maxMs = o.maxMs > 0 ? o.maxMs : 180000;
      this.verdictTimeoutMs = o.verdictTimeoutMs > 0 ? o.verdictTimeoutMs : 6000;
    }
    start(speechMs = 0, silenceMs = 0, totalMs = 0) {
      this.speechMs = speechMs; this.silenceMs = silenceMs; this.totalMs = totalMs;
      this.need = this.endSilenceMs;
      this.checking = false; this.waitMs = 0; this.spoke = false;
      this.extended = false; this.extends = 0; this.done = false;
    }
    // 每一小段聲音呼叫一次。回傳 'check'（送去辨識看講完沒）、'finish'（整段送出）、
    // 'finish-trim'（送出到上次 check 為止，後面只是靜音）或 null。
    feed(ms, loud) {
      const ev = this.step(ms, loud);
      if (ev && ev !== 'check') this.done = true;
      return ev;
    }
    step(ms, loud) {
      if (this.done) return null;
      this.totalMs += ms;
      if (loud) {
        this.speechMs += ms; this.silenceMs = 0;
        if (this.checking) this.spoke = true;
        if (this.extended) { this.extended = false; this.need = this.endSilenceMs; }   // 你又開口了：重新等 2 秒
      } else this.silenceMs += ms;
      if (this.totalMs >= this.maxMs) return 'finish';
      if (this.checking) {
        this.waitMs += ms;
        if (this.waitMs < this.verdictTimeoutMs) return null;
        this.checking = false;                                   // 辨識太久沒回音：當作講完了
        if (!this.spoke) return 'finish-trim';
        this.need = this.endSilenceMs;
        return null;
      }
      if (this.silenceMs < this.need) return null;
      if (this.extended) return 'finish-trim';                   // 延長的時間等完了，你都沒再開口
      this.checking = true; this.waitMs = 0; this.spoke = false;
      return 'check';
    }
    // 主程式回覆剛才那段聽起來講完了沒。回傳 'finish-trim'、'wait'（多等一下）或 null（你又開口了，繼續聽）。
    verdict(unfinished) {
      if (!this.checking) return null;
      this.checking = false;
      if (this.spoke) { this.need = this.endSilenceMs; return null; }
      if (unfinished && this.extends < this.maxExtends) {
        this.extends++; this.extended = true;
        this.need = this.silenceMs + this.extendMs;
        return 'wait';
      }
      this.done = true;
      return 'finish-trim';
    }
  }

  // 他在說話時，你開口了沒：門檻跟著他自己的音量走（喇叭漏回麥克風的聲音會跟著他的音量變大），
  // 再加上瀏覽器的回音消除，所以他自己的聲音不會把自己打斷。連續講到 startMs 就算你開口了。
  class BargeGate {
    constructor(o = {}) {
      this.minRms = o.minRms > 0 ? o.minRms : 0.03;
      this.echoMargin = o.echoMargin > 0 ? o.echoMargin : 2.5;
      this.startMs = o.startMs > 0 ? o.startMs : 400;
      this.warmMs = o.warmMs > 0 ? o.warmMs : 1500;
      this.reset();
      this.echoRatio = 0.3;          // 麥克風音量 ÷ 喇叭音量（學出來的，整個執行期間沿用）
      this.warm = 0;                 // 已經聽他自己講了多久（開頭先學回音有多大，這段時間不觸發）
    }
    reset() { this.speech = 0; this.silence = 0; this.fired = false; }
    // 麥克風音量 mic、這時他喇叭的音量 out、環境底噪 floor。回傳 { loud, start }：start = 這一刻判定你開口了（只回一次）。
    feed(ms, mic, out, floor = 0) {
      const learning = this.warm < this.warmMs;
      const echo = this.echoRatio * out * this.echoMargin;
      const loud = !learning && mic > Math.max(this.minRms, floor * 6, echo);
      if (!loud && out > 0.005) {     // 只有他的聲音時：學喇叭漏進來多少（剛開始學得快一點）
        const r = Math.min(1.5, Math.max(0.02, mic / out));
        const a = learning ? 0.2 : 0.05;
        this.echoRatio = learning ? Math.max(this.echoRatio * (1 - a) + r * a, r * 0.8) : this.echoRatio * (1 - a) + r * a;
        this.warm += ms;
      }
      if (loud) { this.speech += ms; this.silence = 0; } else { this.silence += ms; if (this.silence >= 300 && !this.fired) this.speech = 0; }
      const start = !this.fired && this.speech >= this.startMs;
      if (start) this.fired = true;
      return { loud, start };
    }
  }

  root.JarvisVad = { Endpointer, BargeGate };
})(typeof globalThis !== 'undefined' ? globalThis : this);
