// 語音轉文字：預設在這台電腦用 Whisper。
// 選用：自己架的 OpenAI 相容語音辨識伺服器（例如 vLLM 跑 Qwen3-ASR），透過 ssh 轉埠連過去，連不上自動退回本機。
import { spawn, execFile } from 'node:child_process';
import net from 'node:net';
import * as OpenCC from 'opencc-js';
import { splitPcm } from './media.mjs';

const toTW = OpenCC.Converter({ from: 'cn', to: 'tw' });
const SR = 16000;
const ONCE = 29 * SR;          // 模型一次吃得下的長度（Whisper 一次 30 秒）

// 把幾段辨識結果接起來：中文跟中文之間不加空白，其他情況加一個。
export function joinText(parts) {
  let out = '';
  for (const p of parts.map((s) => String(s || '').trim()).filter(Boolean)) {
    out += (out && !(/[^\x00-\x7f]$/.test(out) && /^[^\x00-\x7f]/.test(p)) ? ' ' : '') + p;
  }
  return out;
}

function wavBase64(pcm16) {
  const data = Buffer.from(pcm16.buffer, pcm16.byteOffset, pcm16.byteLength);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8);
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(SR, 24); head.writeUInt32LE(SR * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]).toString('base64');
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.setTimeout(1500);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.once('timeout', () => { s.destroy(); resolve(false); });
  });
}

export class Stt {
  constructor(cfg, log = console.log) {
    this.cfg = cfg;
    this.log = log;
    this.token = null;
    this.tunnel = null;
    this.remoteReady = false;
    this.local = null;
    this.timer = null;
  }

  sshArgs() {
    const d = this.cfg.remoteAsr;
    return [...(d.key ? ['-i', d.key] : []), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=6', '-o', 'StrictHostKeyChecking=accept-new'];
  }

  // 連遠端：開 ssh 轉埠、讀出金鑰。連不上只記錄，不丟錯；每分鐘再試一次。
  async connectRemote() {
    const d = this.cfg.remoteAsr;
    if (!d.enabled) return false;
    try {
      if (!d.host) return false;
      // host 會直接交給 ssh，tokenFile 會放進遠端指令：只接受單純的主機名稱和檔案路徑。
      if (!/^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/.test(d.host) || (d.tokenFile && !/^[A-Za-z0-9_.\/ -]+$/.test(d.tokenFile))) {
        if (!this.warned) { this.warned = true; this.log('remoteAsr 的 host 或 tokenFile 格式不對，改用本機辨識'); }
        return false;
      }
      if (!this.token && d.tokenFile) {
        this.token = await new Promise((resolve, reject) => {
          execFile('ssh', [...this.sshArgs(), '--', d.host, `cat '${d.tokenFile}'`], { timeout: 12000, windowsHide: true },
            (err, out) => (err ? reject(err) : resolve(out.trim())));
        });
      }
      if (!this.tunnel) {
        const t = spawn('ssh', [...this.sshArgs(), '-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15',
          '-L', `127.0.0.1:${Number(d.localPort)}:127.0.0.1:${Number(d.remotePort)}`, '--', d.host], { stdio: 'ignore', windowsHide: true });
        this.tunnel = t;
        t.once('error', () => { if (this.tunnel === t) { this.tunnel = null; this.remoteReady = false; } });
        t.once('exit', () => { if (this.tunnel === t) { this.tunnel = null; this.remoteReady = false; } });
      }
      for (let i = 0; i < 10 && !(await portOpen(d.localPort)); i++) await new Promise((r) => setTimeout(r, 300));
      const r = await fetch(`http://127.0.0.1:${d.localPort}/health`, { signal: AbortSignal.timeout(4000) });
      this.remoteReady = r.ok;
    } catch (e) {
      this.remoteReady = false;
    }
    return this.remoteReady;
  }

  async start() {
    const ok = await this.connectRemote();
    this.log(ok ? '語音辨識：遠端伺服器' : '語音辨識：這台電腦的 Whisper');
    this.timer = setInterval(async () => {
      if (this.remoteReady) return;
      if (await this.connectRemote()) { this.log('語音辨識：遠端伺服器連上了，改用遠端'); this.onEngine?.('remote'); }
    }, 60000);
    if (!ok) this.loadLocal().catch((e) => this.log('本機 Whisper 載入失敗：' + e.message));
    return this.engine();
  }

  engine() { return this.remoteReady ? 'remote' : 'local'; }

  stop() {
    clearInterval(this.timer);
    if (this.tunnel) { const t = this.tunnel; this.tunnel = null; t.kill(); }
  }

  async viaRemote(pcm16) {
    const d = this.cfg.remoteAsr;
    const terms = (this.cfg.terms || []).join('、');
    const body = {
      model: d.model, max_tokens: 256, temperature: 0,
      messages: [
        ...(terms ? [{ role: 'system', content: '本次內容的專有名詞:' + terms }] : []),
        { role: 'user', content: [{ type: 'audio_url', audio_url: { url: 'data:audio/wav;base64,' + wavBase64(pcm16) } }] },
      ],
    };
    const r = await fetch(`http://127.0.0.1:${d.localPort}/v1/chat/completions`, {
      method: 'POST', signal: AbortSignal.timeout(Math.round(Math.max(10000, 5000 + (pcm16.length / SR) * 800))),   // 錄音越長等越久
      headers: { 'Content-Type': 'application/json', ...(this.token ? { Authorization: 'Bearer ' + this.token } : {}) },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error('遠端 ASR HTTP ' + r.status);
    const raw = (await r.json()).choices[0].message.content;
    const m = raw.match(/^\s*language\s+(\S+?)\s*<asr_text>([\s\S]*)/);
    if (!m) return raw.trim();
    return m[1] === 'None' ? '' : m[2].trim();
  }

  async loadLocal() {
    if (!this.local) {
      this.local = (async () => {
        const { pipeline } = await import('@huggingface/transformers');
        // macOS 的 Electron 一次最多只給不到 2 GB 的記憶體區塊，onnxruntime 的記憶體池會加倍成長到剛好 2 GB，整個程式直接當掉：不用記憶體池。
        const session_options = process.platform === 'darwin' ? { enableCpuMemArena: false } : {};
        return pipeline('automatic-speech-recognition', this.cfg.localModel, { dtype: 'q8', session_options });
      })();
      this.local.catch(() => { this.local = null; });
    }
    return this.local;
  }

  async viaLocal(pcm16) {
    const asr = await this.loadLocal();
    const f32 = new Float32Array(pcm16.length);
    for (let i = 0; i < pcm16.length; i++) f32[i] = pcm16[i] / 32768;
    const out = await asr(f32, { language: 'chinese', task: 'transcribe' });
    return (out.text || '').trim();
  }

  // 一段（不超過模型一次吃得下的長度）：遠端優先，失敗改本機。
  async one(pcm16) {
    let text, engine = 'remote';
    if (this.remoteReady) {
      try {
        text = await this.viaRemote(pcm16);
      } catch (e) {
        this.log('遠端辨識失敗，改用本機：' + e.message);
        this.remoteReady = false;
        this.onEngine?.('local');
      }
    }
    if (text === undefined) { engine = 'local'; text = await this.viaLocal(pcm16); }
    return { text, engine };
  }

  // pcm16：Int16Array，16 kHz 單聲道，長度不限：太長就在安靜的地方切成幾段，分別辨識再接起來。
  // 回傳 { text, engine, ms }，text 一律是台灣繁體。
  async transcribe(pcm16) {
    const t0 = Date.now();
    const parts = pcm16.length > ONCE ? splitPcm(pcm16).filter((p) => p.length >= SR / 5) : [pcm16];
    const texts = [];
    let engine = 'remote';
    for (const p of parts) {
      const r = await this.one(p);
      texts.push(r.text);
      if (r.engine === 'local') engine = 'local';
    }
    return { text: toTW(joinText(texts)), engine, ms: Date.now() - t0 };
  }
}
