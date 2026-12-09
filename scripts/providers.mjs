// 模型供應商小工具（npm run providers -- <指令>）：
//   list               列出所有支援的家、哪幾家已經有金鑰、現在大腦用哪一個
//   models <家>         問那一家現在有哪些模型（GET /models）
//   try <家> [模型]     真的跑一次：簡單對話 + 一次工具呼叫（讀一個暫存檔），看這家能不能用
// 金鑰從家目錄 .jarvis\keys.json、config.json 或環境變數拿，不會印出來。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { DATA_DIR } from '../datadir.mjs';
import { PROVIDERS, loadKeys, keyFor, resolveTarget, KEYS_FILE } from '../providers.mjs';
import { chainFor } from '../brains.mjs';
import { ApiBrain } from '../api-brain.mjs';
import { joinUrl } from '../llm.mjs';

const dataDir = process.env.JARVIS_DATA_DIR || DATA_DIR;
const cfg = loadConfig(dataDir);
const keys = loadKeys(dataDir);
const [cmd = 'list', id, model] = process.argv.slice(2);

if (cmd === 'list') {
  const { chain, skipped } = chainFor(cfg, { keys });
  console.log(`設定資料夾：${dataDir}（金鑰檔 ${KEYS_FILE}）`);
  console.log(`現在的大腦：${chain.map((t) => `${t.provider}/${t.model}`).join(' → 備援 ')}`);
  for (const s of skipped) console.log(`  略過：${s.why}`);
  console.log('');
  for (const [pid, p] of Object.entries(PROVIDERS)) {
    const has = p.kind === 'claude-sdk' ? '訂閱' : p.keyless ? '本機' : keyFor(pid, { cfg, keys }) ? '有金鑰' : '—';
    console.log(`${pid.padEnd(13)} ${has.padEnd(4)} ${p.country.padEnd(4)} ${p.name}  ${p.models.slice(0, 3).join(', ')}`);
  }
} else if (cmd === 'models') {
  const t = resolveTarget({ provider: id, model: model || 'x' }, { cfg, keys });
  if (!t.baseURL) { console.log(t.why || '這一家沒有 API 網址'); process.exit(1); }
  if (!t.apiKey && !PROVIDERS[id]?.keyless) { console.log(`${id} 沒有金鑰（填在 ${path.join(dataDir, KEYS_FILE)}）`); process.exit(1); }
  const res = await fetch(joinUrl(t.baseURL, 'models'), { headers: { ...(t.headers || {}), ...(t.apiKey ? { Authorization: 'Bearer ' + t.apiKey } : {}) } });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { console.log(`HTTP ${res.status}：${JSON.stringify(j).slice(0, 300)}`); process.exit(1); }
  for (const m of j.data || j.models || []) console.log(m.id || m.name);
} else if (cmd === 'try') {
  const t = resolveTarget({ provider: id, model }, { cfg, keys });
  if (!t.ok) { console.log(t.why); process.exit(1); }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-try-'));
  const code = 'tiger-' + Math.floor(Math.random() * 9000 + 1000);
  fs.writeFileSync(path.join(work, 'note.txt'), `暗號是 ${code}`);
  const b = new ApiBrain({ ...cfg, cwd: work, confirm: 'bypass' }, null, { role: 'worker', target: t });
  b.start();
  const ask = (text) => new Promise((resolve) => {
    const tools = []; let said = '';
    const onTool = (n) => tools.push(n), onText = (d) => { said += d; };
    b.on('tool', onTool); b.on('text', onText);
    b.once('done', (r) => { b.off('tool', onTool); b.off('text', onText); resolve({ ...r, tools, said }); });
    b.send(text);
  });
  console.log(`試 ${t.provider}/${t.model}（${t.baseURL}）`);
  let t0 = Date.now();
  const a = await ask('用一句繁體中文跟我打招呼。');
  console.log(`1. 對話：${a.ok ? '成功' : '失敗'}，${Date.now() - t0} ms：${(a.said || a.error || '').trim().slice(0, 120)}`);
  t0 = Date.now();
  const r = await ask('請用 Read 工具讀工作資料夾裡的 note.txt，然後只回答裡面的暗號。');
  const toolOk = r.tools.includes('Read') && (r.said || '').includes(code);
  console.log(`2. 工具呼叫：${toolOk ? '成功' : '失敗'}，${Date.now() - t0} ms，用了 ${r.tools.join('、') || '沒有用工具'}：${(r.said || r.error || '').trim().slice(0, 120)}`);
  fs.rmSync(work, { recursive: true, force: true });
  process.exit(a.ok && toolOk ? 0 : 1);
} else {
  console.log('用法：npm run providers -- list | models <家> | try <家> [模型]');
}
