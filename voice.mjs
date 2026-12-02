// 聲紋：記住使用者的聲音，之後聽到說話時先分辨是不是他。
// 模型：3D-Speaker 的 CAM++（中英文訓練，約 28 MB，npm run setup 下載），用 onnxruntime 在這台電腦上跑。
// 只存聲音特徵（一串數字），不存錄音。
import fs from 'node:fs';
import path from 'node:path';

export const MODEL_FILE = '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx';
export const MODEL_URL = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/' + MODEL_FILE;

export const cosine = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const unit = (v) => { let n = 0; for (const x of v) n += x * x; n = Math.sqrt(n) || 1; return Float32Array.from(v, (x) => x / n); };

// ── 聲音特徵：跟 Kaldi 一樣的 80 維 fbank（25 毫秒一格、每 10 毫秒一格），最後減掉平均 ──────
const SR = 16000, FRAME = 400, SHIFT = 160, NFFT = 512, MELS = 80;
const WINDOW = Float32Array.from({ length: FRAME }, (_, i) => Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (FRAME - 1)), 0.85));   // povey
const mel = (f) => 1127 * Math.log(1 + f / 700);
const BANKS = (() => {
  const lo = mel(20), hi = mel(SR / 2), step = (hi - lo) / (MELS + 1);
  const banks = [];
  for (let m = 0; m < MELS; m++) {
    const l = lo + m * step, c = l + step, r = c + step;
    const w = new Float32Array(NFFT / 2);
    for (let k = 0; k < NFFT / 2; k++) {
      const x = mel((k * SR) / NFFT);
      if (x > l && x < r) w[k] = x <= c ? (x - l) / (c - l) : (r - x) / (r - c);
    }
    banks.push(w);
  }
  return banks;
})();

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        [cr, ci] = [cr * wr - ci * wi, cr * wi + ci * wr];
      }
    }
  }
}

// f32：16 kHz 的聲音（-1 到 1）→ { data: Float32Array(frames × 80), frames }
export function fbank(f32) {
  const frames = f32.length < FRAME ? 0 : 1 + Math.floor((f32.length - FRAME) / SHIFT);
  const out = new Float32Array(frames * MELS);
  const re = new Float64Array(NFFT), im = new Float64Array(NFFT);
  for (let t = 0; t < frames; t++) {
    re.fill(0); im.fill(0);
    let mean = 0;
    for (let i = 0; i < FRAME; i++) { re[i] = f32[t * SHIFT + i] * 32768; mean += re[i]; }
    mean /= FRAME;
    for (let i = 0; i < FRAME; i++) re[i] -= mean;
    for (let i = FRAME - 1; i > 0; i--) re[i] -= 0.97 * re[i - 1];
    re[0] -= 0.97 * re[0];
    for (let i = 0; i < FRAME; i++) re[i] *= WINDOW[i];
    fft(re, im);
    for (let m = 0; m < MELS; m++) {
      const w = BANKS[m];
      let e = 0;
      for (let k = 0; k < NFFT / 2; k++) if (w[k]) e += w[k] * (re[k] * re[k] + im[k] * im[k]);
      out[t * MELS + m] = Math.log(Math.max(e, 1.1920929e-7));
    }
  }
  for (let m = 0; m < MELS; m++) {                       // 減掉整段的平均（音量、麥克風的差別就不算進去）
    let s = 0;
    for (let t = 0; t < frames; t++) s += out[t * MELS + m];
    s /= frames || 1;
    for (let t = 0; t < frames; t++) out[t * MELS + m] -= s;
  }
  return { data: out, frames };
}

// 跟每一段登記的聲音比，取最像的兩段平均（只取一段容易被巧合拉高，全部平均又會被不同語氣拉低）。
export function scoreAgainst(samples, v) {
  const s = samples.map((x) => cosine(x, v)).sort((a, b) => b - a);
  return s.length >= 2 ? (s[0] + s[1]) / 2 : (s[0] ?? 0);
}

// 登記完算門檻：每一段跟其他段比的分數代表「你自己」大概會拿幾分，門檻設在那之下留一點空間。
// high：確定是你；low：確定不是你；中間是拿不準。
// 用合成語音試過（test/voicetry.mjs）：講 1.2 秒時本人約 0.65、旁人 0.45 以下；整句本人 0.8、旁人 0.55 以下。
export function calibrate(samples, { floorHigh = 0.5, capHigh = 0.7, gap = 0.15 } = {}) {
  const self = samples.map((v, i) => scoreAgainst(samples.filter((_, j) => j !== i), v));
  const worst = Math.min(...self);
  const high = Math.max(floorHigh, Math.min(capHigh, worst - 0.06));
  return { high: +high.toFixed(3), low: +(high - gap).toFixed(3), self: self.map((x) => +x.toFixed(3)) };
}

export class Voiceprint {
  // file：存聲紋的檔案；modelPath：模型檔；loader：測試用，換掉真正的模型
  constructor({ file, modelPath, log = () => {}, loader } = {}) {
    this.file = file;
    this.modelPath = modelPath;
    this.modelId = path.basename(modelPath || MODEL_FILE);
    this.log = log;
    this.loader = loader;
    this.samples = [];
    this.high = 0.55;
    this.low = 0.43;
    this.ready = null;
    this.read();
  }

  get enrolled() { return this.samples.length >= 3; }
  get available() { return !!this.loader || (!!this.modelPath && fs.existsSync(this.modelPath)); }

  read() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (d.model === this.modelId && Array.isArray(d.samples)) {
        this.samples = d.samples.map((v) => Float32Array.from(v));
        this.high = d.high ?? this.high;
        this.low = d.low ?? this.low;
      }
    } catch {}
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify({ model: this.modelId, high: this.high, low: this.low, samples: this.samples.map((v) => Array.from(v, (x) => +x.toFixed(5))) }));
  }

  clear() {
    this.samples = [];
    try { fs.rmSync(this.file, { force: true }); } catch {}
  }

  load() {
    if (!this.ready) {
      this.ready = (this.loader ? this.loader() : (async () => {
        if (!this.available) throw new Error('還沒有聲紋模型，先執行 npm run setup 下載');
        const ort = await import('onnxruntime-node');
        const t = Date.now();
        const s = await ort.InferenceSession.create(this.modelPath, { intraOpNumThreads: 2, interOpNumThreads: 1 });
        this.log(`聲紋模型載入好了（${Date.now() - t}ms）`);
        return async (f32) => {
          const { data, frames } = fbank(f32);
          if (frames < 20) throw new Error('聲音太短');
          const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', data, [1, frames, MELS]) });
          return out[s.outputNames[0]].data;
        };
      })()).catch((e) => { this.ready = null; throw e; });
    }
    return this.ready;
  }

  // pcm：16 kHz 的 Int16Array 或 Float32Array → 單位長度的聲音特徵。
  async embed(pcm) {
    const f32 = pcm instanceof Float32Array ? pcm : Float32Array.from(pcm, (x) => x / 32768);
    const run = await this.load();
    return unit(await run(f32));
  }

  // → { score, who: 'me' | 'other' | 'unsure', ms }
  async check(pcm) {
    const t = Date.now();
    const score = scoreAgainst(this.samples, await this.embed(pcm));
    const who = score >= this.high ? 'me' : score < this.low ? 'other' : 'unsure';
    return { score, who, ms: Date.now() - t };
  }

  // 登記：幾段不同語氣的錄音 → 存特徵、算門檻。
  async enroll(clips) {
    const samples = [];
    for (const c of clips) samples.push(await this.embed(c));
    const cal = calibrate(samples);
    this.samples = samples;
    this.high = cal.high;
    this.low = cal.low;
    this.save();
    return cal;
  }
}
