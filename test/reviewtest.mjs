// 手機 App 的待驗收（node test/reviewtest.mjs）：做完的工作自動進清單、純查詢不進、檔案只給登記過的、
// 通過、留言派工、改好變新版本、重開後的狀態、要簽章才看得到。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { Phone, authHeader } from '../phone.mjs';
import { Tasks } from '../tasks.mjs';
import { Reviews, watchReviews, fileProblem, commitsIn, branchesIn, linksIn, pathsIn, plainSummary, looksQueryOnly, parseSummary, summaryPrompt } from '../phone-review.mjs';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('通過  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = await fn(); if (v) return v; await sleep(20); } throw new Error('等不到'); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-review-'));
const dataDir = path.join(root, 'data');
const work = path.join(root, 'work');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(work, { recursive: true });

class FakeWorker extends EventEmitter { busy = false; start() {} send(x) { this.sent = (this.sent || []).concat(x); } stop() {} async interrupt() {} }
const workers = [];
const tasks = new Tasks({ makeWorker: () => { const w = new FakeWorker(); workers.push(w); return w; } });

// 模型摘要：照標題決定回什麼（查詢 → review:false；「壞掉」→ 丟錯）
const summarize = async (task) => {
  if (/壞掉/.test(task.title)) throw new Error('模型不在');
  if (/查/.test(task.title)) return { summary: '只是查了狀態。', review: false };
  return { summary: `白話摘要：${task.title}做好了，可以用。`, review: true };
};
const started = [];
const reviews = new Reviews({ dir: dataDir, home: root, protectDirs: [dataDir], summarize, log: () => {},
  startFix: ({ title, instructions }) => { const x = tasks.start(title, instructions); started.push(x); return x; },
  tellFix: (id, text) => tasks.tell(id, text),
  push: (x, why) => pushes.push([x.id, why]) });
const pushes = [];
tasks.on('finished', (x) => { reviews.onFinished(x); });

// 跑一件假的背景工作：tools 是 [名稱, 參數]，最後回 result
async function run(title, instructions, tools, result, ok = true) {
  const x = tasks.start(title, instructions);
  const w = workers[workers.length - 1];
  for (const [n, i] of tools) w.emit('tool', n, i);
  w.emit('done', ok ? { ok: true, result } : { ok: false, error: '出錯了', result });
  return x;
}
const itemOfTask = (title) => until(() => reviews.items.find((i) => i.title === title));

// 手機
function makePhone() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  return { privateKey, raw, id: '' };
}
const routes = reviews.routes();
const phone = new Phone({ dir: path.join(root, 'phone'), name: 'Windows', port: 0, publicUrl: 'https://example.test', routes: (...a) => routes(...a) });
async function req(dev, method, url, body) {
  const b = body === undefined ? '' : JSON.stringify(body);
  const h = {};
  if (dev) h['jarvis-auth'] = authHeader(dev.id, dev.privateKey, method, url, b);
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${phone.port}${url}`, { method, headers: h, body: method === 'GET' ? undefined : b });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, body: ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()), headers: r.headers };
}

await phone.start();
await until(() => phone.port);
const dev = makePhone();
{ const { code } = phone.newPairing(); const r = await req(null, 'POST', '/phone/pair', { code, name: 'iPhone', key: dev.raw }); dev.id = r.body.deviceId; }
const stranger = makePhone(); stranger.id = 'nobody';

const report = path.join(work, '報告.docx');
const script = path.join(work, 'make.py');
const pic = path.join(work, 'chart.png');
const secret = path.join(work, '.env');
const sshDir = path.join(root, '.ssh'); fs.mkdirSync(sshDir);
const sshKey = path.join(sshDir, 'notes.txt');
const jarvisCfg = path.join(dataDir, 'config.json');
const lineFile = path.join(dataDir, 'line-files', 'a.pdf');
fs.mkdirSync(path.dirname(lineFile), { recursive: true });
for (const [f, c] of [[report, 'DOCX'], [script, 'print(1)'], [pic, 'PNG'], [secret, 'KEY=1'], [sshKey, 'k'], [jarvisCfg, '{}'], [lineFile, 'PDF']]) fs.writeFileSync(f, c);

await t('工具函式：commit、分支、網址、路徑、純查詢判斷、摘要', async () => {
  assert.deepEqual(commitsIn('已 commit a1b2c3d，推到 origin\n日期 20261212 不算\ncommit 9f8e7d6c5b'), ['a1b2c3d', '9f8e7d6c5b']);
  assert.deepEqual(commitsIn('版本 deadbeef 沒說 commit 的行不算'), []);
  assert.deepEqual(branchesIn('分支 feature/review-list 已推上；branch: fix/x'), ['feature/review-list', 'fix/x']);
  assert.deepEqual(linksIn('看 https://example.com/a?b=1。還有 https://x.test/）'), ['https://example.com/a?b=1', 'https://x.test/']);
  assert.ok(pathsIn(`檔案在 ${report}，另一個 ~/out/x.pdf。`, root).some((p) => p === report));
  assert.ok(pathsIn('~/out/x.pdf', root)[0].endsWith(path.join('out', 'x.pdf')));
  assert.equal(looksQueryOnly({ title: '查 DGX 狀態', instructions: '看一下現在的狀態', steps: [], files: [] }, { files: [], commits: [] }), true);
  assert.equal(looksQueryOnly({ title: '查完寫報告', instructions: '查狀態然後寫報告', steps: [], files: [] }, { files: [], commits: [] }), false);
  assert.equal(looksQueryOnly({ title: '查', instructions: '查', steps: [{ label: '改 a.md' }], files: [] }, { files: [], commits: [] }), false);
  assert.equal(plainSummary('## 結果\n**做好了**。可以用了。\n```\ncode\n```\n還差簽名。'), '結果 做好了。可以用了。 還差簽名。');
  assert.deepEqual(parseSummary('好的 {"queryOnly": true, "summary": "查了"}'), { summary: '查了', review: false });
  assert.equal(parseSummary('沒有 JSON'), null);
  assert.match(summaryPrompt({ title: 'T', instructions: 'I', result: 'R' }, { files: [], commits: [] }), /queryOnly/);
});

await t('檔案檢查：密鑰檔、.ssh、Jarvis 設定擋下，工作資料夾和一般檔案可以', async () => {
  assert.equal(fileProblem(report, { protectDirs: [dataDir] }), '');
  assert.match(fileProblem(secret, { protectDirs: [dataDir] }), /密鑰/);
  assert.match(fileProblem(sshKey, { protectDirs: [dataDir] }), /密鑰/);
  assert.match(fileProblem(jarvisCfg, { protectDirs: [dataDir] }), /Jarvis/);
  assert.equal(fileProblem(lineFile, { protectDirs: [dataDir] }), '');
  assert.match(fileProblem(path.join(work, 'nope.txt')), /不在/);
  assert.match(fileProblem('relative.txt'), /完整路徑/);
  assert.match(fileProblem(work), /不是檔案/);
});

let item;
await t('做完的工作自動進待驗收：摘要、來源、檔案（寫過的＋結果提到的），密鑰檔不收', async () => {
  const x = await run('整理季報', '幫我寫季報', [['Write', { file_path: report }], ['Edit', { file_path: script }], ['Write', { file_path: secret }], ['Bash', { command: `python make.py --out "${pic}"` }]],
    `季報做好了，檔案在 ${report}。已 commit a1b2c3d4 推到分支 feature/q4。預覽 https://example.com/q4 。設定檔 ${jarvisCfg}`);
  item = await itemOfTask('整理季報');
  assert.equal(item.status, 'pending');
  assert.equal(item.source, '背景工作');
  const v = item.versions[0];
  assert.equal(v.taskId, x.id);
  assert.equal(v.summary, '白話摘要：整理季報做好了，可以用。');
  const names = v.files.map((f) => f.name);
  assert.deepEqual(names, ['報告.docx', 'chart.png', 'make.py']);       // 成果檔排前面；.env 和 Jarvis 設定不收
  assert.deepEqual(v.commits, ['a1b2c3d4']);
  assert.deepEqual(v.branches, ['feature/q4']);
  assert.deepEqual(v.links, ['https://example.com/q4']);
  assert.deepEqual(pushes.at(-1), [item.id, 'new']);
});

await t('純查詢（模型和規則都說是）不進清單；沒做完的不進；判斷不了的（模型出錯）放進來', async () => {
  const before = reviews.items.length;
  await run('查 DGX 狀態', '看一下 DGX 現在的狀態', [['Bash', { command: 'nvidia-smi' }]], '一切正常。');
  await run('寫文件但失敗', '寫一份文件', [], '做到一半', false);
  await sleep(50);
  assert.equal(reviews.items.length, before);
  await run('壞掉的摘要', '整理一下資料夾的說明', [], '## 好了\n已經整理完成。說明放在資料夾裡。');
  const y = await itemOfTask('壞掉的摘要');
  assert.equal(y.versions[0].summary, '好了 已經整理完成。說明放在資料夾裡。');
});

await t('外部 agent 交辦的：來源寫 agent 的名字', async () => {
  const x = tasks.start('Duet 的工作', '做一份簡報');
  x.astro = true; x.client = { label: 'Claude Duet' };
  workers.at(-1).emit('done', { ok: true, result: '簡報做好了。' });
  const y = await itemOfTask('Duet 的工作');
  assert.equal(y.source, 'Claude Duet');
});

await t('API：要簽章才看得到；清單有數量；詳情有完整結果', async () => {
  assert.equal((await req(null, 'GET', '/phone/reviews')).status, 401);
  assert.equal((await req(stranger, 'GET', '/phone/reviews')).status, 401);
  const l = await req(dev, 'GET', '/phone/reviews');
  assert.equal(l.status, 200);
  assert.equal(l.body.pending, 3);
  assert.equal(l.body.items[0].statusText, '待驗收');
  assert.ok(!('result' in l.body.items[0]));
  const d = await req(dev, 'GET', `/phone/reviews/${item.id}`);
  assert.equal(d.status, 200);
  assert.match(d.body.item.versions[0].result, /季報做好了/);
  assert.equal(d.body.item.versions[0].files[0].ok, true);
  assert.ok(!JSON.stringify(d.body).includes(work), '不把電腦上的路徑給手機');
  assert.equal((await req(dev, 'GET', '/phone/reviews/000000000000')).status, 404);
});

await t('檔案：登記過的拿得到；別的編號、亂塞路徑、換成捷徑都拿不到', async () => {
  const f = item.versions[0].files[0];
  const r = await req(dev, 'GET', `/phone/reviews/${item.id}/files/${f.fid}`);
  assert.equal(r.status, 200);
  assert.equal(r.body.toString(), 'DOCX');
  assert.match(r.headers.get('content-disposition'), /filename\*=UTF-8''%E5%A0%B1%E5%91%8A\.docx/);
  assert.equal((await req(null, 'GET', `/phone/reviews/${item.id}/files/${f.fid}`)).status, 401);
  assert.equal((await req(dev, 'GET', `/phone/reviews/${item.id}/files/abcdefabcdef`)).status, 404);
  assert.equal((await req(dev, 'GET', `/phone/reviews/${item.id}/files/..%2F..%2Fconfig.json`)).status, 404);
  assert.equal((await req(dev, 'GET', `/phone/reviews/${item.id}/files/${encodeURIComponent(jarvisCfg)}`)).status, 404);
  // 登記後被換成指到別處的捷徑：位置變了就不給
  const g = item.versions[0].files.find((x) => x.name === 'chart.png');
  fs.renameSync(pic, pic + '.bak');
  let linked = true;
  try { fs.symlinkSync(jarvisCfg, pic); } catch { linked = false; }
  if (linked) {
    assert.equal((await req(dev, 'GET', `/phone/reviews/${item.id}/files/${g.fid}`)).status, 403);
    fs.unlinkSync(pic);
  } else console.log('      （這台不能建捷徑，略過捷徑那一段）');
  fs.renameSync(pic + '.bak', pic);
  assert.equal((await req(dev, 'GET', `/phone/reviews/${item.id}/files/${g.fid}`)).status, 200);
});

await t('留言要修改：開新的背景工作，指示帶原本的完整結果和留言；改好後同一件多一版、回到待驗收', async () => {
  const r = await req(dev, 'POST', `/phone/reviews/${item.id}/comment`, { text: '表格改成橫的，標題加上日期' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.item.status, 'changes');
  assert.equal(r.body.item.statusText, '修改中');
  const fix = started.at(-1);
  assert.equal(fix.title.startsWith('修改：整理季報'), true);
  assert.equal(fix.reviewOf, item.id);
  assert.match(fix.instructions, /表格改成橫的/);
  assert.match(fix.instructions, /季報做好了，檔案在/);       // 上一版的完整結果
  assert.match(fix.instructions, /幫我寫季報/);              // 原本的指示
  assert.match(fix.instructions, /報告\.docx/);
  assert.equal((await req(dev, 'POST', `/phone/reviews/${item.id}/approve`, {})).status, 409);   // 改的時候不能通過
  // 改到一半再補一句：交給同一件工作
  const r2 = await req(dev, 'POST', `/phone/reviews/${item.id}/comment`, { text: '字體也放大' });
  assert.equal(r2.status, 200);
  assert.match(r2.body.message, /補給/);
  assert.equal(started.at(-1), fix);
  const w = workers.at(-1);
  assert.ok(w.sent.some((s) => /字體也放大/.test(s)));
  w.emit('tool', 'Edit', { file_path: report });
  w.emit('done', { ok: true, result: '改好了，表格是橫的，commit b2c3d4e5。' });
  await until(() => item.versions.length === 2);
  assert.equal(item.status, 'pending');
  assert.equal(item.fixing, null);
  assert.equal(item.versions[1].summary, `白話摘要：修改：整理季報做好了，可以用。`);
  assert.deepEqual(item.versions[1].commits, ['b2c3d4e5']);
  assert.equal(item.comments.filter((c) => c.by === 'me').length, 2);
  assert.deepEqual(pushes.at(-1), [item.id, 'fixed']);
});

await t('修改沒做完：回到要修改，留一句說明；再留言會重開一件', async () => {
  await req(dev, 'POST', `/phone/reviews/${item.id}/comment`, { text: '再加一頁摘要' });
  workers.at(-1).emit('done', { ok: false, error: '超時' });
  await until(() => !item.fixing);
  assert.equal(item.status, 'changes');
  assert.match(item.comments.at(-1).text, /沒有做完：超時/);
  assert.equal(item.versions.length, 2);
});

await t('一鍵通過；清單的數量跟著變；即時推 reviews 給手機', async () => {
  const p = '/phone/live';
  const ws = new WebSocket(`ws://127.0.0.1:${phone.port}${p}`, { headers: { 'jarvis-auth': authHeader(dev.id, dev.privateKey, 'GET', p, '') } });
  const events = [];
  ws.on('message', (d) => { try { events.push(JSON.parse(String(d))); } catch {} });
  await new Promise((r) => ws.on('open', r));
  const stop = watchReviews({ reviews, phone });
  await until(() => phone.live.size > 0);
  const r = await req(dev, 'POST', `/phone/reviews/${item.id}/approve`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.item.status, 'approved');
  assert.equal(r.body.item.statusText, '已通過');
  assert.equal(r.body.pending, 2);
  const ev = await until(() => events.find((e) => e.type === 'reviews'));
  assert.equal(ev.pending, 2);
  const l = await req(dev, 'GET', '/phone/reviews');
  assert.equal(l.body.items.at(-1).id, item.id);                    // 通過的排最後
  stop(); ws.close();
});

await t('存檔：重開後還在；重開前正在改的標成中斷', async () => {
  const y = reviews.items.find((i) => i.title === '壞掉的摘要');
  await req(dev, 'POST', `/phone/reviews/${y.id}/comment`, { text: '多寫一點' });
  assert.ok(y.fixing);
  const again = new Reviews({ dir: dataDir, protectDirs: [dataDir] });
  const z = again.get(y.id);
  assert.equal(z.fixing, null);
  assert.match(z.comments.at(-1).text, /重新啟動過/);
  assert.equal(again.get(item.id).status, 'approved');
  // 收尾：把那件修改工作結束
  workers.at(-1).emit('done', { ok: true, result: '好了' });
});

await t('壞的請求：空留言、格式錯、不認得的路徑', async () => {
  const y = reviews.items.find((i) => i.title === 'Duet 的工作');
  assert.equal((await req(dev, 'POST', `/phone/reviews/${y.id}/comment`, { text: '   ' })).status, 400);
  assert.equal((await req(dev, 'GET', '/phone/reviews/abc')).status, 404);
  assert.equal((await req(dev, 'POST', '/phone/reviews/000000000000/approve', {})).status, 404);
});

await phone.stop?.();
console.log(`\n待驗收測試：${passed} 項全部通過`);
process.exit(0);
