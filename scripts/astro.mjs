// Astro 通道的開關和允許位置：
//   node scripts/astro.mjs status | on | off | rotate | show-token
//   node scripts/astro.mjs ips                     列出允許的來源位置和學習期狀態
//   node scripts/astro.mjs allow <IP或網段> [備註]  加進允許清單（例如 203.0.113.7、2402:7500:960::/48）
//   node scripts/astro.mjs remove <IP或網段>        從清單移除
//   node scripts/astro.mjs learn <小時> [最多幾個] | learn off   重新開學習期（從下一次有人用對的密鑰連進來開始算）／關掉
//   node scripts/astro.mjs denied [筆數]            最近被擋的請求
// 改的是資料夾的 astro.json，Jarvis 每個請求都會重新讀，不用重開。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAstroConfig, writeAstroConfig, newToken, normEntry, allowList, learnState, LEARN_DEFAULT } from '../astro.mjs';

const dir = process.env.JARVIS_DATA_DIR || path.join(os.homedir(), '.jarvis');
const file = path.join(dir, 'astro.json');
const [cmd = 'status', arg, ...rest] = process.argv.slice(2);
const c = loadAstroConfig(file);
const save = () => { c.changedAt = new Date().toISOString(); writeAstroConfig(file, c); };
const fmt = (d) => new Date(d).toLocaleString('zh-TW', { hour12: false });
const usage = '用法：node scripts/astro.mjs status | on | off | rotate | show-token | ips | allow <IP或網段> [備註] | remove <IP或網段> | learn <小時> [最多幾個] | learn off | denied [筆數]';

function showIps() {
  const list = allowList(c);
  console.log(list.length ? '允許的來源位置：' : '允許的來源位置：（還沒有）');
  for (const e of list) console.log(`  ${e.ip}${e.learned ? '（學習期自動加入）' : ''}${e.note && !e.learned ? '　' + e.note : ''}${e.addedAt ? '　' + fmt(e.addedAt) : ''}`);
  const s = learnState(c);
  if (s.active) console.log(s.until ? `學習期：進行中，到 ${fmt(s.until)}（期間用對的密鑰從新位置連進來會自動加入，最多 ${s.l.max ?? 5} 個）` : '學習期：等第一次連線（第一次有人用對的密鑰連進來就開始算，期間新位置自動加入）');
  else console.log('學習期：' + ({ off: '關閉', full: '已滿', expired: '已結束' }[s.reason]) + '，只認上面的清單');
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
else if (cmd !== 'status') { console.log(usage); process.exit(1); }
console.log(`Astro 通道：${c.enabled ? '啟用' : '停用'}（設定檔 ${file}）`);
showIps();
