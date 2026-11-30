// 喚醒詞「Hey Jarvis」：用 openWakeWord 的現成模型，在這台電腦上判斷，聲音不會送出去。
// 做法：留住最近 2 秒的聲音 → 梅爾頻譜 → 16 個聲音特徵 → 喚醒詞分數（0 到 1）。
import path from 'node:path';
import * as ort from 'onnxruntime-node';

const WINDOW = 32000;   // 2 秒，16 kHz
const STEP = 2560;      // 每 160 毫秒判斷一次
const FRAMES = 196;     // 76 + 15 × 8：剛好切出 16 個特徵
const MELS = 32;

export class Wake {
  constructor(dir, { threshold = 0.5, onWake, onScore } = {}) {
    this.dir = dir;
    this.threshold = threshold;
    this.onWake = onWake;
    this.onScore = onScore;
    this.ring = new Float32Array(WINDOW);
    this.filled = 0;
    this.sinceLast = 0;
    this.busy = false;
    this.quietUntil = 0;
  }

  async load() {
    const open = (f) => ort.InferenceSession.create(path.join(this.dir, f), { intraOpNumThreads: 1, interOpNumThreads: 1 });
    [this.mel, this.embed, this.word] = await Promise.all([open('melspectrogram.onnx'), open('embedding_model.onnx'), open('hey_jarvis_v0.1.onnx')]);
  }

  reset() {
    this.ring.fill(0);
    this.filled = 0;
    this.sinceLast = 0;
  }

  // 傳入 16 kHz 的 Int16Array。回傳這次有沒有判斷（測試用）。
  push(pcm16) {
    const n = pcm16.length;
    this.ring.copyWithin(0, n);
    for (let i = 0; i < n; i++) this.ring[WINDOW - n + i] = pcm16[i];
    this.filled = Math.min(WINDOW, this.filled + n);
    this.sinceLast += n;
    if (this.filled < WINDOW || this.sinceLast < STEP || this.busy) return null;
    this.sinceLast = 0;
    this.busy = true;
    const job = this.score(this.ring.slice()).then((s) => {
      this.busy = false;
      if (this.onScore) this.onScore(s);
      if (s >= this.threshold && Date.now() >= this.quietUntil) {
        this.quietUntil = Date.now() + 2500;
        this.reset();
        if (this.onWake) this.onWake(s);
      }
      return s;
    }, (e) => { this.busy = false; throw e; });
    return job;
  }

  async score(samples) {
    const melOut = await this.mel.run({ [this.mel.inputNames[0]]: new ort.Tensor('float32', samples, [1, samples.length]) });
    const m = melOut[this.mel.outputNames[0]].data;
    const total = m.length / MELS;
    if (total < FRAMES) return 0;
    const start = (total - FRAMES) * MELS;
    const batch = new Float32Array(16 * 76 * MELS);
    for (let w = 0; w < 16; w++) {
      const from = start + w * 8 * MELS;
      for (let i = 0; i < 76 * MELS; i++) batch[w * 76 * MELS + i] = m[from + i] / 10 + 2;
    }
    const embOut = await this.embed.run({ [this.embed.inputNames[0]]: new ort.Tensor('float32', batch, [16, 76, MELS, 1]) });
    const feats = embOut[this.embed.outputNames[0]].data;   // 16 × 96
    const out = await this.word.run({ [this.word.inputNames[0]]: new ort.Tensor('float32', Float32Array.from(feats), [1, 16, 96]) });
    return out[this.word.outputNames[0]].data[0];
  }
}
