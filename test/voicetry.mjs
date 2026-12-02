// 聲紋試驗（node test/voicetry.mjs）：用 Edge 語音合成「你」和幾個旁人的聲音，看分數分不分得開。
// 需要先 npm run setup 下載聲紋模型。會用到網路（Edge 語音）。
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { Voiceprint, MODEL_FILE } from '../voice.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pcm = (mp3) => new Promise((res, rej) => {
  const p = execFile('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'], { encoding: 'buffer', maxBuffer: 1 << 26 }, (e, out) => e ? rej(e) : res(new Float32Array(out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength))));
  p.stdin.end(mp3);
});
async function synth(voice, text, rate = '+0%', pitch = '+0Hz') {
  for (let i = 0; ; i++) {
    try {
      const t = new MsEdgeTTS();
      await t.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioStream } = await t.toStream(text, { rate, pitch });
      const parts = [];
      for await (const c of audioStream) parts.push(c);
      t.close();
      return pcm(Buffer.concat(parts));
    } catch (e) { if (i >= 2) throw e; }
  }
}
const noisy = (a, level = 0.01) => Float32Array.from(a, (x) => x * 0.6 + (Math.random() - 0.5) * level);   // 小聲一點、加一點雜音

const vp = new Voiceprint({ file: path.join(os.tmpdir(), 'jarvis-voicetry.json'), modelPath: path.join(root, 'models', MODEL_FILE) });
const ME = process.argv[2] || 'zh-TW-HsiaoChenNeural';
const tones = [['+0%', '+0Hz'], ['-10%', '-8Hz'], ['+15%', '+12Hz'], ['+25%', '+0Hz'], ['+0%', '+18Hz'], ['-5%', '+0Hz']];
const lines = ['Jarvis，幫我看一下今天的行程。', '不對，我是說明天下午那個會議。', 'Jarvis，先停一下！', '好啦好啦，就照你說的做。', '你剛剛說的那個檔案放在哪裡？', '我今天早上去公園走了一圈，天氣很好，回來的路上買了早餐，現在準備開始工作。'];
const clips = [];
for (const [i, l] of lines.entries()) clips.push(await synth(ME, l, ...tones[i]));
const cal = await vp.enroll(clips);
console.log('登記', ME, '門檻', cal.high, cal.low, '自己互比', cal.self.join(' '));

const tests = [
  [ME, '等一下，我想問你，今天是星期幾？', '+5%', '+4Hz'], [ME, '這份報告再改一下格式就好了。', '-8%', '-5Hz'],
  ['zh-TW-HsiaoYuNeural', '喂，對，我晚一點再打給你喔。'], ['zh-CN-XiaoxiaoNeural', '欸你看那個新聞了沒，聽說明天會下大雨。'],
  ['zh-CN-XiaoyiNeural', '晚餐要吃什麼？我想說去吃火鍋。'], ['zh-CN-YunxiNeural', '欸你看那個新聞了沒，聽說明天會下大雨。'],
  ['zh-CN-YunjianNeural', '我是 Jarvis，你的語音助理，有什麼需要幫忙的嗎？'], ['zh-TW-YunJheNeural', '今天的會議改到下午三點。'],
];
for (const [v, l, r, p] of tests) {
  const a = await synth(v, l, r, p);
  const res = [];
  for (const [name, x] of [['整句', a], ['前 0.7 秒', a.slice(0, 11200)], ['前1.2秒', a.slice(0, 19200)], ['小聲加雜音', noisy(a)]]) {
    const c = await vp.check(x);
    res.push(`${name} ${c.score.toFixed(2)} ${c.who}(${c.ms}ms)`);
  }
  console.log((v === ME ? '你　' : '旁人') + ' ' + v.padEnd(22), res.join('  '));
}
