// npm run build：這個專案不用編譯，改成檢查每個程式檔都能被 Node 解析（打錯字、括號沒關會在這裡抓到）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const files = [];
for (const dir of ['.', 'web', 'test', 'scripts']) {
  for (const f of fs.readdirSync(path.join(root, dir))) if (/\.(mjs|cjs|js)$/.test(f)) files.push(path.join(root, dir, f));
}
let bad = 0;
for (const f of files) {
  try { execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' }); }
  catch (e) { bad++; console.error('語法錯誤：' + path.relative(root, f) + '\n' + String(e.stderr || e.message)); }
}
console.log(bad ? `${bad} 個檔案有語法錯誤` : `${files.length} 個檔案語法都正確`);
process.exit(bad ? 1 : 0);
