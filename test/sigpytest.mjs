// 用 Python 參考實作（docs/astro_sign_example.py）打一台本機的測試伺服器：正確簽章過、竄改、重放、過期被擋。
// node test/sigpytest.mjs [python 路徑]（要有 cryptography 套件；沒有就略過）
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Phone } from '../phone.mjs';
import { McpServer, loadMcpConfig, saveMcpConfig, addClient, addStaticToken, addSigKey } from '../mcp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const py = process.argv[2] || process.env.PYTHON || 'python';
const chk = spawnSync(py, ['-c', 'import cryptography'], { encoding: 'utf8' });
if (chk.status !== 0) { console.log('略過：' + py + ' 沒有 cryptography 套件'); process.exit(0); }
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-sigpy-'));
const dir = path.join(root, 'clients'); fs.mkdirSync(dir);
const cfgFile = path.join(dir, 'mcp.json');
const c = loadMcpConfig(cfgFile);
addClient(c, 'astro', { label: 'Astro' }); c.clients.astro.firstSeenAt = new Date().toISOString();
const token = addStaticToken(c, 'astro', 'py test');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
addSigKey(c, 'astro', 'test-key', publicKey.export({ type: 'spki', format: 'pem' }));
saveMcpConfig(cfgFile, c);
fs.writeFileSync(path.join(root, 'k.pem'), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
fs.writeFileSync(path.join(root, 't.txt'), token, { mode: 0o600 });
const mcp = new McpServer({ dir, publicUrl: 'https://jarvis.marktsai.uk', noTimer: true, log: () => {}, start: () => ({ id: 1 }), cancel: () => true });
const phone = new Phone({ dir: root, name: 'T', port: 0, log: () => {}, mcp });
await phone.start();
const r = await new Promise((res) => {
  import('node:child_process').then(({ spawn }) => {
    const p = spawn(py, [path.join(here, 'sigpytest.py'), '--key', path.join(root, 'k.pem'), '--token-file', path.join(root, 't.txt'), '--send-to', `http://127.0.0.1:${phone.port}/mcp`], { encoding: 'utf8' });
    let out = '', err = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d)); p.on('close', (code) => res({ code, out, err }));
  });
});
await phone.stop?.();
const lines = r.out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
let fails = 0;
for (const l of lines) { if (!l.ok) fails++; console.log(`${l.ok ? '通過' : '失敗'}  Python ${l.case}：${l.status}（應為 ${l.expect}）${l.detail && !l.ok ? ' ' + l.detail : ''}`); }
if (r.code !== 0 || lines.length !== 6) { fails++; console.log('Python 執行失敗：' + r.err.slice(-500)); }
console.log(fails ? `\nPython 簽章測試：${fails} 項失敗` : `\nPython 簽章測試：${lines.length} 項全部通過`);
process.exit(fails ? 1 : 0);
