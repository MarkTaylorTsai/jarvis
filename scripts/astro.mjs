// Astro 通道的開關：node scripts/astro.mjs status | on | off | rotate | show-token
// 改的是資料夾的 astro.json，Jarvis 每個請求都會重新讀，不用重開。
import os from 'node:os';
import path from 'node:path';
import { loadAstroConfig, writeAstroConfig, newToken } from '../astro.mjs';

const dir = process.env.JARVIS_DATA_DIR || path.join(os.homedir(), '.jarvis');
const file = path.join(dir, 'astro.json');
const cmd = process.argv[2] || 'status';
const c = loadAstroConfig(file);
if (cmd === 'on' || cmd === 'off') { c.enabled = cmd === 'on'; c.changedAt = new Date().toISOString(); writeAstroConfig(file, c); }
else if (cmd === 'rotate') { c.token = newToken(); c.rotatedAt = new Date().toISOString(); writeAstroConfig(file, c); console.log('已換新密鑰，舊的立刻失效。用 show-token 看新的。'); }
else if (cmd === 'show-token') { console.log(c.token); process.exit(0); }
else if (cmd !== 'status') { console.log('用法：node scripts/astro.mjs status | on | off | rotate | show-token'); process.exit(1); }
console.log(`Astro 通道：${c.enabled ? '啟用' : '停用'}（設定檔 ${file}）`);
