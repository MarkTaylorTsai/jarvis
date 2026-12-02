// LINE 傳來的語音和圖片：看真實檔頭、限制大小，轉成辨識和大腦吃得下的格式。
// 語音先用電腦上的 ffmpeg 轉；沒有 ffmpeg 或轉不了，就交給畫面端（Chromium）解。圖片一律由畫面端解開、縮小、重新存成 JPEG。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';

const SR = 16000;
export const MAX_VOICE_SECONDS = 300;
const MAX_PIXELS = 80e6;

// 訊息會原封不動用 LINE 回給使用者的錯誤。
export class MediaError extends Error {}

export function sniffAudio(b) {
  if (b.length > 12 && b.toString('latin1', 4, 8) === 'ftyp') return 'mov';             // m4a／mp4
  if (b.length > 7 && b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'aac';            // ADTS
  return null;
}

export function sniffImage(b) {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (/^GIF8[79]a/.test(b.toString('latin1', 0, 6))) return 'image/gif';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

// 從檔頭讀寬高：先知道有多大才解，免得小檔案解開來把記憶體吃光。讀不出來回 null。
export function imageSize(b) {
  const type = sniffImage(b);
  try {
    if (type === 'image/png') return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
    if (type === 'image/gif') return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    if (type === 'image/webp') {
      const kind = b.toString('latin1', 12, 16);
      if (kind === 'VP8X') return { width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
      if (kind === 'VP8L') { const n = b.readUInt32LE(21); return { width: (n & 0x3fff) + 1, height: ((n >>> 14) & 0x3fff) + 1 }; }
      if (kind === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    }
    if (type === 'image/jpeg') {
      for (let i = 2; i < b.length;) {
        if (b[i] !== 0xff) return null;
        const m = b[i + 1];
        if (m === 0xff) { i++; continue; }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
        i += 2 + b.readUInt16BE(i + 2);
      }
    }
  } catch {}
  return null;
}

// 圖片 → { mediaType, data }（base64 JPEG）。shrink(buffer, mediaType) 由畫面端提供，回傳 JPEG 的 bytes。
// 一定要真的解得開才交給大腦：壞掉的圖留在對話裡，之後每一輪都會出錯。
export async function prepareImage(buf, shrink) {
  const type = sniffImage(buf);
  if (!type) throw new MediaError('這張圖片的格式我看不懂，請傳 JPG、PNG、GIF 或 WebP。');
  const size = imageSize(buf);
  if (!size?.width || !size.height) throw new MediaError('這張圖片打不開，可能壞掉了，請再傳一次。');
  if (size.width * size.height > MAX_PIXELS) throw new MediaError('這張圖片太大了，請縮小一點再傳。');
  let out;
  try { out = Buffer.from(await shrink(buf, type)); } catch (e) { throw new MediaError('這張圖片打不開，請再傳一次。', { cause: e }); }
  if (sniffImage(out) !== 'image/jpeg' || out.length > 3.5e6) throw new MediaError('這張圖片處理不了，請換一張再傳。');
  return { mediaType: 'image/jpeg', data: out.toString('base64') };
}

// ffmpeg 要能在檔案裡前後跳著讀（m4a 的索引常在檔尾），所以先寫暫存檔，轉完就刪。格式照檔頭指定，不讓它自己猜。
export async function ffmpegPcm(buf, format, exe = 'ffmpeg') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-voice-'));
  try {
    const file = path.join(dir, 'voice');
    fs.writeFileSync(file, buf);
    const out = await new Promise((resolve, reject) => {
      execFile(exe, ['-nostdin', '-loglevel', 'error', '-protocol_whitelist', 'file', '-f', format, '-i', file, '-vn', '-t', String(MAX_VOICE_SECONDS + 2),
        '-ac', '1', '-ar', String(SR), '-f', 's16le', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 32e6, timeout: 30000, windowsHide: true }, (err, o) => (err ? reject(err) : resolve(o)));
    });
    return new Int16Array(new Uint8Array(out.subarray(0, out.length & ~1)).buffer);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 切成辨識模型一次吃得下的長度（Whisper 一次 30 秒），盡量切在最安靜的地方。
export function splitPcm(pcm, max = 25 * SR) {
  const out = [], win = SR / 10;
  let from = 0;
  while (pcm.length - from > max) {
    let cut = from + max, best = Infinity;
    for (let i = from + max * 0.6; i + win <= from + max; i += win) {
      let sum = 0;
      for (let j = i; j < i + win; j++) sum += Math.abs(pcm[j]);
      if (sum < best) { best = sum; cut = i + win / 2; }
    }
    out.push(pcm.slice(from, cut));
    from = cut;
  }
  out.push(pcm.slice(from));
  return out;
}

// 語音 → 文字。decode(buffer) 是畫面端的解碼，ffmpeg 不能用時才用；transcribe(pcm) 就是 stt 的遠端優先、失敗改本機。
export async function hearVoice(buf, { transcribe, decode, ffmpeg = ffmpegPcm, log = () => {} }) {
  const format = sniffAudio(buf);
  if (!format) throw new MediaError('這段語音的格式我聽不懂，請改用 LINE 的語音訊息或打字。');
  let pcm;
  try { pcm = await ffmpeg(buf, format); } catch (e) {
    log('ffmpeg 轉不了語音，改用畫面端解碼：' + (e.code || e.message));
    try { pcm = await decode(buf); } catch (e2) { throw new MediaError('這段語音打不開，請再傳一次或改用打字。', { cause: e2 }); }
  }
  if (pcm.length > (MAX_VOICE_SECONDS + 1) * SR) throw new MediaError('這段語音太長了，請控制在五分鐘以內。');
  let peak = 0;
  for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));
  const parts = [];
  if (pcm.length >= SR / 5 && peak >= 150) {           // 完全沒聲音就不辨識：Whisper 對空白會自己編句子
    for (const p of splitPcm(pcm)) {
      if (p.length < SR / 5) continue;
      try { parts.push(String((await transcribe(p)).text || '').trim()); } catch (e) { throw new MediaError('語音辨識失敗了，請再傳一次或改用打字。', { cause: e }); }
    }
  }
  const text = parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  if (!/[\p{L}\p{N}]/u.test(text)) throw new MediaError('這段語音我沒聽到內容，請再說一次或改用打字。');
  return text;
}
