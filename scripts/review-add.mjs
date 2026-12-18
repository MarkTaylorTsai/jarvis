// 本機新增待驗收項目（或把舊的結案）：把請求檔放進 <資料夾>/phone/reviews-inbox/，等 Jarvis 讀進去再印出結果。
// Jarvis 開著的話幾秒內生效、手機馬上看得到；沒開的話下次啟動時會先讀。只能在這台電腦上用（不走網路）。
//
// 用法：
//   node scripts/review-add.mjs <請求.json> [--data <資料夾>] [--wait 秒數]
//   node scripts/review-add.mjs --title "標題" --summary "白話摘要" [--group 主題] [--kind decision] [--file 完整路徑 ...] [--key 不重複的鍵]
//   node scripts/review-add.mjs --move <編號或標題> --group 主題        （把已經有的項目改放到別的資料夾）
//   node scripts/review-add.mjs --approve <編號> [--approve <編號> ...]  或  --approve-group 主題   （一次通過，跟手機同一套規則）
// --group 是主題資料夾（專案名或同一件事的名稱）；沒給就照標題關鍵字自動歸類。
// 請求檔格式見 phone-review.mjs 開頭的說明（{ add: [...], close: [...] }）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : [])).filter(Boolean);
const data = opt('--data') || process.env.JARVIS_DATA_DIR || path.join(os.homedir(), '.jarvis');
const wait = Number(opt('--wait') || 20);

let req;
const file = args.find((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (file) req = JSON.parse(fs.readFileSync(file, 'utf8'));
else if (opt('--title')) {
  req = { add: [{ title: opt('--title'), summary: opt('--summary') || '', result: opt('--result') || '', kind: opt('--kind') || 'review',
    source: opt('--source') || '背景工作', key: opt('--key') || '', group: opt('--group') || '', files: all('--file'), links: all('--link'), commits: all('--commit') }] };
} else if (opt('--approve')) {
  req = { approve: { ids: all('--approve') } };
} else if (opt('--approve-group')) {
  req = { approve: { group: opt('--approve-group') } };
} else if (opt('--move') && opt('--group')) {
  req = { move: [{ id: opt('--move'), title: opt('--move'), group: opt('--group') }] };
} else {
  console.error('用法：node scripts/review-add.mjs <請求.json>  或  --title "標題" --summary "摘要" [--group 主題] [--kind decision] [--file 路徑]  或  --move <編號> --group 主題');
  process.exit(2);
}

const dir = path.join(data, 'phone', 'reviews-inbox');
fs.mkdirSync(dir, { recursive: true });
const name = `req-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const tmp = path.join(dir, name + '.json.tmp');
fs.writeFileSync(tmp, JSON.stringify(req, null, 1));
fs.renameSync(tmp, path.join(dir, name + '.json'));
console.log(`已放進 ${dir}（${name}.json），等 Jarvis 讀…`);

const done = path.join(dir, 'done');
const end = Date.now() + wait * 1000;
while (Date.now() < end) {
  let hit = null;
  try { hit = fs.readdirSync(done).find((n) => n.endsWith(`-${name}.result.json`)); } catch {}
  if (hit) {
    const r = JSON.parse(fs.readFileSync(path.join(done, hit), 'utf8'));
    for (const x of r.added) console.log(`新增：${x.title}（${x.id}，主題 ${x.group || '自動'}，附檔 ${x.files} 個${x.missing?.length ? `；附不上：${x.missing.map((m) => `${path.basename(m.path)}（${m.why}）`).join('、')}` : ''}）`);
    for (const x of r.skipped) console.log(`已經有了，沒有重複加：${x.title}（${x.id}，${x.status}）`);
    for (const x of r.moved || []) console.log(`改放到「${x.group}」：${x.title}（${x.id}）${x.already ? '（本來就在這裡）' : ''}`);
    for (const id of r.approved || []) console.log(`通過：${id}`);
    for (const x of r.approveSkipped || []) console.log(`沒有通過：${x.title}（${x.id}，${x.why}）`);
    for (const x of r.closed) console.log(`結案：${x.title}（${x.id}）${x.already ? '（之前就結案了）' : ''}`);
    for (const e of r.errors) console.log('問題：' + e);
    process.exit(r.errors.length ? 1 : 0);
  }
  await new Promise((ok) => setTimeout(ok, 500));
}
console.log(`${wait} 秒內 Jarvis 沒有讀走（可能沒開，或還是舊版程式）。請求檔留在原地，Jarvis 下次啟動會讀進去。`);
process.exit(3);
