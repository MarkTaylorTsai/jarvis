// 外部 agent（MCP 伺服器）的管理：總開關、client、secret、權杖。改的是資料夾的 clients/mcp.json 和 mcp-tokens.json，
// Jarvis 每個請求都會重新讀，不用重開（撤銷權杖要等 Jarvis 下次讀檔，最慢 15 秒內生效）。
//   node scripts/mcp.mjs status                         總開關、每個 client 的狀態
//   node scripts/mcp.mjs off | on                       總開關：off = 所有外部 agent（MCP 和舊的 /astro）立刻停、還在跑的工作取消
//   node scripts/mcp.mjs add <名稱> <顯示名稱> [--any-https] [--loopback] (--out <檔案> | --show)   新增 client（secret 只給這一次）
//   node scripts/mcp.mjs secret <名稱> (--out <檔案> | --show)       換 client secret（舊的立刻失效，已發出的權杖不受影響；要一起撤銷用 revoke）
//   node scripts/mcp.mjs static <名稱> [備註] (--out <檔案> | --show)  發一把長效固定權杖（給不支援 OAuth 的 agent，只能用在 /mcp）
//   node scripts/mcp.mjs static-revoke <名稱> <編號|all>    撤銷固定權杖
//   node scripts/mcp.mjs revoke <名稱>                    撤銷這個 client 所有 OAuth 權杖（要重新授權）
//   node scripts/mcp.mjs disable <名稱> | enable <名稱>     停用（同時撤銷全部權杖）／重新啟用
//   node scripts/mcp.mjs tokens [名稱]                     列出權杖（只有編號、時間、國家、網路，沒有權杖本身）
//   node scripts/mcp.mjs redirect <名稱> [list | add <網址> | remove <網址> | any-https on|off | loopback on|off]
//   node scripts/mcp.mjs files <名稱> [c-drive|off]        這個 client 交辦的工作的檔案權限
//   node scripts/mcp.mjs events [筆數]                     最近的連線事件（授權、失敗、新國家／網路、擋下的來源、沒簽章）
//   node scripts/mcp.mjs key <名稱> [list | add <keyid> <公鑰.pem> | revoke <keyid>]   HTTP 訊息簽章（RFC 9421，Ed25519）的公鑰
//   node scripts/mcp.mjs require-sig <名稱> on|off          第二階段開關：on = 沒有有效簽章一律拒絕（off = 有帶就驗、沒帶放行但記錄）
//   node scripts/mcp.mjs allow-ip <名稱> [list | set <網段>... | off]   只收這些來源（經 Cloudflare 的 CF-Connecting-IP）；off = 不限
//   node scripts/mcp.mjs expiry                            列出不會過期的憑證（client secret、沒有期限的固定權杖）
//   static 可以加 --days <天數> 讓固定權杖到期自動失效
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadMcpConfig, saveMcpConfig, addClient, rotateSecret, addStaticToken, addSigKey, TokenStore, CLAUDE_CALLBACKS } from '../mcp.mjs';
import { normEntry } from '../astro.mjs';

const dir = path.join(process.env.JARVIS_DATA_DIR || path.join(os.homedir(), '.jarvis'), 'clients');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, 'mcp.json');
const argv = process.argv.slice(2);
const flag = (n) => { const i = argv.indexOf(n); if (i < 0) return null; const v = argv[i + 1]; argv.splice(i, 2); return v ?? ''; };
const has = (n) => { const i = argv.indexOf(n); if (i < 0) return false; argv.splice(i, 1); return true; };
const days = Number(flag('--days') || 0);
const out = flag('--out'), show = has('--show'), anyHttps = has('--any-https'), loopback = has('--loopback');
const [cmd = 'status', a1, ...rest] = argv;
const c = loadMcpConfig(file);
const tokens = new TokenStore(path.join(dir, 'mcp-tokens.json'));
const save = () => saveMcpConfig(file, c);
const fmt = (d) => (d ? new Date(d).toLocaleString('zh-TW', { hour12: false }) : '—');
const need = (id) => { if (!c.clients[id]) { console.log('沒有這個 client：' + (id || '（沒給）') + '。現有：' + (Object.keys(c.clients).join('、') || '無')); process.exit(1); } return c.clients[id]; };
const give = (label, value) => {
  if (out) { fs.appendFileSync(out, `${label}=${value}\n`, { mode: 0o600 }); console.log(`${label} 已寫進 ${out}（畫面上不顯示）`); }
  else if (show) console.log(`${label}=${value}`);
  else { console.log('要指定 --out <檔案>（寫進檔案）或 --show（顯示在畫面上）才拿得到新的值；這次沒有改任何東西。'); process.exit(1); }
};

function status() {
  console.log(`總開關：${c.enabled === false ? '關（所有外部 agent 停用）' : '開'}`);
  const fams = tokens.list();
  for (const [id, e] of Object.entries(c.clients)) {
    const live = fams.filter((f) => f.client === id && !f.revoked).length;
    console.log(`\n${id}（${e.label}）${e.enabled === false ? '【停用】' : ''}`);
    console.log(`  client_id：${e.clientId}　secret 設定於 ${fmt(e.secretSetAt)}`);
    console.log(`  授權後可回到：${(e.redirectUris || []).join('、') || '—'}${e.anyHttpsRedirect ? '、任何 https 網址' : ''}`);
    console.log(`  簽章鑰匙：${(e.sigKeys || []).filter((k) => !k.revoked).map((k) => k.keyid).join('、') || '—'}　一定要簽章：${e.requireSignature === true ? '是（第二階段）' : '否'}　來源限制：${(e.allowIps || []).join('、') || '不限'}`);
    console.log(`  OAuth 權杖：${live} 條有效　固定權杖：${(e.staticTokens || []).filter((s) => !s.revoked).length} 把　第一次連線：${fmt(e.firstSeenAt)}　檔案權限：${e.fileAccess}`);
  }
  if (!Object.keys(c.clients).length) console.log('還沒有 client。');
}

if (cmd === 'status') status();
else if (cmd === 'on' || cmd === 'off') { c.enabled = cmd === 'on'; save(); console.log(cmd === 'on' ? '總開關打開了。' : '總開關關了：所有外部 agent 都停，還在跑的工作 15 秒內取消。'); }
else if (cmd === 'add') {
  if (!out && !show) give('', '');
  const uris = [...CLAUDE_CALLBACKS, ...(loopback ? ['loopback'] : [])];
  const secret = addClient(c, a1, { label: rest.join(' ') || a1, redirectUris: uris, anyHttpsRedirect: anyHttps });
  save();
  console.log(`已新增 ${a1}，client_id：${c.clients[a1].clientId}`);
  give(`${a1}_client_secret`, secret);
}
else if (cmd === 'secret') { need(a1); if (!out && !show) give('', ''); const s = rotateSecret(c, a1); save(); give(`${a1}_client_secret`, s); }
else if (cmd === 'static') { need(a1); if (!out && !show) give('', ''); const t = addStaticToken(c, a1, rest.join(' '), { days }); save(); give(`${a1}_static_token`, t); }
else if (cmd === 'static-revoke') {
  const e = need(a1); let n = 0;
  for (const s of e.staticTokens || []) if (!s.revoked && (rest[0] === 'all' || s.id === rest[0])) { s.revoked = true; s.revokedAt = new Date().toISOString(); n++; }
  save(); console.log(`撤銷了 ${n} 把固定權杖。`);
}
else if (cmd === 'revoke') { need(a1); console.log(`撤銷了 ${tokens.revokeClient(a1, '使用者撤銷')} 條 OAuth 權杖，對方要重新授權。`); }
else if (cmd === 'disable' || cmd === 'enable') {
  const e = need(a1); e.enabled = cmd === 'enable'; save();
  if (cmd === 'disable') console.log(`${a1} 停用了，撤銷 ${tokens.revokeClient(a1, '停用')} 條 OAuth 權杖（固定權杖在停用期間也不能用）。`); else console.log(`${a1} 重新啟用了（之前撤銷的權杖不會復活，要重新授權）。`);
}
else if (cmd === 'tokens') {
  for (const f of tokens.list(a1)) console.log(`${f.id}　${f.client}　建立 ${fmt(f.createdAt)}　最近使用 ${fmt(f.lastSeenAt)}　${f.revoked ? '已撤銷（' + (f.revokedWhy || '') + '）' : '有效'}　國家 ${(f.countries || []).join(',') || '—'}　網路 ${(f.nets || []).join(',') || '—'}`);
  for (const [id, e] of Object.entries(c.clients)) if (!a1 || a1 === id) for (const s of e.staticTokens || []) console.log(`固定 ${s.id}　${id}　建立 ${fmt(s.createdAt)}　最近使用 ${fmt(s.lastSeenAt)}　${s.revoked ? '已撤銷' : '有效'}　${s.note || ''}`);
}
else if (cmd === 'redirect') {
  const e = need(a1); const [op, v] = rest;
  if (op === 'add' && v) e.redirectUris = [...new Set([...(e.redirectUris || []), v])];
  else if (op === 'remove' && v) e.redirectUris = (e.redirectUris || []).filter((x) => x !== v);
  else if (op === 'any-https') e.anyHttpsRedirect = v === 'on';
  else if (op === 'loopback') e.redirectUris = v === 'on' ? [...new Set([...(e.redirectUris || []), 'loopback'])] : (e.redirectUris || []).filter((x) => x !== 'loopback');
  if (op && op !== 'list') save();
  console.log(`${a1} 授權後可回到：${(e.redirectUris || []).join('、')}${e.anyHttpsRedirect ? '、任何 https 網址' : ''}`);
}
else if (cmd === 'files') {
  const e = need(a1);
  if (rest[0] === 'c-drive' || rest[0] === 'off') { e.fileAccess = rest[0]; save(); }
  console.log(`${a1} 檔案權限：${e.fileAccess}（不准碰的清單 ${(e.fileDeny || []).length} 項，只能讀的 ${(e.fileReadOnly || []).length} 項，細項直接看 mcp.json）`);
}
else if (cmd === 'events') {
  let lines = []; try { lines = fs.readFileSync(path.join(dir, 'mcp-events.log'), 'utf8').trim().split('\n'); } catch {}
  for (const l of lines.slice(-(Number(a1) || 20))) console.log(l);
}
else if (cmd === 'key') {
  const e = need(a1); const [op, kid, pemFile] = rest;
  if (op === 'add') { const k = addSigKey(c, a1, kid, fs.readFileSync(pemFile, 'utf8')); save(); console.log(`已登記 ${k.keyid}（${k.alg}）`); }
  else if (op === 'revoke') { let n = 0; for (const k of e.sigKeys || []) if (k.keyid === kid && !k.revoked) { k.revoked = true; k.revokedAt = new Date().toISOString(); n++; } save(); console.log(`撤銷了 ${n} 把鑰匙。`); }
  for (const k of e.sigKeys || []) console.log(`${k.keyid}　${k.alg}　登記 ${fmt(k.addedAt)}　${k.revoked ? '已撤銷' : '有效'}`);
  if (!(e.sigKeys || []).length) console.log('沒有登記簽章鑰匙。');
}
else if (cmd === 'require-sig') {
  const e = need(a1);
  if (rest[0] === 'on' && !(e.sigKeys || []).some((k) => !k.revoked)) { console.log('這個 client 還沒有有效的簽章鑰匙，打開會讓它完全連不進來；先用 key add 登記。'); process.exit(1); }
  if (rest[0] === 'on' || rest[0] === 'off') { e.requireSignature = rest[0] === 'on'; save(); }
  console.log(`${a1} 一定要簽章：${e.requireSignature === true ? '是（第二階段：沒有有效簽章一律拒絕）' : '否（第一階段：有帶就驗，沒帶放行但記錄）'}`);
}
else if (cmd === 'allow-ip') {
  const e = need(a1); const [op, ...nets] = rest;
  if (op === 'off') { delete e.allowIps; save(); }
  else if (op === 'set') {
    const list = nets.map((x) => normEntry(x));
    if (!list.length || list.some((x) => !x)) { console.log('網段格式不對：' + nets.join(' ')); process.exit(1); }
    e.allowIps = list; e.allowIpsSetAt = new Date().toISOString(); save();
  }
  console.log(`${a1} 來源限制：${(e.allowIps || []).join('、') || '不限'}`);
}
else if (cmd === 'expiry') {
  for (const [id, e] of Object.entries(c.clients)) {
    if (e.enabled === false) continue;
    console.log(`${id}：client secret（不會過期，設定於 ${fmt(e.secretSetAt)}）`);
    for (const s of e.staticTokens || []) if (!s.revoked) console.log(`${id}：固定權杖 ${s.id}　${s.expiresAt ? '到期 ' + fmt(s.expiresAt) : '不會過期'}　建立 ${fmt(s.createdAt)}`);
  }
  console.log('OAuth：access token 1 小時、refresh token 30 天且每用一次就換新的（都會過期）。');
}
else { console.log('用法見檔案開頭的說明。'); process.exit(1); }
