// Astro 通道的開關和允許位置：
//   node scripts/astro.mjs status | on | off | rotate | show-token
//   node scripts/astro.mjs ips                     列出允許的來源位置和學習期狀態
//   node scripts/astro.mjs allow <IP或網段> [備註]  加進允許清單（例如 203.0.113.7、2402:7500:960::/48）
//   node scripts/astro.mjs remove <IP或網段>        從清單移除
//   node scripts/astro.mjs learn <小時> [最多幾個] | learn off   重新開學習期（從下一次有人用對的密鑰連進來開始算）／關掉
//   node scripts/astro.mjs denied [筆數]            最近被擋的請求
//   node scripts/astro.mjs files [c-drive|off]      看／切換 Astro 工作的檔案權限（c-drive = C 槽可讀寫；off = 只讀、只能寫草稿資料夾）
//   node scripts/astro.mjs deny [list|add <路徑或檔名樣式>|remove <項目>|reset]       不准讀也不准改的清單
//   node scripts/astro.mjs readonly [list|add <路徑>|remove <項目>|reset]            可以讀、要改得先問的清單
//   node scripts/astro.mjs files-log [筆數]         最近的讀寫稽核紀錄（astro-files.log）
// 改的是資料夾的 astro.json，Jarvis 每個請求都會重新讀，不用重開。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAstroConfig, writeAstroConfig, newToken, normEntry, allowList, learnState, LEARN_DEFAULT, DEFAULT_FILE_DENY, DEFAULT_FILE_READONLY } from '../astro.mjs';

const dir = process.env.JARVIS_DATA_DIR || path.join(os.homedir(), '.jarvis');
const file = path.join(dir, 'astro.json');
const [cmd = 'status', arg, ...rest] = process.argv.slice(2);
const c = loadAstroConfig(file);
const save = () => { c.changedAt = new Date().toISOString(); writeAstroConfig(file, c); };
const fmt = (d) => new Date(d).toLocaleString('zh-TW', { hour12: false });
const usage = '用法：node scripts/astro.mjs status | on | off | rotate | show-token | ips | allow <IP或網段> [備註] | remove <IP或網段> | learn <小時> [最多幾個] | learn off | denied [筆數] | files [c-drive|off] | deny [list|add|remove|reset] | readonly [list|add|remove|reset] | files-log [筆數]';

function showIps() {
  const list = allowList(c);
  console.log(list.length ? '允許的來源位置：' : '允許的來源位置：（還沒有）');
  for (const e of list) console.log(`  ${e.ip}${e.learned ? '（學習期自動加入）' : ''}${e.note && !e.learned ? '　' + e.note : ''}${e.addedAt ? '　' + fmt(e.addedAt) : ''}`);
  const s = learnState(c);
  if (s.active) console.log(s.until ? `學習期：進行中，到 ${fmt(s.until)}（期間用對的密鑰從新位置連進來會自動加入，最多 ${s.l.max ?? 5} 個）` : '學習期：等第一次連線（第一次有人用對的密鑰連進來就開始算，期間新位置自動加入）');
  else console.log('學習期：' + ({ off: '關閉', full: '已滿', expired: '已結束' }[s.reason]) + '，只認上面的清單');
}

function showFiles() {
  const m = c.fileAccess === 'off' ? 'off' : 'c-drive';
  console.log(`檔案權限：${m === 'c-drive' ? 'c-drive（C 槽可讀、可新增修改；排除清單擋下的不行；刪除一律不行）' : 'off（只讀；寫檔只限草稿資料夾，其他要先問）'}`);
  console.log(`  不准碰的清單 ${(c.fileDeny || []).length} 項、只能讀的清單 ${(c.fileReadOnly || []).length} 項（deny list / readonly list 看細項）；讀寫紀錄：files-log`);
}

if (cmd === 'on' || cmd === 'off') { c.enabled = cmd === 'on'; save(); }
else if (cmd === 'rotate') { c.token = newToken(); c.rotatedAt = new Date().toISOString(); writeAstroConfig(file, c); console.log('已換新密鑰，舊的立刻失效。用 show-token 看新的。'); }
else if (cmd === 'show-token') { console.log(c.token); process.exit(0); }
else if (cmd === 'ips' || cmd === 'list') { showIps(); process.exit(0); }
else if (cmd === 'allow' || cmd === 'add') {
  const ip = normEntry(arg);
  if (!ip) { console.log('不是合法的 IP 或網段：' + (arg || '（沒給）')); process.exit(1); }
  const list = allowList(c);
  if (list.some((e) => normEntry(e.ip) === ip)) console.log('已經在清單裡：' + ip);
  else { c.allowIps = [...list, { ip, addedAt: new Date().toISOString(), ...(rest.length ? { note: rest.join(' ') } : {}) }]; save(); console.log('已加入：' + ip); }
  showIps(); process.exit(0);
}
else if (cmd === 'remove' || cmd === 'rm' || cmd === 'del') {
  const ip = normEntry(arg);
  const list = allowList(c), left = list.filter((e) => normEntry(e.ip) !== ip);
  if (!ip || left.length === list.length) { console.log('清單裡沒有：' + (arg || '（沒給）')); process.exit(1); }
  c.allowIps = left; save(); console.log('已移除：' + ip);
  showIps(); process.exit(0);
}
else if (cmd === 'learn') {
  if (arg === 'off') c.learn = false;
  else {
    const h = Number(arg ?? LEARN_DEFAULT.hours), max = Number(rest[0] ?? LEARN_DEFAULT.max);
    if (!(h > 0 && h <= 24 * 14) || !(max >= 1 && max <= 50)) { console.log(usage); process.exit(1); }
    // 重新開始：之前學到的仍保留在清單，但標成手動確認過的，不佔名額
    c.allowIps = allowList(c).map(({ learned, ...e }) => e);
    c.learn = { hours: h, max, startedAt: null };
  }
  save(); showIps(); process.exit(0);
}
else if (cmd === 'denied') {
  const n = Math.max(1, Math.min(200, Number(arg) || 20));
  let lines = [];
  try { lines = fs.readFileSync(path.join(dir, 'astro-denied.log'), 'utf8').trim().split('\n').filter(Boolean); } catch {}
  if (!lines.length) console.log('沒有被擋的紀錄。');
  for (const l of lines.slice(-n)) { try { const x = JSON.parse(l); console.log(`${fmt(x.at)}　${x.ip}　${x.via === 'cloudflare' ? '經 Cloudflare' : '直接連'}　${x.method} ${x.path}`); } catch {} }
  process.exit(0);
}
else if (cmd === 'files') {
  if (arg) {
    if (arg !== 'c-drive' && arg !== 'off') { console.log('只能是 c-drive 或 off'); process.exit(1); }
    c.fileAccess = arg; save(); console.log('已改成：' + arg + '（下一個請求、下一次用工具就生效，不用重開）');
  }
  showFiles(); process.exit(0);
}
else if (cmd === 'deny' || cmd === 'readonly') {
  const key = cmd === 'deny' ? 'fileDeny' : 'fileReadOnly', defs = cmd === 'deny' ? DEFAULT_FILE_DENY : DEFAULT_FILE_READONLY;
  const list = Array.isArray(c[key]) ? c[key] : [...defs];
  const item = (arg === 'add' || arg === 'remove' || arg === 'rm' ? rest.join(' ') : '').trim();
  if (arg === 'add') {
    if (!item) { console.log(usage); process.exit(1); }
    if (list.some((e) => e.toLowerCase() === item.toLowerCase())) console.log('已經在清單裡：' + item);
    else { c[key] = [...list, item]; save(); console.log('已加入：' + item); }
  } else if (arg === 'remove' || arg === 'rm') {
    const left = list.filter((e) => e.toLowerCase() !== item.toLowerCase());
    if (!item || left.length === list.length) { console.log('清單裡沒有：' + (item || '（沒給）')); process.exit(1); }
    c[key] = left; save(); console.log('已移除：' + item);
  } else if (arg === 'reset') { c[key] = [...defs]; save(); console.log('已還原成預設清單'); }
  else if (arg && arg !== 'list') { console.log(usage); process.exit(1); }
  console.log(cmd === 'deny' ? '不准讀也不准改：' : '可以讀、要改得先問：');
  for (const e of c[key] || list) console.log('  ' + e);
  if (cmd === 'deny') console.log('（另外 astro.json 本身和 Astro 的紀錄檔不管清單怎麼改都擋；Jarvis 自己的程式資料夾一律只能讀）');
  process.exit(0);
}
else if (cmd === 'files-log') {
  const n = Math.max(1, Math.min(500, Number(arg) || 30));
  let lines = [];
  try { lines = fs.readFileSync(path.join(dir, 'astro-files.log'), 'utf8').trim().split('\n').filter(Boolean); } catch {}
  if (!lines.length) console.log('還沒有讀寫紀錄。');
  for (const l of lines.slice(-n)) { try { const x = JSON.parse(l); console.log(`${fmt(x.at)}　#${x.task}　${x.result}　${x.action}　${x.path || x.command || x.url || x.args || ''}${x.why && x.result !== 'allowed' ? '　（' + x.why.slice(0, 60) + '）' : ''}`); } catch {} }
  process.exit(0);
}
else if (cmd !== 'status') { console.log(usage); process.exit(1); }
console.log(`Astro 通道：${c.enabled ? '啟用' : '停用'}（設定檔 ${file}）`);
showIps();
showFiles();
