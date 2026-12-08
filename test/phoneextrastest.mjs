// 手機 App 加值功能（node test/phoneextrastest.mjs）：每個新的 API 都要簽章、回覆真的送回原來的流程、推播只推一次。
// 用跟正式一樣的 Phone（phone.mjs）開在隨機埠，模擬一支配對過的手機去打。推播換成假的，不會真的送出去。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Phone, authHeader } from '../phone.mjs';
import { startExtras } from '../phone-extras.mjs';

let passed = 0;
const only = process.argv[2] || '';
const t = async (name, fn) => { if (only && !name.includes(only)) return; await fn(); passed++; console.log('通過  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-extras-'));

// 假的推播：記下每一則，回 200。
const pushes = [];
const fakeApns = {
  env: 'production', bundleId: 'uk.marktsai.jarvis', sessions: {}, token: () => 'jwt',
  conn: () => ({ request: (h) => {
    const req = new EventEmitter();
    req.setTimeout = () => {}; req.close = () => {};
    req.end = (b) => { pushes.push({ headers: h, payload: JSON.parse(b) }); setImmediate(() => { req.emit('response', { ':status': 200 }); req.emit('end'); }); };
    return req;
  } }),
};

let extras;
const phone = new Phone({ dir: root, name: 'Windows', port: 0, publicUrl: 'https://example.test', routes: (...a) => extras.routes(...a) });
await phone.start();

function makePhone() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, raw: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url'), id: '' };
}
async function call(dev, method, url, body) {
  const b = body === undefined ? '' : JSON.stringify(body);
  const h = { 'content-type': 'application/json' };
  if (dev) h['jarvis-auth'] = authHeader(dev.id, dev.privateKey, method, url, b);
  const r = await fetch(`http://127.0.0.1:${phone.port}${url}`, { method, headers: h, body: method === 'GET' ? undefined : b });
  return { status: r.status, body: await r.json() };
}
const dev = makePhone();
{
  const { code } = phone.newPairing();
  const r = await fetch(`http://127.0.0.1:${phone.port}/phone/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: '測試手機', key: dev.raw }) });
  dev.id = (await r.json()).deviceId;
  phone.devices.get(dev.id).apnsToken = 'ab'.repeat(32);
}

// 假的專案巡檢：只用到 on('report')、list、read、state、pending、flush、cfg、host、paused、now。
const patrol = Object.assign(new EventEmitter(), {
  cfg: { lookbackHours: 24 }, state: { sessions: { s1: { key: 'u1|end|1' } } }, pending: [], flushed: 0,
  now: Date.now, paused: () => false, host: { canAct: () => '' },
  list: () => [{ id: 's1', title: '口譯筆記', transcript: 'x.jsonl' }],
  read: () => ({ mtimeMs: 123 }),
  flush: async function () { this.flushed++; },
});

extras = startExtras({ phone, apns: () => fakeApns, dataDir: root, name: 'Windows', log: () => {} });
extras.attachPatrol(patrol);

// ── A. 待你決定收件匣 ─────────────────────────────────────────────
await t('A 沒有簽章、亂簽、沒配對的都看不到收件匣，也回覆不了', async () => {
  assert.equal((await call(null, 'GET', '/phone/inbox')).status, 401);
  const other = makePhone(); other.id = 'nope-nope-nope';
  assert.equal((await call(other, 'GET', '/phone/inbox')).status, 401);
  assert.equal((await call(null, 'POST', '/phone/inbox/aaaaaaaaaaaa/reply', { action: 'yes' })).status, 401);
});

await t('A 確認：同意會送回原來的流程、從待決定移掉、只推播一次', async () => {
  pushes.length = 0;
  let got = null;
  const done = extras.consent({ question: '要刪除 old.log 嗎？', detail: 'Remove-Item old.log', source: 'task', what: '背景工作「整理磁碟」要做的' }, (a) => { got = a; });
  await sleep(20);
  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].headers['apns-push-type'], 'alert');
  assert.equal(pushes[0].payload.kind, 'inbox');
  assert.match(pushes[0].payload.aps.alert.title, /待你決定：要刪除 old\.log 嗎/);
  const l = await call(dev, 'GET', '/phone/inbox');
  assert.equal(l.status, 200);
  assert.equal(l.body.open, 1);
  const x = l.body.items[0];
  assert.equal(x.statusText, '等你決定');
  assert.equal(x.source, '背景工作');
  assert.match(x.background, /整理磁碟.*Remove-Item old\.log/);
  const r = await call(dev, 'POST', `/phone/inbox/${x.id}/reply`, { action: 'yes' });
  assert.equal(r.status, 200);
  assert.deepEqual(got, { yes: true, text: '', action: 'yes' });
  assert.equal((await call(dev, 'GET', '/phone/inbox')).body.open, 0);
  assert.equal((await call(dev, 'POST', `/phone/inbox/${x.id}/reply`, { action: 'no' })).status, 409, '回覆過的不能再回');
  assert.equal(done(), false, '已經回覆的，原本流程結束時不用再移');
});

await t('A 確認：不同意、回一句話（看得出同意就算同意）', async () => {
  const answers = [];
  extras.consent({ question: '要推送到 GitHub 嗎？' }, (a) => answers.push(a));
  extras.consent({ question: '要寄信給客戶嗎？' }, (a) => answers.push(a));
  extras.consent({ question: '要刪掉暫存資料夾嗎？' }, (a) => answers.push(a));
  const items = (await call(dev, 'GET', '/phone/inbox')).body.items.filter((i) => i.status === 'open');
  const by = (q) => items.find((i) => i.title.includes(q)).id;
  assert.equal((await call(dev, 'POST', `/phone/inbox/${by('GitHub')}/reply`, { action: 'no' })).status, 200);
  assert.equal((await call(dev, 'POST', `/phone/inbox/${by('寄信')}/reply`, { action: 'text', text: '先不要，等我看過內容' })).status, 200);
  assert.equal((await call(dev, 'POST', `/phone/inbox/${by('暫存')}/reply`, { action: 'text', text: '可以，刪吧' })).status, 200);
  assert.deepEqual(answers.map((a) => [a.yes, a.text]), [[false, ''], [false, '先不要，等我看過內容'], [true, '可以，刪吧']]);
  assert.equal((await call(dev, 'POST', `/phone/inbox/${by('GitHub')}/reply`, { action: 'text', text: '' })).status, 409);
});

await t('A 確認：原本的流程自己結束（電腦前回答了）就從待決定移掉，回覆會說已經結束', async () => {
  const done = extras.consent({ question: '要關掉那個視窗嗎？' }, () => { throw new Error('不該被呼叫'); });
  const id = (await call(dev, 'GET', '/phone/inbox')).body.items.find((i) => i.title.includes('視窗')).id;
  assert.equal(done('你在電腦前回答了'), true);
  const r = await call(dev, 'POST', `/phone/inbox/${id}/reply`, { action: 'yes' });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /電腦前回答了/);
  assert.equal((await call(dev, 'POST', '/phone/inbox/000000000000/reply', { action: 'yes' })).status, 404);
  assert.equal((await call(dev, 'POST', `/phone/inbox/${id}/reply`, { action: 'maybe' })).status, 409);
});

await t('A 專案巡檢：要你決定的事進收件匣、同一件只推一次、回覆排給那個對話、對話往下走了就移掉', async () => {
  pushes.length = 0;
  const report = { rows: [{ id: 's1', kind: 'ask_user' }], asks: [{ id: 's1', title: '口譯筆記', question: '要不要把新版合回主線？' }] };
  patrol.emit('report', report);
  patrol.emit('report', report);           // 下一輪還是一樣的問題
  await sleep(20);
  assert.equal(pushes.length, 1, '同一件只推一次');
  const x = (await call(dev, 'GET', '/phone/inbox')).body.items.find((i) => i.kind === 'patrol');
  assert.match(x.background, /口譯筆記/);
  assert.equal(x.source, '專案巡檢');
  const r = await call(dev, 'POST', `/phone/inbox/${x.id}/reply`, { action: 'text', text: '先合到測試分支就好' });
  assert.equal(r.status, 200);
  assert.match(r.body.message, /口譯筆記/);
  assert.equal(patrol.pending.length, 1);
  assert.equal(patrol.pending[0].s.id, 's1');
  assert.match(patrol.pending[0].v.message, /先合到測試分支就好/);
  assert.equal(patrol.pending[0].key, 'u1|end|1');
  await sleep(1100);
  assert.equal(patrol.flushed, 1);
  // 新的一件，之後對話往下走了 → 移掉
  patrol.emit('report', { rows: [{ id: 's1', kind: 'ask_user' }], asks: [{ id: 's1', title: '口譯筆記', question: '測試機要不要升級到新版本？' }] });
  assert.equal((await call(dev, 'GET', '/phone/inbox')).body.open, 1);
  patrol.emit('report', { rows: [{ id: 's1', kind: 'running' }], asks: [] });
  assert.equal((await call(dev, 'GET', '/phone/inbox')).body.open, 0);
});

await t('A 重開之後：接不回去的確認標成失效，巡檢的留著', async () => {
  extras.consent({ question: '重開前留下的確認' }, () => {});
  patrol.emit('report', { rows: [{ id: 's2', kind: 'ask_user' }], asks: [{ id: 's2', title: '另一個專案', question: '要不要換資料庫？' }] });
  const again = startExtras({ phone, apns: () => fakeApns, dataDir: root, name: 'Windows' });
  again.attachPatrol(patrol);
  again.ready();
  const l = again.inbox.list();
  assert.equal(l.items.find((i) => i.title === '重開前留下的確認').status, 'expired');
  assert.equal(l.items.find((i) => i.title === '要不要換資料庫？').status, 'open');
});

// ── 結束 ─────────────────────────────────────────────────────────
phone.stop();
extras.stop?.();
console.log(`\n${passed} 項通過`);
process.exit(0);
