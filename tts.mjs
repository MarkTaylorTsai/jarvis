// 文字轉語音：Edge 的台灣中文語音（免費）。失敗時回傳 null，畫面那邊會改用 Windows 內建語音。
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

// 唸出來之前把不適合唸的東西拿掉（markdown 記號、網址、程式碼區塊）。
export function speakable(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, '網址')
    .replace(/[*_`#>|]+/g, ' ')
    .replace(/&/g, ' and ')            // 語音服務吃的是 XML：& 和 < 會讓整句合成失敗
    .replace(/[<>]/g, ' ')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// 測試用的句子每次都不一樣：微軟會快取唸過的句子，固定一句的話語音壞了也可能測得過。
function testLine() {
  const d = new Date();
  return `語音測試，現在是${d.getHours()}點${d.getMinutes()}分${d.getSeconds()}秒，一切正常。`;
}

export class Tts {
  constructor(cfg, log = () => {}) {
    this.cfg = cfg;
    this.log = log;
    this.client = null;
    this.voices = cfg.voices?.length ? [...cfg.voices] : [cfg.voice];
    this.at = 0;   // 目前用清單裡的第幾個語音；連續失敗就往後換
    this.fails = 0;
    this.downUntil = 0;
    this.queue = Promise.resolve();   // 一次只合成一句：多句同時用同一條連線，一句失敗會把其他句一起拖垮
    this.recovery = null;             // 換成備用語音之後，定時在背景試原本的語音，好了就換回來
    this.recoverEvery = 5 * 60000;
  }

  // 用自己的連線試一個語音合不合成得出來，不影響正在用的那條連線。
  async probe(voice) {
    const saved = this.client;
    this.client = null;
    try { await this.once(voice, testLine()); return true; } catch { return false; }
    finally { try { this.client?.close(); } catch {} this.client = saved; }
  }

  watchRecovery() {
    if (this.recovery || this.at === 0) return;
    this.recovery = setInterval(async () => {
      if (this.at === 0) { clearInterval(this.recovery); this.recovery = null; return; }
      const first = this.voices[0];
      // 排進合成的佇列裡試，不會跟正在唸的句子搶連線
      const ok = await (this.queue = this.queue.then(() => this.probe(first)).catch(() => false));
      if (ok && this.at !== 0) {
        try { this.client?.close(); } catch {}
        this.client = null;
        this.at = 0;
        this.fails = 0;
        clearInterval(this.recovery);
        this.recovery = null;
        this.log('語音 ' + first + ' 恢復了，換回來');
      }
    }, this.recoverEvery);
    this.recovery.unref?.();
  }

  get voice() { return this.voices[this.at] || null; }

  // 啟動時用一句完整的話試一輪，停在第一個合成得出來的語音。
  async pick() {
    return (await this.synth(testLine())) ? this.voice : null;
  }

  async once(voice, text) {
    if (!this.client || this.client.voiceName !== voice) {
      try { this.client?.close(); } catch {}
      const c = new MsEdgeTTS();
      await c.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      c.voiceName = voice;
      this.client = c;
    }
    const { audioStream } = this.client.toStream(text, { rate: this.cfg.voiceRate, pitch: this.cfg.voicePitch || '+0Hz' });
    const chunks = [];
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('TTS 逾時')), 15000);
      audioStream.on('data', (d) => chunks.push(d));
      audioStream.on('end', () => { clearTimeout(timer); resolve(); });
      audioStream.on('close', () => { clearTimeout(timer); resolve(); });
      audioStream.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    const buf = Buffer.concat(chunks);
    if (buf.length <= 200) throw new Error('TTS 沒有回傳聲音');
    return buf;
  }

  // 回傳 mp3 的 Buffer；清單裡的語音都合成不出來才回傳 null（畫面端會改用 Windows 內建語音）。
  synth(text) {
    const gen = this.gen || 0;
    // 被打斷之後（cancel），還在排隊、沒開始合成的句子直接跳過，新的話才不用等它們。
    const job = this.queue.then(() => (gen === (this.gen || 0) ? this.synthNow(text) : null));
    this.queue = job.catch(() => null);
    return job.catch(() => null);
  }

  cancel() { this.gen = (this.gen || 0) + 1; }

  async synthNow(text) {
    const clean = speakable(text);
    if (!clean) return null;
    if (Date.now() < this.downUntil) return null;
    for (let tries = 0; tries < this.voices.length + 1 && this.voice; tries++) {
      const voice = this.voice;
      try {
        const buf = await this.once(voice, clean);
        this.fails = 0;
        return buf;
      } catch (e) {
        try { this.client?.close(); } catch {}
        this.client = null;
        // 這個語音失敗了：還有下一個就換過去（背景定時試原本的語音，好了再換回來），已經是最後一個就再試一次。
        this.fails++;
        if (this.fails < 2 && tries === 0) continue;          // 偶發的失敗：同一個聲音再試一次
        if (this.voice === voice && this.at < this.voices.length - 1) {
          this.at++;
          this.fails = 0;
          this.log('語音 ' + voice + ' 合成失敗，改用 ' + this.voice + '（每 ' + Math.round(this.recoverEvery / 60000) + ' 分鐘試一次原本的語音）');
          this.watchRecovery();
        } else if (this.voice === voice && tries > 0) {
          this.downUntil = Date.now() + 60000;
          return null;
        }
      }
    }
    return null;
  }
}

// 把一段一段進來的文字切成句子，湊到一句就交出去。
export class SentenceSplitter {
  constructor(onSentence) {
    this.buf = '';
    this.onSentence = onSentence;
  }

  push(delta) {
    this.buf += delta;
    for (;;) {
      // 句尾標點就切；一直沒有句尾、但已經超過 60 個字，就在最後一個逗號切，免得等太久才出聲。
      // 行首的列舉記號「1. 」不算句尾，跟後面那一點一起唸。
      const m = this.buf.match(/^[\s\S]*?(?:[。！？!?；\n]|(?<!(?:^|\n)\s*\d{1,2})\.(?=\s))/);
      let s = m ? m[0] : null;
      if (!s && this.buf.length > 60) {
        const cut = Math.max(this.buf.lastIndexOf('，'), this.buf.lastIndexOf(','));
        if (cut > 10) s = this.buf.slice(0, cut + 1);
      }
      if (!s) break;
      this.buf = this.buf.slice(s.length);
      if (s.trim()) this.onSentence(s.trim());
    }
  }

  reset() { this.buf = ''; }

  flush() {
    const s = this.buf.trim();
    this.buf = '';
    if (s) this.onSentence(s);
  }
}
