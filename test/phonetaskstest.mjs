// 手機 App 的背景工作清單（node test/phonetaskstest.mjs）：要簽章才看得到、清單排序、單一件的完整結果、另一台的工作、即時推送。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { Phone, authHeader } from '../phone.mjs';
import { Tasks, phoneStep, phoneStepLabel } from '../tasks.mjs';
import { taskBoard, watchTasks } from '../phone-tasks.mjs';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('通過  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-phonetasks-'));

// 假的背景工作者：外面呼叫 step()/finish() 推進。
class FakeWorker extends EventEmitter {
  start() {} send() {} stop() {} async interrupt() {}
}
const workers = [];
const tasks = new Tasks({ makeWorker: () => { const w = new FakeWorker(); workers.push(w); return w; } });

// 假的另一台（只用到 state.sent、o.peerName、online()、sentTask()、on('result')）。
const peer = Object.assign(new EventEmitter(), {
  o: { peerName: 'Mac' }, online: () => true,
  state: { sent: [{ n: 1, id: 'x', title: '在 Mac 建置 App', status: 'done', started: Date.now() - 600000, ended: Date.now() - 300000, result: 'IPA 做好了', error: '' }] },
  sentTask(n) { return this.state.sent.find((s) => s.n === n) || null; },
});

const board = taskBoard({ tasks, peer: () => peer, name: 'Windows' });
const phone = new Phone({ dir: root, name: 'Windows', port: 0, publicUrl: 'https://example.test', routes: board.routes });
await phone.start();
watchTasks({ board, phone, tasks, peer: () => peer, wait: 50 });

function makePhone() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, raw: Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url'), id: '' };
}
async function get(dev, url) {
  const h = dev ? { 'jarvis-auth': authHeader(dev.id, dev.privateKey, 'GET', url, '') } : {};
  const r = await fetch(`http://127.0.0.1:${phone.port}${url}`, { headers: h });
  return { status: r.status, body: await r.json() };
}
const dev = makePhone();
{
  const { code } = phone.newPairing();
  const r = await fetch(`http://127.0.0.1:${phone.port}/phone/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: '測試手機', key: dev.raw }) });
  dev.id = (await r.json()).deviceId;
}

await t('沒有簽章、亂簽都看不到', async () => {
  assert.equal((await get(null, '/phone/tasks')).status, 401);
  const other = makePhone(); other.id = 'nope-nope-nope';
  assert.equal((await get(other, '/phone/tasks')).status, 401);
  assert.equal((await get(null, '/phone/tasks/t1')).status, 401);
});

const a = tasks.start('整理會議記錄', '把昨天的會議記錄整理好');
const b = tasks.start('查天氣', '查明天天氣');
workers[1].emit('tool', 'Read', { file_path: 'C:\\x\\notes.md' });
workers[1].emit('tool', 'Bash', { description: '列出檔案' });
workers[1].emit('tool', 'Bash', { command: 'until grep -q x log; do sleep 1; done', description: 'Block until walk makes progress' });
workers[0].emit('done', { ok: true, result: '整理好了，放在文件資料夾' });

await t('清單：進行中的在最上面、附最近步驟、另一台的工作也列出來', async () => {
  const r = await get(dev, '/phone/tasks');
  assert.equal(r.status, 200);
  assert.equal(r.body.running, 1);
  assert.equal(r.body.computer, 'Windows');
  assert.deepEqual(r.body.peer, { name: 'Mac', online: true });
  assert.deepEqual(r.body.tasks.map((x) => x.key), ['t' + b.id, 't' + a.id, 'p1']);
  const run = r.body.tasks[0];
  assert.equal(run.status, 'running');
  assert.equal(run.statusText, '進行中');
  assert.deepEqual(run.steps.map((s) => s.label), ['讀檔案', '執行指令：列出檔案', '執行指令']);
  assert.equal(r.body.tasks[1].statusText, '完成');
  assert.equal(r.body.tasks[1].result, undefined, '清單不帶完整結果');
  assert.equal(r.body.tasks[2].where, 'peer');
  assert.equal(r.body.tasks[2].seconds, 300);
});

await t('單一件：完整步驟和結果', async () => {
  for (let i = 0; i < 10; i++) workers[1].emit('tool', 'Grep', { pattern: 'p' + i });
  const r = await get(dev, '/phone/tasks/t' + b.id);
  assert.equal(r.status, 200);
  assert.equal(r.body.task.steps.length, 13, '比大腦看的 5 步多');
  assert.equal(r.body.task.instructions, '查明天天氣');
  const done = await get(dev, '/phone/tasks/t' + a.id);
  assert.equal(done.body.task.result, '整理好了，放在文件資料夾');
  const p = await get(dev, '/phone/tasks/p1');
  assert.equal(p.body.task.result, 'IPA 做好了');
  assert.equal((await get(dev, '/phone/tasks/t999')).status, 404);
  assert.equal((await get(dev, '/phone/tasks/..%2Fx')).status, 404);
});

await t('即時推送：多一步、做完都會推，兩秒內合成一次', async () => {
  const p = '/phone/live';
  const ws = new WebSocket(`ws://127.0.0.1:${phone.port}${p}`, { headers: { 'jarvis-auth': authHeader(dev.id, dev.privateKey, 'GET', p, '') } });
  const events = [];
  ws.on('message', (d) => events.push(JSON.parse(String(d))));
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  workers[1].emit('tool', 'WebSearch', { query: '天氣' });
  workers[1].emit('tool', 'WebSearch', { query: '降雨' });
  await sleep(200);
  let ev = events.filter((e) => e.type === 'tasks');
  assert.equal(ev.length, 1);
  assert.equal(ev[0].running, 1);
  workers[1].emit('done', { ok: true, result: '明天晴' });
  await sleep(200);
  ev = events.filter((e) => e.type === 'tasks');
  assert.equal(ev.length, 2);
  assert.equal(ev[1].running, 0);
  ws.close();
});

await t('手機的步驟一律簡短中文：英文說明、指令、檔名不丟出去；舊步驟照 label 換', async () => {
  assert.equal(phoneStepLabel('Bash', { description: 'Block until walk makes progress', command: 'sleep 5' }), '執行指令');
  assert.equal(phoneStepLabel('PowerShell', { description: '跑測試' }), '執行指令：跑測試');
  assert.equal(phoneStepLabel('Grep', { pattern: 'urls|links' }), '搜尋');
  assert.equal(phoneStepLabel('WebSearch', { query: 'best AI agents 2026' }), '上網查資料');
  assert.equal(phoneStepLabel('mcp__jarvis__look_at_screen', {}), '看螢幕');
  assert.equal(phoneStepLabel('SomethingNew', {}), '使用工具');
  assert.equal(phoneStep({ label: '執行：Block until walk makes progress' }), '執行指令');
  assert.equal(phoneStep({ label: '讀 phone-review.mjs' }), '讀檔案');
  assert.equal(phoneStep({ label: '改 tasks.mjs' }), '改檔案');
  assert.equal(phoneStep({ label: '讀網頁 https://x.tw' }), '讀網頁');
  assert.equal(phoneStep({ label: '收到新的指示：please also fix the banner' }), '收到新的指示');
  assert.equal(phoneStep({ label: '收到對方回覆，接著做' }), '收到對方回覆，接著做');
  assert.equal(phoneStep({ label: 'TodoWrite' }), '整理步驟');
  assert.equal(phoneStep({ label: 'x', phone: '讀檔案' }), '讀檔案');
});

phone.stop();
console.log(`\n全部 ${passed} 項通過`);
process.exit(0);
