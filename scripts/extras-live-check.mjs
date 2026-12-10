// 加值功能實測（node scripts/extras-live-check.mjs）：不動正在跑的 Jarvis，另外開一個手機伺服器（隨機埠、暫存資料夾），
// 用一支模擬手機配對、簽章去打每個新的 API；推播用這台電腦真的金鑰，送到已配對的 iPhone，標題一律加「【測試】」。
// 主機狀態真的去看 DGX（只讀）和網站；晨間簡報讀真的夜班紀錄。遠端看螢幕要 Electron，這裡不測（見 extras-screen-check.mjs）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Phone, authHeader } from '../phone.mjs';
import { Apns, resolveApnsConfig } from '../apns.mjs';
import { startExtras } from '../phone-extras.mjs';
import { Tasks } from '../tasks.mjs';
import { Planner } from '../planner.mjs';
import { nightConfig } from '../nightshift.mjs';

const home = process.env.JARVIS_DATA_DIR || path.join(os.homedir(), '.jarvis');
const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-live-check-'));
fs.mkdirSync(path.join(dir, 'phone'), { recursive: true });
fs.copyFileSync(path.join(home, 'phone', 'devices.json'), path.join(dir, 'phone', 'devices.json'));   // 已配對的 iPhone 和推播權杖
const out = [];
const say = (s) => { out.push(s); console.log(s); };

// 真的推播金鑰；送出前把標題加上「【測試】」。
const r = resolveApnsConfig(cfg.phone?.apns || {}, [path.join(home, 'phone'), home]);
if (r.missing) { console.log('推播金鑰缺：' + r.missing); process.exit(1); }
const real = new Apns({ ...r, log: (s) => say('APNs：' + s) });
const realConn = real.conn.bind(real);
real.conn = (env) => {
  const c = realConn(env);
  return { request: (h) => {
    const q = c.request(h);
    const end = q.end.bind(q);
    q.end = (b) => {
      try { const j = JSON.parse(b); if (j.aps?.alert?.title) j.aps.alert.title = '【測試】' + j.aps.alert.title; if (j.aps?.alert?.body) j.aps.alert.body += '（這是測試）'; b = JSON.stringify(j); } catch {}
      say(`  → 推播 ${h['apns-push-type']}：${(() => { try { const j = JSON.parse(b); return j.aps.alert ? j.aps.alert.title : '（不跳通知）'; } catch { return ''; } })()}`);
      return end(b);
    };
    return q;
  } };
};

class W extends EventEmitter { start() {} send() {} stop() {} async interrupt() {} }
const tasks = new Tasks({ makeWorker: () => new W() });
const planner = new Planner(home, () => {});          // 只讀，不 start
let extras;
const phone = new Phone({ dir, name: 'Windows', port: 0, publicUrl: 'https://example.test', apns: () => real, log: (s) => say('手機伺服器：' + s), routes: (...a) => extras.routes(...a) });
await phone.start();
extras = startExtras({ phone, apns: () => real, dataDir: dir, name: 'Windows', log: (s) => say('加值：' + s), tasks, planner: () => planner, nightCfg: () => nightConfig(cfg),
  glance: { bgGap: 0 } });

// 模擬手機配對
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = publicKey.export({ format: 'jwk' });
const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
const { code } = phone.newPairing();
const pr = await fetch(`http://127.0.0.1:${phone.port}/phone/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: '實測用模擬手機', key: raw }) });
const devId = (await pr.json()).deviceId;
const call = async (method, url, body, signed = true) => {
  const b = body === undefined ? '' : JSON.stringify(body);
  const h = { 'content-type': 'application/json' };
  if (signed) h['jarvis-auth'] = authHeader(devId, privateKey, method, url, b);
  const res = await fetch(`http://127.0.0.1:${phone.port}${url}`, { method, headers: h, body: method === 'GET' ? undefined : b });
  return { status: res.status, body: await res.json() };
};
const sleep = (ms) => new Promise((x) => setTimeout(x, ms));
const iphones = [...phone.devices.values()].filter((d) => d.apnsToken).map((d) => d.name);
say(`有推播權杖的手機：${iphones.join('、') || '沒有'}`);

say('\n== A 待你決定 ==');
say(`沒簽章 → ${(await call('GET', '/phone/inbox', undefined, false)).status}`);
let answered = null;
extras.consent({ question: '要刪除測試用的暫存檔 test.tmp 嗎？', detail: 'Remove-Item test.tmp（實測，不會真的執行）', source: 'task', what: '背景工作「實測」要做的' }, (a) => { answered = a; });
await sleep(1500);
const inbox = await call('GET', '/phone/inbox');
say(`清單 ${inbox.status}，等你決定 ${inbox.body.open} 件：${inbox.body.items[0]?.title}`);
const rep = await call('POST', `/phone/inbox/${inbox.body.items[0].id}/reply`, { action: 'text', text: '先不要，這是測試' });
say(`回一句話 ${rep.status}：${rep.body.message}；原流程拿到：${JSON.stringify(answered)}`);

say('\n== B 晨間簡報 ==');
const bn = await call('POST', '/phone/briefing/now', { push: true });
say(`重做並推播 ${bn.status}：${bn.body.card?.title}｜${bn.body.card?.summary}`);
say(`缺的資料：${(bn.body.card?.missing || []).join('；') || '沒有'}`);
await sleep(1500);

say('\n== C 主機狀態（真的檢查，只讀） ==');
const hs = await call('POST', '/phone/hosts/check', {});
say(`檢查 ${hs.status}：${hs.body.summary?.text}；DGX：${hs.body.owner?.text}`);
for (const x of hs.body.checks || []) say(`  ${x.statusText}　${x.name}：${x.text}`);
await extras.hosts.o.push({ title: '異常：推播測試', body: '主機狀態燈的推播測試，不是真的異常', id: 'test' });
await sleep(1500);

say('\n== F 問 Jarvis ==');
phone.on('message', (m) => setTimeout(() => phone.answer(m, '這是實測的回答。'), 300));
const ask = await call('POST', '/phone/ask', { text: '實測：你好', wait: 5 });
say(`問 ${ask.status}：answered=${ask.body.answered}，回答「${ask.body.reply}」`);

say('\n== E 小工具摘要、背景推播 ==');
const sum = await call('GET', '/phone/summary');
say(`摘要 ${sum.status}：進行中 ${sum.body.running}、待決定 ${sum.body.pending}、主機 ${sum.body.hosts?.text}`);
tasks.start('實測：長時間工作', '測試');
await sleep(800);
say(`即時動態權杖格式檢查：${(await call('POST', '/phone/activity', { kind: 'start-token', token: 'xyz' })).status}（應該是 400）`);

await sleep(2500);
phone.stop();
extras.stop();
tasks.stopAll();
fs.writeFileSync(path.join(dir, 'result.txt'), out.join('\n'));
console.log('\n紀錄：' + path.join(dir, 'result.txt'));
process.exit(0);
