// 安裝後跑一次（npm run setup）：裝好 Electron 執行檔，下載「Hey Jarvis」喚醒詞模型和聲紋模型。
// 模型來自 openWakeWord（https://github.com/dscripka/openWakeWord），授權是 CC BY-NC-SA 4.0，所以不放進這個 repo。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL_FILE as VOICE_FILE, MODEL_URL as VOICE_URL } from '../voice.mjs';
import { buildMacHelper } from '../input.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = 'https://github.com/dscripka/openWakeWord/releases/download/v0.5.1/';
const FILES = ['melspectrogram.onnx', 'embedding_model.onnx', 'hey_jarvis_v0.1.onnx'].map((f) => [f, BASE + f]);
// 聲紋模型：3D-Speaker 的 CAM++（Apache-2.0），由 sherpa-onnx 轉成 onnx。
FILES.push([VOICE_FILE, VOICE_URL]);

if (!fs.existsSync(path.join(root, 'node_modules', 'electron', 'dist'))) {
  console.log('安裝 Electron 執行檔…');
  execFileSync(process.execPath, [path.join(root, 'node_modules', 'electron', 'install.js')], { stdio: 'inherit' });
}

fs.mkdirSync(path.join(root, 'models'), { recursive: true });
for (const [f, url] of FILES) {
  const to = path.join(root, 'models', f);
  if (fs.existsSync(to) && fs.statSync(to).size > 100000) { console.log('已有 ' + f); continue; }
  console.log('下載 ' + f + '…');
  const r = await fetch(url);
  if (!r.ok) throw new Error(f + ' 下載失敗：HTTP ' + r.status);
  fs.writeFileSync(to, Buffer.from(await r.arrayBuffer()));
}
if (process.platform === 'darwin') {
  console.log('編譯滑鼠鍵盤小幫手…');
  try { await buildMacHelper(root); } catch (e) { console.log('（先跳過）' + e.message); }
}
console.log('完成。執行 npm start 啟動 Jarvis。');
