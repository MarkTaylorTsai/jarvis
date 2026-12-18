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
import { Reviews, watchReviews, guessGroup, matchGroup, OTHER_GROUP, fileProblem, commitsIn, branchesIn, linksIn, pathsIn, plainSummary, formatSummary, restoreBreaks, normLinks, linkFields, looksQueryOnly, looksMetaOnly, sameTitle, parseSummary, summaryPrompt } from '../phone-review.mjs';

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
  assert.equal(plainSummary('## 結果\n**做好了**。可以用了。\n```\ncode\n```\n還差簽名。'), '結果\n做好了。可以用了。\n\n還差簽名。');
});

await t('摘要排版：保留換行、編號一點一行、長段拆開、舊摘要照結果還原', async () => {
  // 一長段裡夾著編號：每個編號前換行；11.17、5,000、v1.2 這類數字不動
  assert.equal(formatSummary('照順序做： 1. 結帳頁付款（US$11.17/年）→ 跟我說 2. 註冊 Brevo 3. 貼金鑰到 v1.2 設定頁'),
    '照順序做：\n1. 結帳頁付款（US$11.17/年）→ 跟我說\n2. 註冊 Brevo\n3. 貼金鑰到 v1.2 設定頁');
  assert.equal(formatSummary('1. 兩筆各留哪一筆。2. 年菜批發價。3. 免運滿 5,000，要不要改。'), '1. 兩筆各留哪一筆。\n2. 年菜批發價。\n3. 免運滿 5,000，要不要改。');
  // 不是從 1 開始連號的不拆；只有一個編號也不拆
  assert.equal(formatSummary('版本 3. 之後才有，4. 也是'), '版本 3. 之後才有，4. 也是');
  assert.equal(formatSummary('做了 1. 這件。'), '做了 1. 這件。');
  // 原本的換行和空行保留，多的空行併成一個，markdown 符號拿掉
  assert.equal(formatSummary('**完成**了。\n\n\n\n- 第一點\n- 第二點'), '完成了。\n\n・第一點\n・第二點');
  // 一、二、大標前空一行
  assert.equal(formatSummary('兩件事。一、口譯筆記要改 二、台電要決定'), '兩件事。\n\n一、口譯筆記要改\n\n二、台電要決定');
  // 很長又有好幾個箭頭：一步一行
  const arrows = formatSummary('流程：' + '打開設定頁找到寄信帳號那一欄'.repeat(3) + ' → 產生一組新的金鑰並複製 → 貼到系統設定頁的收信密碼欄位 → 按儲存');
  assert.equal(arrows.split('\n').length, 4);
  assert.ok(arrows.split('\n')[1].startsWith('→ '));
  // 超過四句：三句一段
  assert.equal(formatSummary('一。二。三。四。五。'), '一。二。三。\n\n四。五。');
  // 重複跑結果一樣
  const once = formatSummary('照順序做： 1. A 2. B。一。二。三。四。五。');
  assert.equal(formatSummary(once), once);
  // 舊摘要：壓成一行但結果是同一段有換行 → 照結果換行；對不上就不動
  assert.equal(restoreBreaks('做： 1. A → B 2. C 好了。', '做：\n1. A → B\n2. C\n\n好了。'), '做：\n1. A → B\n2. C\n\n好了。');
  assert.equal(restoreBreaks('不一樣的摘要', '完全\n不同'), null);
  assert.equal(restoreBreaks('已經有\n換行', 'x\ny'), null);
  assert.match(summaryPrompt({ title: 'T', instructions: 'I', result: 'R' }, { files: [], commits: [] }), /一點一行[\s\S]*markdown/);
  assert.deepEqual(parseSummary('好的 {"queryOnly": true, "summary": "查了"}'), { summary: '查了', review: false, meta: false, parts: [], topic: '' });
  assert.deepEqual(parseSummary('{"noOutcome": true, "summary": "s", "parts": [{"title": "A", "summary": "a", "files": ["x.md"], "decision": true}, {"summary": "沒標題的不要"}]}'),
    { summary: 's', review: true, meta: true, parts: [{ title: 'A', summary: 'a', files: ['x.md'], decision: true, topic: '' }], topic: '' });
  assert.equal(looksMetaOnly({ title: '整理待驗收清單' }), true);
  assert.equal(looksMetaOnly({ title: '查一下宇祥的進度' }), true);
  assert.equal(looksMetaOnly({ title: '把這段轉交給 Mac 的 Claude' }), true);
  assert.equal(looksMetaOnly({ title: '寫季報' }), false);
  assert.equal(sameTitle('【要你驗收】遠端連線申請表', '遠端連線申請表'), true);
  assert.equal(sameTitle('要你決定：Postiz', 'Postiz'), true);
  assert.equal(sameTitle('A', 'B'), false);
  assert.equal(parseSummary('沒有 JSON'), null);
  assert.match(summaryPrompt({ title: 'T', instructions: 'I', result: 'R' }, { files: [], commits: [] }), /queryOnly[\s\S]*noOutcome[\s\S]*parts/);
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
  assert.deepEqual(v.links, [{ url: 'https://example.com/q4', label: '' }]);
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
  assert.equal(y.versions[0].summary, '好了\n已經整理完成。說明放在資料夾裡。');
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

// ── 本機新增、結案、整理清單不進來、一件拆多件 ──
await t('本機新增：一件一項，附檔檢查過；同 key 或同標題不重複加；密鑰檔、不在的檔案回報附不上', async () => {
  const before = reviews.items.length;
  const r = reviews.add({ key: 'k1', title: '遠端連線申請表 12/9–12/10 補簽核欄', summary: '承辦人填了 MIA，主管填了 Yuan。', result: '詳細內容', source: '背景工作',
    files: [report, secret, path.join(work, '不在.docx'), 'relative.txt'], commits: ['abc1234'], links: ['https://example.com/x'] });
  assert.equal(r.added, true);
  assert.equal(r.item.status, 'pending');
  assert.equal(r.item.kind, 'review');
  assert.deepEqual(r.item.versions[0].files.map((f) => f.name), ['報告.docx']);
  assert.deepEqual(r.missing.map((m) => path.basename(m.path)), ['.env', '不在.docx', 'relative.txt']);
  assert.equal(reviews.add({ key: 'k1', title: '別的標題' }).added, false);
  assert.equal(reviews.add({ title: '【要你驗收】遠端連線申請表 12/9–12/10 補簽核欄' }).added, false);
  const d = reviews.add({ key: 'k2', kind: 'decision', title: 'Postiz 要繼續還是放棄', summary: '選一個。' });
  assert.equal(d.item.title, '要你決定：Postiz 要繼續還是放棄');
  assert.equal(d.item.kind, 'decision');
  assert.equal(reviews.items.length, before + 2);
  assert.throws(() => reviews.add({ title: '  ' }), /沒有標題/);
  const l = await req(dev, 'GET', '/phone/reviews');
  assert.ok(l.body.items.some((x) => x.id === d.item.id && x.kind === 'decision' && x.status === 'pending'));
  const f = r.item.versions[0].files[0];
  assert.equal((await req(dev, 'GET', `/phone/reviews/${r.item.id}/files/${f.fid}`)).status, 200);
});

await t('要你決定的項目：留言就是決定，開工作照決定處理（指示帶背景、守規矩）', async () => {
  const d = reviews.items.find((x) => x.key === 'k2');
  const r = await req(dev, 'POST', `/phone/reviews/${d.id}/comment`, { text: '放棄，改用現成服務' });
  assert.equal(r.status, 200);
  const fix = started.at(-1);
  assert.equal(fix.title, '照決定處理：Postiz 要繼續還是放棄');
  assert.match(fix.instructions, /【決定】\n放棄，改用現成服務/);
  assert.match(fix.instructions, /刪除一律不做/);
  workers.at(-1).emit('done', { ok: true, result: '已改用現成服務的試用帳號。' });
  await until(() => d.versions.length === 2);
  assert.equal(d.status, 'pending');
});

await t('結案：不刪，只是不佔待驗收；不能再通過；清單排最後', async () => {
  const x = reviews.add({ title: '整理待驗收清單（總表）', summary: '13 件的摘要' }).item;
  const n = reviews.counts().pending;
  const r = reviews.close(x.id, '已拆成各自的驗收項目', ['a', 'b']);
  assert.equal(r.ok, true);
  assert.equal(reviews.get(x.id).status, 'closed');
  assert.deepEqual(reviews.get(x.id).replacedBy, ['a', 'b']);
  assert.equal(reviews.counts().pending, n - 1);
  assert.equal(reviews.close(x.id, 'again').already, true);
  assert.equal((await req(dev, 'POST', `/phone/reviews/${x.id}/approve`, {})).status, 409);
  const l = await req(dev, 'GET', '/phone/reviews');
  assert.equal(l.body.items.at(-1).id, x.id);
  assert.equal(l.body.items.at(-1).statusText, '已結案');
  const again = new Reviews({ dir: dataDir, protectDirs: [dataDir] });
  assert.equal(again.get(x.id).status, 'closed');                       // 存檔後還在
});

await t('reviews-inbox：放請求檔就生效（新增、結案、不重複），處理完搬到 done/ 不刪；腳本會等到結果', async () => {
  const inbox = path.join(dataDir, 'phone', 'reviews-inbox');
  fs.mkdirSync(inbox, { recursive: true });
  const target = reviews.add({ title: '舊的總表', summary: '總表' }).item;
  fs.writeFileSync(path.join(inbox, 'a.json'), JSON.stringify({
    add: [{ key: 'batch|1', title: '宇祥 .gitignore 補規則', summary: '補了 7 條。', files: [pic] }, { key: 'batch|2', kind: 'decision', title: 'docker 群組要不要留', summary: '保留或還原。' }, { title: '' }],
    close: [{ id: target.id, why: '被拆開的項目取代', by: 'added' }],
  }));
  fs.writeFileSync(path.join(inbox, 'b.json'), '{壞掉');
  const stop = reviews.watchInbox(50);
  await until(() => fs.readdirSync(inbox).filter((n) => n.endsWith('.json')).length === 0);
  stop();
  const done = fs.readdirSync(path.join(inbox, 'done'));
  assert.equal(done.filter((n) => n.endsWith('.result.json')).length, 2);
  assert.equal(done.filter((n) => !n.endsWith('.result.json')).length, 2);         // 原本的請求檔還在，只是搬走
  const res = JSON.parse(fs.readFileSync(path.join(inbox, 'done', done.find((n) => n.endsWith('-a.result.json'))), 'utf8'));
  assert.equal(res.added.length, 2);
  assert.equal(res.errors.length, 1);
  assert.equal(res.closed[0].id, target.id);
  assert.equal(reviews.get(target.id).status, 'closed');
  assert.equal(reviews.get(target.id).replacedBy.length, 2);
  const bad = JSON.parse(fs.readFileSync(path.join(inbox, 'done', done.find((n) => n.endsWith('-b.result.json'))), 'utf8'));
  assert.match(bad.errors[0], /讀不懂/);
  // 再放一次同樣的：不重複加
  const n = reviews.items.length;
  fs.writeFileSync(path.join(inbox, 'c.json'), JSON.stringify({ add: [{ key: 'batch|1', title: '宇祥 .gitignore 補規則' }] }));
  reviews.importInbox();
  assert.equal(reviews.items.length, n);
  // 腳本：放檔、等結果（這裡用另一個 Reviews 物件當作開著的伺服器）
  const live = new Reviews({ dir: dataDir, home: root, protectDirs: [dataDir] });
  const stop2 = live.watchInbox(100);
  const script = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'scripts', 'review-add.mjs');
  const out = await new Promise((ok, no) => { import('node:child_process').then(({ execFile }) => execFile(process.execPath, [script, '--data', dataDir, '--title', '腳本加的', '--summary', '好了', '--file', report, '--wait', '10'], (e, so, se) => (e ? no(new Error(se || e.message)) : ok(so)))); });
  stop2();
  assert.match(out, /新增：腳本加的（[0-9a-f]{12}，主題 其他，附檔 1 個）/);
  assert.ok(live.items.some((x) => x.title === '腳本加的'));
});

await t('整理清單、查進度、轉交這類沒有成果的工作不進來；有 commit 的還是進來', async () => {
  const before = reviews.items.length;
  await run('整理待驗收清單', '把要我決定和驗收的事整理好放進清單', [], '整理好了 13 項。');
  await run('轉交給 Mac 的 Claude', '把這段話轉過去', [], '已經送出。');
  await sleep(50);
  assert.equal(reviews.items.length, before);
  await run('查一下 LawDesk 進度順便修腳本', '查進度，有錯就修', [], '修好了，commit 0a1b2c3d。');
  await itemOfTask('查一下 LawDesk 進度順便修腳本');
});

await t('一件工作做完好幾件不同的事：拆成好幾件，檔案照模型說的分，要決定的標出來', async () => {
  const doc = path.join(work, '申請表.docx'); fs.writeFileSync(doc, 'D');
  const md = path.join(work, '評估.md'); fs.writeFileSync(md, 'M');
  const multi = new Reviews({ dir: path.join(root, 'multi'), home: root, protectDirs: [dataDir], log: () => {},
    summarize: async () => ({ summary: '做了兩件事。', review: true, parts: [
      { title: '申請表補簽核欄', summary: '填好了 MIA 和 Yuan。', files: ['申請表.docx'] },
      { title: '刪檔評估', summary: '建議做專用刪除工具。', files: ['評估.md'], decision: true }] }) });
  const x = { id: 77, title: '收尾三件事', instructions: '把剩下的做完', status: 'done', started: Date.now() - 1000, ended: Date.now(), result: `好了：${doc}、${md}`, files: [doc, md], steps: [] };
  const out = await multi.onFinished(x);
  assert.equal(out.length, 2);
  assert.deepEqual(multi.items.map((i) => i.title), ['申請表補簽核欄', '要你決定：刪檔評估']);
  assert.deepEqual(multi.items.map((i) => i.kind), ['review', 'decision']);
  assert.deepEqual(multi.items.map((i) => i.versions[0].files.map((f) => f.name)), [['申請表.docx'], ['評估.md']]);
  assert.equal(multi.items[1].versions[0].summary, '建議做專用刪除工具。');
  assert.notEqual(multi.items[0].versions[0].files[0].fid, multi.items[1].versions[0].files[0].fid);
  // 模型只說一件：照舊一件
  const one = new Reviews({ dir: path.join(root, 'one'), home: root, protectDirs: [dataDir], summarize: async () => ({ summary: 's', review: true, parts: [{ title: '只有一件' }] }) });
  const y = await one.onFinished({ ...x, id: 78 });
  assert.equal(y.title, '收尾三件事');
});

await t('主題：關鍵字歸類、模型主題併進現有資料夾、指定的優先', async () => {
  assert.equal(guessGroup({ title: '宇祥：心延價格改成跟原價一模一樣' }), '宇祥水產');
  assert.equal(guessGroup({ title: '【宇祥】出貨日最多只能選兩週內送達' }), '宇祥水產');
  assert.equal(guessGroup({ title: '手機往下滑，上方變薄', key: 'yuxiang-slim-header' }), '宇祥水產');
  assert.equal(guessGroup({ title: 'Astro：下載整合星燈第一批5角色5怪物', source: 'Astro' }), '星燈紀行');
  assert.equal(guessGroup({ title: '口譯筆記資安掃描：GitHub 存檔' }), '口譯筆記（即時翻譯）');
  assert.equal(guessGroup({ title: '本週遠端連線申請表' }), '公司文件與稽核');
  assert.equal(guessGroup({ title: '頻道頭貼換水豚' }), '社群經營');
  assert.equal(guessGroup({ title: 'Claude Duet：每日 Downloads 檢查（唯讀）', source: 'Claude Duet' }), '電腦整理與備份');
  assert.equal(guessGroup({ title: 'Claude Duet：隨便一件事', source: 'Claude Duet' }), 'Claude Duet 交辦');
  assert.equal(guessGroup({ title: '寫一首詩' }), OTHER_GROUP);
  assert.equal(matchGroup('宇祥', ['宇祥水產', '社群經營']), '宇祥水產');
  assert.equal(matchGroup('宇祥 LINE 商城', []), '宇祥水產');
  assert.equal(matchGroup('新案子', ['宇祥水產']), '新案子');
  assert.equal(matchGroup('', ['宇祥水產']), '');
  const gdir = path.join(root, 'groups');
  const g = new Reviews({ dir: gdir, home: root, protectDirs: [dataDir], log: () => {},
    summarize: async (task, a, groups) => ({ summary: 's', review: true, topic: /詩/.test(task.title) ? '寫作練習' : '', parts: [] }) });
  const base = { instructions: 'x', status: 'done', started: Date.now() - 1000, ended: Date.now(), result: '做好了，commit a1b2c3d4。', files: [], steps: [] };
  assert.equal((await g.onFinished({ ...base, id: 1, title: '宇祥：價格更正' })).group, '宇祥水產');
  assert.equal((await g.onFinished({ ...base, id: 2, title: '寫一首詩' })).group, '寫作練習');
  assert.equal((await g.onFinished({ ...base, id: 3, title: '寫第二首詩' })).group, '寫作練習');
  assert.equal((await g.onFinished({ ...base, id: 4, title: '整理表格', topic: '宇祥' })).group, '宇祥水產');
  assert.equal(g.add({ title: '自己指定', group: '台電法律案' }).item.group, '台電法律案');
  assert.equal(g.add({ title: '照關鍵字', summary: 'x' }).item.group, OTHER_GROUP);
  assert.equal(g.add({ title: '頻道縮圖改版' }).item.group, '社群經營');
});

await t('舊資料沒有主題：重開時自動補上，其他欄位不動、不刪任何一件', async () => {
  const odir = path.join(root, 'old');
  fs.mkdirSync(path.join(odir, 'phone'), { recursive: true });
  const v = { n: 1, taskId: 1, at: 1, seconds: 0, summary: 's', result: 'r', files: [], links: [], commits: [], branches: [] };
  const old = [
    { id: 'aaaaaaaaaaa1', key: 'yx-1', kind: 'review', title: '新訂單附可複製的開單明細', source: '宇祥水產', status: 'pending', created: Date.now(), updated: Date.now(), fixing: null, instructions: '', versions: [v], comments: [] },
    { id: 'aaaaaaaaaaa2', key: '', kind: 'review', title: '頻道頭貼換水豚', source: 'LINE 交代的背景工作', status: 'pending', created: Date.now(), updated: Date.now(), fixing: null, instructions: '', versions: [v], comments: [] },
    { id: 'aaaaaaaaaaa3', key: '', kind: 'review', title: '已經結案的', group: '手動放的', source: '背景工作', status: 'closed', created: Date.now(), updated: Date.now(), fixing: null, instructions: '', versions: [v], comments: [] },
  ];
  fs.writeFileSync(path.join(odir, 'phone', 'reviews.json'), JSON.stringify({ items: old }));
  const r = new Reviews({ dir: odir, home: root, protectDirs: [dataDir] });
  assert.deepEqual(r.items.map((x) => x.group), ['宇祥水產', '社群經營', '手動放的']);
  const saved = JSON.parse(fs.readFileSync(path.join(odir, 'phone', 'reviews.json'), 'utf8')).items;
  assert.equal(saved.length, 3);
  assert.deepEqual(saved.map(({ group, ...x }) => x), old.map(({ group, ...x }) => x));
});

await t('清單有主題資料夾；批次通過（勾選、整個資料夾）只過待驗收的成果，要決定的跳過，舊 API 照舊', async () => {
  const b = new Reviews({ dir: path.join(root, 'batch'), home: root, protectDirs: [dataDir], log: () => {} });
  const ids = ['宇祥：一', '宇祥：二', '宇祥：三'].map((title) => b.add({ title, summary: 's' }).item.id);
  const dec = b.add({ title: '宇祥：價格', kind: 'decision', summary: 's' }).item.id;
  const lone = b.add({ title: '頻道縮圖', summary: 's' }).item.id;
  const r = b.routes();
  const body = (o) => Buffer.from(JSON.stringify(o));
  let l = (await r('GET', '/phone/reviews')).body;
  assert.ok(l.items.every((x) => typeof x.group === 'string' && x.title && x.id));     // 舊 App 要的欄位都還在
  const yx = l.groups.find((x) => x.name === '宇祥水產');
  assert.deepEqual({ total: yx.total, pending: yx.pending, decisions: yx.decisions }, { total: 4, pending: 4, decisions: 1 });
  assert.equal(l.groups.find((x) => x.name === '社群經營').total, 1);
  // 勾兩件 + 一件要決定的 + 一件不存在的
  let x = await r('POST', '/phone/reviews/approve', {}, null, body({ ids: [ids[0], ids[1], dec, '000000000000'] }));
  assert.equal(x.code, 200);
  assert.deepEqual(x.body.approved, [ids[0], ids[1]]);
  assert.deepEqual(x.body.skipped.map((s) => s.id).sort(), [dec, '000000000000'].sort());
  assert.match(x.body.skipped.find((s) => s.id === dec).why, /決定/);
  assert.equal(b.get(ids[0]).status, 'approved');
  assert.match(b.get(ids[0]).comments.at(-1).text, /一次通過 2 件/);
  assert.equal(b.get(dec).status, 'pending');
  // 修改中的不能過
  b.get(ids[2]).fixing = 99;
  x = await r('POST', '/phone/reviews/approve', {}, null, body({ group: '宇祥水產' }));
  assert.deepEqual(x.body.approved, []);
  b.get(ids[2]).fixing = null;
  x = await r('POST', '/phone/reviews/approve', {}, null, body({ group: '宇祥水產' }));
  assert.deepEqual(x.body.approved, [ids[2]]);
  assert.deepEqual(x.body.skipped.map((s) => s.id), [dec]);
  assert.equal(x.body.pending, 2);                                                     // 剩要決定的那件和另一個資料夾的
  assert.equal((await r('POST', '/phone/reviews/approve', {}, null, body({ group: '沒有這個' }))).code, 404);
  assert.equal((await r('POST', '/phone/reviews/approve', {}, null, body({}))).code, 400);
  assert.equal((await r('POST', '/phone/reviews/approve', {}, null, Buffer.from('nope'))).code, 400);
  assert.equal(b.get(lone).status, 'pending');
  // 單件通過照舊
  x = await r('POST', `/phone/reviews/${lone}/approve`, {}, null, body({}));
  assert.equal(x.body.item.status, 'approved');
  // 改主題
  assert.equal(b.move(dec, '另一個資料夾').ok, true);
  l = (await r('GET', '/phone/reviews')).body;
  assert.equal(l.groups.find((g) => g.name === '另一個資料夾').decisions, 1);
  // 走真的手機簽章：批次通過也要簽章
  const s = await req(dev, 'POST', '/phone/reviews/approve', { ids: [] });
  assert.equal(s.status, 200);
  assert.equal((await req(stranger, 'POST', '/phone/reviews/approve', { ids: [] })).status, 401);
});

await t('reviews-inbox：預設主題、各自指定、move 改主題、approve 一次通過', async () => {
  const idir = path.join(root, 'inbox');
  const ib = new Reviews({ dir: idir, home: root, protectDirs: [dataDir], log: () => {} });
  const inbox = path.join(idir, 'phone', 'reviews-inbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'a.json'), JSON.stringify({ group: '新專案', add: [{ title: '第一件' }, { title: '第二件', group: '別的' }] }));
  ib.importInbox();
  assert.deepEqual(ib.items.map((x) => x.group), ['新專案', '別的']);
  fs.writeFileSync(path.join(inbox, 'b.json'), JSON.stringify({ move: [{ id: ib.items[1].id, group: '新專案' }] }));
  ib.importInbox();
  assert.deepEqual(ib.items.map((x) => x.group), ['新專案', '新專案']);
  const res = fs.readdirSync(path.join(inbox, 'done')).filter((n) => n.endsWith('-b.result.json'))[0];
  assert.equal(JSON.parse(fs.readFileSync(path.join(inbox, 'done', res), 'utf8')).moved.length, 1);
  // 一次通過：勾選的編號；不存在的、已經通過的跳過並寫原因
  fs.writeFileSync(path.join(inbox, 'c.json'), JSON.stringify({ approve: { ids: [ib.items[0].id, '000000000000'] } }));
  ib.importInbox();
  assert.equal(ib.items[0].status, 'approved');
  assert.equal(ib.items[1].status, 'pending');
  let rc = JSON.parse(fs.readFileSync(path.join(inbox, 'done', fs.readdirSync(path.join(inbox, 'done')).find((n) => n.endsWith('-c.result.json'))), 'utf8'));
  assert.deepEqual(rc.approved, [ib.items[0].id]);
  assert.equal(rc.approveSkipped.length, 1);
  fs.writeFileSync(path.join(inbox, 'd.json'), JSON.stringify({ approve: { group: '新專案' } }));
  ib.importInbox();
  assert.equal(ib.items[1].status, 'approved');
  fs.writeFileSync(path.join(inbox, 'e.json'), JSON.stringify({ approve: {} }));
  ib.importInbox();
  rc = JSON.parse(fs.readFileSync(path.join(inbox, 'done', fs.readdirSync(path.join(inbox, 'done')).find((n) => n.endsWith('-e.result.json'))), 'utf8'));
  assert.equal(rc.errors.length, 1);
});

await t('舊摘要重新分段：只動沒驗收的、內容不變、重跑不再改；新加的保留換行', async () => {
  const fdir = path.join(root, 'fmt');
  fs.mkdirSync(path.join(fdir, 'phone'), { recursive: true });
  const v = (summary, result) => ({ n: 1, taskId: 0, at: 1, seconds: 0, summary, result, files: [], links: [], commits: [], branches: [] });
  const items = [
    { id: 'a00000000001', title: '要你決定：還差你做的事', kind: 'decision', status: 'pending', group: 'g', comments: [], created: 1, updated: Date.now(),
      versions: [v('照順序做： 1. 付款 → 跟我說 2. 註冊 你買好後我接著做。', '照順序做：\n1. 付款 → 跟我說\n2. 註冊\n你買好後我接著做。')] },
    { id: 'a00000000002', title: '四件事', status: 'pending', group: 'g', comments: [], created: 1, updated: Date.now(), versions: [v('1. 甲。2. 乙。3. 丙。', '別的')] },
    { id: 'a00000000003', title: '通過的', status: 'approved', group: 'g', comments: [], created: 1, updated: Date.now(), versions: [v('1. 甲。2. 乙。', '')] },
  ];
  fs.writeFileSync(path.join(fdir, 'phone', 'reviews.json'), JSON.stringify({ items }));
  const r1 = new Reviews({ dir: fdir, home: root, protectDirs: [dataDir], log: () => {} });
  assert.equal(r1.get('a00000000001').versions[0].summary, '照順序做：\n1. 付款 → 跟我說\n2. 註冊\n你買好後我接著做。');
  assert.equal(r1.get('a00000000002').versions[0].summary, '1. 甲。\n2. 乙。\n3. 丙。');
  assert.equal(r1.get('a00000000003').versions[0].summary, '1. 甲。2. 乙。');
  const saved = JSON.parse(fs.readFileSync(path.join(fdir, 'phone', 'reviews.json'), 'utf8')).items;
  assert.equal(saved.length, 3);
  assert.equal(new Reviews({ dir: fdir, home: root, log: () => {} }).reformat(), 0);
  const { item } = r1.add({ title: '新的一件', summary: '做好了：\n1. A\n2. B' });
  assert.equal(item.versions[0].summary, '做好了：\n1. A\n2. B');
  assert.equal(r1.detail(item).versions[0].summary, '做好了：\n1. A\n2. B');
});

await t('網址：存成 [{url,label}]、手機拿到 links（字串）＋ linkItems；物件不會變成 [object Object]；舊壞資料從請求檔救回', async () => {
  assert.deepEqual(normLinks(['https://a.tw/x', { title: '商城', url: 'https://b.tw/' }, { href: 'https://c.tw', name: 'C' }, '[object Object]', 'ftp://x', { label: 'no url' }, 'https://a.tw/x']),
    [{ url: 'https://a.tw/x', label: '' }, { url: 'https://b.tw/', label: '商城' }, { url: 'https://c.tw', label: 'C' }]);
  assert.deepEqual(linkFields(['https://a.tw', '[object Object]']), { links: ['https://a.tw'], linkItems: [{ url: 'https://a.tw', label: '' }] });
  const ldir = path.join(root, 'links');
  fs.mkdirSync(path.join(ldir, 'phone', 'reviews-inbox', 'done'), { recursive: true });
  const r0 = new Reviews({ dir: ldir, home: root, log: () => {} });
  const { item } = r0.add({ title: '宇祥：舊連結', summary: 's', links: [{ title: '舊卡片按鈕', url: 'https://liff.line.me/x?go=1' }, 'https://yspfood.com/'] });
  const d = r0.detail(item).versions[0];
  assert.deepEqual(d.links, ['https://liff.line.me/x?go=1', 'https://yspfood.com/']);
  assert.deepEqual(d.linkItems, [{ url: 'https://liff.line.me/x?go=1', label: '舊卡片按鈕' }, { url: 'https://yspfood.com/', label: '' }]);
  assert.ok(!JSON.stringify(r0.detail(item)).includes('[object Object]'));
  // 舊壞資料：兩件存成 "[object Object]"，一件請求檔還在（救回）、一件找不到（拿掉）；另一件是舊的字串格式
  fs.writeFileSync(path.join(ldir, 'phone', 'reviews-inbox', 'done', '20261214T085500-req-1.json'),
    JSON.stringify({ add: [{ title: '推播卡片換新網址', links: [{ title: '店家管理頁', url: 'https://liff.line.me/y/upload.html' }] }] }));
  const v = (links) => ({ n: 1, taskId: 0, at: 1, seconds: 0, summary: 's', result: 'r', files: [], links, commits: [], branches: [] });
  const items = [
    { id: 'b00000000001', kind: 'review', title: '【宇祥】推播卡片換新網址', group: 'g', source: 's', status: 'pending', created: 1, updated: 1, fixing: null, instructions: '', versions: [v(['[object Object]'])], comments: [] },
    { id: 'b00000000002', kind: 'review', title: '找不到原始檔', group: 'g', source: 's', status: 'pending', created: 1, updated: 1, fixing: null, instructions: '', versions: [v(['[object Object]', 'https://ok.tw'])], comments: [] },
    { id: 'b00000000003', kind: 'review', title: '舊字串格式', group: 'g', source: 's', status: 'approved', created: 1, updated: Date.now(), fixing: null, instructions: '', versions: [v(['https://old.tw'])], comments: [] },
  ];
  fs.writeFileSync(path.join(ldir, 'phone', 'reviews.json'), JSON.stringify({ items }));
  const r1 = new Reviews({ dir: ldir, home: root, log: () => {} });
  assert.deepEqual(r1.get('b00000000001').versions[0].links, [{ url: 'https://liff.line.me/y/upload.html', label: '店家管理頁' }]);
  assert.deepEqual(r1.get('b00000000002').versions[0].links, [{ url: 'https://ok.tw', label: '' }]);
  assert.deepEqual(r1.get('b00000000003').versions[0].links, [{ url: 'https://old.tw', label: '' }]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ldir, 'phone', 'reviews.json'), 'utf8')).items.length, 3, '一件都不刪');
  assert.equal(new Reviews({ dir: ldir, home: root, log: () => {} }).repairLinks().changed, 0, '重跑不再改');
});

await phone.stop?.();
console.log(`\n待驗收測試：${passed} 項全部通過`);
process.exit(0);
