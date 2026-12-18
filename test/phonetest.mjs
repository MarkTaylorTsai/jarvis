// 手機 App 伺服器（npm run phonetest）：配對、簽章、防重送、取消配對、訊息、分段上傳、下載、即時連線、通話、安裝頁、推播。
// 不需要 Electron 或網路：開一個本機伺服器，用 Node 的金鑰模擬手機（跟 iPhone 的 Secure Enclave 一樣是 P-256）。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { Phone, Endpointer, authHeader, phoneKey, pairCode, sha256, CHUNK } from '../phone.mjs';
import { Apns, apnsJwt, resolveApnsConfig } from '../apns.mjs';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('通過  ' + name); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-phone-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 模擬一支手機：P-256 金鑰，公鑰用 X9.63 未壓縮格式（跟 CryptoKit 的 x963Representation 一樣）交出去。
function makePhone() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]).toString('base64url');
  return { privateKey, raw, id: '' };
}

function setup(extra = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'd-'));
  const calls = { hear: 0, see: 0, transcribe: 0, speak: [] };
  const phone = new Phone({ dir, name: 'Windows', port: 0, publicUrl: 'https://example.test',
    hear: async () => { calls.hear++; return '幫我查明天的天氣'; },
    see: async (buf) => { calls.see++; return { mediaType: 'image/jpeg', data: buf.toString('base64') }; },
    transcribe: async (pcm) => { calls.transcribe++; return { text: pcm.length > 8000 ? '現在幾點' : '' }; },
    speak: async (text) => { calls.speak.push(text); return Buffer.from('MP3:' + text); },
    ...extra });
  return { phone, dir, calls };
}

async function req(phone, dev, method, url, body, headers = {}) {
  const b = body === undefined ? '' : Buffer.isBuffer(body) ? body : JSON.stringify(body);
  const h = { ...headers };
  if (dev) h['jarvis-auth'] = authHeader(dev.id, dev.privateKey, method, url, b);
  if (body !== undefined && !Buffer.isBuffer(body)) h['content-type'] = 'application/json';
  const r = await fetch(`http://127.0.0.1:${phone.port}${url}`, { method, headers: h, body: method === 'GET' ? undefined : b });
  const ct = r.headers.get('content-type') || '';
  return { status: r.status, body: ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
}

async function pair(phone, name = 'Mark 的 iPhone') {
  const dev = makePhone();
  const { code } = phone.newPairing();
  const r = await req(phone, null, 'POST', '/phone/pair', { code, name, key: dev.raw });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  dev.id = r.body.deviceId;
  return dev;
}

function live(phone, dev, p = '/phone/live') {
  const ws = new WebSocket(`ws://127.0.0.1:${phone.port}${p}`, { headers: { 'jarvis-auth': authHeader(dev.id, dev.privateKey, 'GET', p, '') } });
  const events = [];
  ws.on('message', (d, bin) => events.push(bin ? Buffer.from(d) : JSON.parse(String(d))));
  return new Promise((resolve, reject) => { ws.on('open', () => resolve({ ws, events })); ws.on('error', reject); ws.on('unexpected-response', (_, r) => reject(new Error('HTTP ' + r.statusCode))); });
}
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(20); } throw new Error('等不到'); };
const tone = (ms, amp = 6000) => { const n = (16000 * ms) / 1000, a = new Int16Array(n); for (let i = 0; i < n; i++) a[i] = Math.round(amp * Math.sin((2 * Math.PI * 220 * i) / 16000)); return a; };
const quiet = (ms) => new Int16Array((16000 * ms) / 1000).map(() => Math.round((Math.random() - 0.5) * 60));

// ── 配對 ─────────────────────────────────────────────
await t('配對碼：10 個字、不含容易看錯的字', () => {
  for (let i = 0; i < 50; i++) assert.match(pairCode(), /^[A-HJKMNP-Z2-9]{10}$/);
});

await t('公鑰：只收 P-256 未壓縮格式', () => {
  assert.ok(phoneKey(makePhone().raw));
  assert.throws(() => phoneKey('abc'));
  assert.throws(() => phoneKey(Buffer.alloc(65, 1).toString('base64url')));
});

await t('配對：碼對了才配對、只能用一次、連結帶電腦名稱和網址', async () => {
  const { phone } = setup();
  await phone.start();
  try {
    const p = phone.newPairing();
    assert.match(p.link, /^jarvisapp:\/\/pair\?u=https%3A%2F%2Fexample\.test&c=[A-Z0-9]{10}&n=Windows$/);
    const dev = makePhone();
    let r = await req(phone, null, 'POST', '/phone/pair', { code: 'WRONGCODE1', name: 'x', key: dev.raw });
    assert.equal(r.status, 403);
    r = await req(phone, null, 'POST', '/phone/pair', { code: p.code.toLowerCase(), name: 'Mark 的 iPhone', key: dev.raw });
    assert.equal(r.status, 200);
    assert.equal(r.body.computer, 'Windows');
    assert.equal(phone.devices.size, 1);
    assert.equal([...phone.owners][0], 'phone:*');
    r = await req(phone, null, 'POST', '/phone/pair', { code: p.code, name: 'again', key: makePhone().raw });
    assert.equal(r.status, 403, '配對碼用過就作廢');
  } finally { phone.stop(); }
});

await t('配對：猜錯 5 次就作廢、過期就不收', async () => {
  let now = Date.now();
  const { phone } = setup({ now: () => now });
  await phone.start();
  try {
    const p = phone.newPairing();
    for (let i = 0; i < 5; i++) assert.equal((await req(phone, null, 'POST', '/phone/pair', { code: 'AAAAAAAAAA', key: makePhone().raw })).status, 403);
    assert.equal(phone.pairing, null);
    assert.equal((await req(phone, null, 'POST', '/phone/pair', { code: p.code, key: makePhone().raw })).status, 403);
    const p2 = phone.newPairing();
    now += 11 * 60000;
    assert.equal((await req(phone, null, 'POST', '/phone/pair', { code: p2.code, key: makePhone().raw })).status, 403);
    assert.equal(phone.devices.size, 0);
  } finally { phone.stop(); }
});

// ── 簽章 ─────────────────────────────────────────────
await t('簽章：沒簽、簽錯、重送、時間差太多、別支手機的金鑰都擋下', async () => {
  const { phone } = setup();
  await phone.start();
  try {
    const dev = await pair(phone);
    assert.equal((await req(phone, dev, 'GET', '/phone/sync?after=0')).status, 200);
    assert.equal((await req(phone, null, 'GET', '/phone/sync?after=0')).status, 401);
    const other = makePhone();
    assert.equal((await req(phone, { id: dev.id, privateKey: other.privateKey }, 'GET', '/phone/sync?after=0')).status, 401);
    const h = authHeader(dev.id, dev.privateKey, 'GET', '/phone/sync?after=0', '');
    assert.equal((await req(phone, null, 'GET', '/phone/sync?after=0', undefined, { 'jarvis-auth': h })).status, 200);
    assert.equal((await req(phone, null, 'GET', '/phone/sync?after=0', undefined, { 'jarvis-auth': h })).status, 401, '同一個簽章不能用兩次');
    const old = authHeader(dev.id, dev.privateKey, 'GET', '/phone/sync?after=0', '', Date.now() - 10 * 60000);
    assert.equal((await req(phone, null, 'GET', '/phone/sync?after=0', undefined, { 'jarvis-auth': old })).status, 401);
    // 簽的是 after=0，拿去請求 after=5：路徑不同就不算
    const h2 = authHeader(dev.id, dev.privateKey, 'GET', '/phone/sync?after=0', '');
    assert.equal((await req(phone, null, 'GET', '/phone/sync?after=5', undefined, { 'jarvis-auth': h2 })).status, 401);
    // 內容被改過：簽章對不上
    const body = JSON.stringify({ text: 'hi' });
    const h3 = authHeader(dev.id, dev.privateKey, 'POST', '/phone/send', body);
    const r = await fetch(`http://127.0.0.1:${phone.port}/phone/send`, { method: 'POST', headers: { 'jarvis-auth': h3 }, body: JSON.stringify({ text: 'rm -rf' }) });
    assert.equal(r.status, 401);
  } finally { phone.stop(); }
});

// ── 訊息 ─────────────────────────────────────────────
await t('文字訊息：交給主程式、存進收件匣、重送不重複', async () => {
  const { phone } = setup();
  await phone.start();
  try {
    const dev = await pair(phone);
    const got = [];
    phone.on('message', (m) => got.push(m));
    let r = await req(phone, dev, 'POST', '/phone/send', { cid: 'c-0001-abcd', text: '  幫我開會議記錄  ' });
    assert.equal(r.status, 200);
    r = await req(phone, dev, 'POST', '/phone/send', { cid: 'c-0001-abcd', text: '幫我開會議記錄' });
    assert.equal(r.body.dup, true);
    await until(() => got.length);
    await sleep(50);
    assert.equal(got.length, 1);
    assert.equal(got[0].userId, 'phone:' + dev.id);
    assert.equal(got[0].via, 'phone');
    assert.equal(got[0].text, '幫我開會議記錄');
    const s = await req(phone, dev, 'GET', '/phone/sync?after=0');
    assert.equal(s.body.messages.length, 1);
    assert.equal(s.body.messages[0].from, 'me');
  } finally { phone.stop(); }
});

await t('右滑回覆：引用存進收件匣、用存檔原文、前面加引用交給主程式、舊版不帶照常', async () => {
  const { phone } = setup();
  await phone.start();
  try {
    const dev = await pair(phone);
    const got = [];
    phone.on('message', (m) => got.push(m));
    const j = await phone.answer({ userId: 'phone:' + dev.id }, '明天下午三點要開台電的會');
    // 手機給的字被竄改也不算：以電腦存的原文為準
    let r = await req(phone, dev, 'POST', '/phone/send', { cid: 'c-r1-abcdef', text: '改到四點', replyTo: { seq: j.seq, text: '假的內容' } });
    assert.equal(r.status, 200);
    await until(() => got.length);
    assert.equal(got[0].text, '（回覆你之前說的：「明天下午三點要開台電的會」）\n改到四點');
    assert.equal(got[0].replyTo.seq, j.seq);
    let s = await req(phone, dev, 'GET', '/phone/sync?after=0');
    const mine = s.body.messages.at(-1);
    assert.equal(mine.text, '改到四點', '收件匣存的是使用者原話');
    assert.deepEqual(mine.replyTo, { seq: j.seq, from: 'jarvis', text: '明天下午三點要開台電的會' });
    // 回覆自己的訊息
    r = await req(phone, dev, 'POST', '/phone/send', { cid: 'c-r2-abcdef', text: '這個取消', replyTo: { seq: mine.seq } });
    await until(() => got.length === 2);
    assert.ok(got[1].text.startsWith('（回覆我自己之前說的：「改到四點」）'));
    // 原訊息已經不在（過期）：用手機給的字
    r = await req(phone, dev, 'POST', '/phone/send', { cid: 'c-r3-abcdef', text: '好', replyTo: { seq: 99999, text: '很久以前的話' } });
    await until(() => got.length === 3);
    assert.equal(got[2].text, '（回覆你之前說的：「很久以前的話」）\n好');
    // 舊版 App：沒有 replyTo
    r = await req(phone, dev, 'POST', '/phone/send', { cid: 'c-r4-abcdef', text: '一般訊息' });
    await until(() => got.length === 4);
    assert.equal(got[3].text, '一般訊息');
    assert.equal(got[3].replyTo, undefined);
    // 亂給的格式不會出錯
    r = await req(phone, dev, 'POST', '/phone/send', { cid: 'c-r5-abcdef', text: '再一則', replyTo: 'abc' });
    assert.equal(r.status, 200);
    await until(() => got.length === 5);
    assert.equal(got[4].text, '再一則');
    // 重開（重新讀檔）後引用還在
    phone.stop();
    const again = new (phone.constructor)(phone.o);
    const kept = again.messages.find((m) => m.text === '改到四點');
    assert.equal(kept.replyTo.seq, j.seq);
  } finally { phone.stop(); }
});

await t('回覆：存進收件匣、即時推給連著的手機、輸入中、快速回覆按鈕', async () => {
  const { phone } = setup();
  await phone.start();
  try {
    const dev = await pair(phone);
    const { ws, events } = await live(phone, dev);
    await until(() => events.find((e) => e.type === 'hello'));
    await phone.loading('phone:' + dev.id);
    await phone.answer({ userId: 'phone:' + dev.id }, '要先問你：可以刪掉嗎？', ['可以', '不要']);
    const m = await until(() => events.find((e) => e.type === 'message'));
    assert.equal(m.message.from, 'jarvis');
    assert.deepEqual(m.message.quick, ['可以', '不要']);
    assert.ok(events.find((e) => e.type === 'typing'));
    const s = await req(phone, dev, 'GET', '/phone/sync?after=0');
    assert.equal(s.body.messages.at(-1).text, '要先問你：可以刪掉嗎？');
    ws.close();
  } finally { phone.stop(); }
});

// ── 檔案 ─────────────────────────────────────────────
async function upload(phone, dev, name, buf, chunk = CHUNK) {
  const id = 'up' + crypto.randomBytes(6).toString('hex');
  let r;
  for (let off = 0; off < buf.length; off += chunk) {
    const part = buf.subarray(off, off + chunk);
    r = await req(phone, dev, 'POST', `/phone/upload?id=${id}&offset=${off}&total=${buf.length}&name=${encodeURIComponent(name)}`, part);
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  return r.body.fileId;
}

await t('檔案：分段上傳、語音辨識、圖片、一般檔案抽文字，一起交給主程式', async () => {
  const { phone, calls } = setup();
  await phone.start();
  try {
    const dev = await pair(phone);
    const got = [];
    phone.on('message', (m) => got.push(m));
    const big = crypto.randomBytes(2.5e6);
    const fBig = await upload(phone, dev, '資料.bin', big, 1e6);           // 分三段
    const fTxt = await upload(phone, dev, '筆記.txt', Buffer.from('會議在七樓東側'));
    const fImg = await upload(phone, dev, 'photo.jpg', Buffer.from('fakejpeg'));
    const fVoice = await upload(phone, dev, 'voice.m4a', Buffer.from('fakeaudio'));
    const r = await req(phone, dev, 'POST', '/phone/send', { text: '看一下', files: [{ id: fBig }, { id: fTxt }, { id: fImg, kind: 'image' }, { id: fVoice, kind: 'voice' }] });
    assert.equal(r.status, 200);
    const m = await until(() => got[0]);
    assert.equal(calls.hear, 1);
    assert.equal(calls.see, 1);
    assert.equal(m.voice, true);
    assert.deepEqual(m.heard, ['幫我查明天的天氣']);
    assert.equal(m.text, '幫我查明天的天氣\n看一下');
    assert.equal(m.images.length, 1);
    assert.equal(m.files.length, 2);
    assert.equal(m.files.find((f) => f.name === '筆記.txt').text, '會議在七樓東側');
    const saved = m.files.find((f) => f.name === '資料.bin');
    assert.ok(fs.readFileSync(saved.path).equals(big), '大檔案分段接起來要一模一樣');
  } finally { phone.stop(); }
});

await t('檔案：段落順序錯、別支手機的附件、太大都擋下', async () => {
  const { phone } = setup();
  await phone.start();
  try {
    const a = await pair(phone, 'A'), b = await pair(phone, 'B');
    let r = await req(phone, a, 'POST', '/phone/upload?id=abcdefgh01&offset=0&total=10&name=x.txt', Buffer.from('12345'));
    assert.equal(r.status, 200);
    r = await req(phone, a, 'POST', '/phone/upload?id=abcdefgh01&offset=0&total=10&name=x.txt', Buffer.from('12345'));
    assert.equal(r.status, 409);
    r = await req(phone, b, 'POST', '/phone/upload?id=abcdefgh01&offset=5&total=10&name=x.txt', Buffer.from('67890'));
    assert.equal(r.status, 409, '別支手機不能接著別人的上傳');
    r = await req(phone, a, 'POST', '/phone/upload?id=abcdefgh01&offset=5&total=10&name=x.txt', Buffer.from('67890'));
    const fid = r.body.fileId;
    assert.ok(fid);
    r = await req(phone, b, 'POST', '/phone/send', { text: 'x', files: [{ id: fid }] });
    assert.equal(r.status, 400, '不能拿別支手機上傳的檔案');
    r = await req(phone, a, 'POST', '/phone/upload?id=abcdefgh02&offset=0&total=999999999&name=x.bin', Buffer.from('1'));
    assert.equal(r.status, 413);
  } finally { phone.stop(); }
});

await t('傳檔案到手機：任何類型，下載回來一模一樣，檔名保留', async () => {
  const { phone, dir } = setup();
  await phone.start();
  try {
    const dev = await pair(phone);
    const src = path.join(dir, '報告 final.pdf');
    const data = crypto.randomBytes(300000);
    fs.writeFileSync(src, data);
    const m = phone.sendFile(src, '報告好了');
    assert.equal(m.files[0].name, '報告 final.pdf');
    assert.equal(m.files[0].mime, 'application/pdf');
    const r = await fetch(`http://127.0.0.1:${phone.port}/phone/file/${m.files[0].id}`, { headers: { 'jarvis-auth': authHeader(dev.id, dev.privateKey, 'GET', `/phone/file/${m.files[0].id}`) } });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /filename\*=UTF-8''%E5%A0%B1%E5%91%8A%20final\.pdf/);
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(data));
    assert.equal((await fetch(`http://127.0.0.1:${phone.port}/phone/file/${m.files[0].id}`)).status, 401, '沒簽章不能下載');
    assert.throws(() => phone.sendFile(dir), /不是檔案/);
  } finally { phone.stop(); }
});

// ── 取消配對、重開 ─────────────────────────────────────
await t('取消配對：之後的請求一律擋下、即時連線斷掉；重開之後配對和訊息都還在', async () => {
  const { phone, dir } = setup();
  await phone.start();
  let dev, dev2;
  try {
    dev = await pair(phone, '舊手機');
    dev2 = await pair(phone, '新手機');
    await phone.answer({ userId: 'phone:*' }, '早安');
    const { ws } = await live(phone, dev);
    const closed = new Promise((r) => ws.on('close', (code) => r(code)));
    assert.ok(phone.unpair(phone.find('舊手機').id));
    assert.equal(await closed, 4001);
    assert.equal((await req(phone, dev, 'GET', '/phone/sync?after=0')).status, 401);
    await assert.rejects(live(phone, dev));
    assert.equal((await req(phone, dev2, 'POST', '/phone/unpair', {})).status, 200, '手機自己也能取消');
    assert.equal(phone.devices.size, 0);
  } finally { phone.stop(); }
  const again = new Phone({ dir, name: 'Windows', port: 0 });
  assert.equal(again.devices.size, 0);
  assert.equal(again.messages.at(-1).text, '早安');
  assert.equal(again.id, phone.id, '電腦的編號重開也不變');
});

// ── 通話 ─────────────────────────────────────────────
await t('斷句：一段話前後的安靜切得出來，太短的雜音不算', () => {
  const out = [];
  let starts = 0;
  const ep = new Endpointer({ onStart: () => starts++, onUtterance: (p) => out.push(p) });
  ep.push(quiet(1000));
  ep.push(tone(30));                  // 太短：不算
  ep.push(quiet(1000));
  for (const c of [tone(600), quiet(200), tone(500)]) for (let i = 0; i < c.length; i += 333) ep.push(c.slice(i, i + 333));   // 一小塊一小塊送進來
  ep.push(quiet(1000));
  assert.equal(out.length, 1);
  assert.ok(out[0].length / 16000 > 1.2 && out[0].length / 16000 < 2.4, '長度 ' + out[0].length / 16000);
});

await t('通話：聽到一句話 → 辨識 → 交給主程式；回答合成語音傳回去；插話時叫手機停播', async () => {
  const { phone, calls } = setup();
  await phone.start();
  try {
    const dev = await pair(phone);
    const got = [];
    phone.on('message', (m) => got.push(m));
    const { ws, events } = await live(phone, dev, '/phone/call');
    await until(() => events.find((e) => e.state === 'listening'));
    const send = (a) => ws.send(Buffer.from(a.buffer, a.byteOffset, a.byteLength));
    for (const c of [quiet(500), tone(900), quiet(1000)]) for (let i = 0; i < c.length; i += 640) send(c.slice(i, i + 640));
    const m = await until(() => got[0]);
    assert.equal(m.text, '現在幾點');
    assert.equal(m.call, true);
    assert.ok(phone.inCall(m.userId));
    assert.ok(events.find((e) => e.type === 'heard' && e.text === '現在幾點'));
    // 大腦一句一句講：手機收到文字和聲音
    phone.callSay(m.userId, '現在下午三點。');
    m.spoken = true;
    await phone.answer(m, '現在下午三點。');
    const audio = await until(() => events.find((e) => Buffer.isBuffer(e)));
    assert.equal(String(audio), 'MP3:現在下午三點。');
    assert.deepEqual(calls.speak, ['現在下午三點。'], '這一輪已經唸過，回覆不再唸一次');
    // 手機在播的時候又聽到講話：叫手機停
    ws.send(JSON.stringify({ type: 'playing', on: true }));
    await sleep(50);
    for (const c of [tone(300)]) for (let i = 0; i < c.length; i += 640) send(c.slice(i, i + 640));
    await until(() => events.find((e) => e.type === 'stop'));
    // 掛斷
    ws.send(JSON.stringify({ type: 'hangup' }));
    await until(() => !phone.inCall(m.userId));
  } finally { phone.stop(); }
});

await t('通話中透過 answer 回的話（例如「收到」）也會唸', async () => {
  const { phone, calls } = setup();
  await phone.start();
  try {
    const dev = await pair(phone);
    const { ws, events } = await live(phone, dev, '/phone/call');
    await until(() => events.length);
    await phone.answer({ userId: 'phone:' + dev.id, call: true }, '收到，我手上這一輪結束就處理。');
    await until(() => calls.speak.length);
    assert.deepEqual(calls.speak, ['收到，我手上這一輪結束就處理。']);
    ws.close();
  } finally { phone.stop(); }
});

// ── 安裝頁 ───────────────────────────────────────────
await t('安裝頁：還沒有版本就 404；有的話給 itms-services 連結和 manifest', async () => {
  const { phone, dir } = setup();
  await phone.start();
  try {
    assert.equal((await fetch(`http://127.0.0.1:${phone.port}/phone/app`)).status, 404);
    fs.mkdirSync(path.join(dir, 'phone', 'app'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'phone', 'app', 'info.json'), JSON.stringify({ bundleId: 'com.example.jarvis', version: '1.0', build: '7' }));
    fs.writeFileSync(path.join(dir, 'phone', 'app', 'Jarvis.ipa'), 'IPA');
    const h = { 'x-forwarded-host': 'jarvis.example.test' };
    const page = await (await fetch(`http://127.0.0.1:${phone.port}/phone/app`, { headers: h })).text();
    assert.match(page, /itms-services:\/\/\?action=download-manifest&amp;url=https%3A%2F%2Fjarvis\.example\.test%2Fphone%2Fapp%2Fmanifest\.plist/);
    const man = await (await fetch(`http://127.0.0.1:${phone.port}/phone/app/manifest.plist`, { headers: h })).text();
    assert.match(man, /<string>com\.example\.jarvis<\/string>/);
    assert.match(man, /https:\/\/jarvis\.example\.test\/phone\/app\/Jarvis\.ipa/);
    assert.equal(await (await fetch(`http://127.0.0.1:${phone.port}/phone/app/Jarvis.ipa`)).text(), 'IPA');
  } finally { phone.stop(); }
});

// ── 推播 ─────────────────────────────────────────────
await t('APNs：JWT 用 ES256 簽、驗得過', () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwt = apnsJwt({ key: privateKey, keyId: 'KEY123', teamId: 'TEAM123' }, 1700000000000);
  const [h, c, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(h, 'base64url')), { alg: 'ES256', kid: 'KEY123' });
  assert.deepEqual(JSON.parse(Buffer.from(c, 'base64url')), { iss: 'TEAM123', iat: 1700000000 });
  assert.ok(crypto.verify('sha256', Buffer.from(h + '.' + c), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
});

await t('推播：每支有權杖的手機都推；權杖失效就丟掉', async () => {
  const sent = [];
  const apns = { send: async (token, n) => { sent.push({ token, n }); return token === 'dead'.repeat(16) ? { status: 410 } : { status: 200 }; } };
  const { phone } = setup({ apns });
  await phone.start();
  try {
    const a = await pair(phone, 'A');
    const b = await pair(phone, 'B');
    assert.equal((await req(phone, a, 'POST', '/phone/push-token', { token: 'ab'.repeat(32) })).status, 200);
    assert.equal((await req(phone, b, 'POST', '/phone/push-token', { token: 'dead'.repeat(16) })).status, 200);
    assert.equal((await req(phone, a, 'POST', '/phone/push-token', { token: 'not hex!' })).status, 400);
    const { ws } = await live(phone, a);                       // A 的連線還掛著（App 可能剛切到背景）
    await phone.answer({ userId: 'phone:*' }, '報告寫好了，放在桌面。');
    await until(() => sent.length >= 2);
    await sleep(50);
    assert.equal(sent.length, 2, '連線還掛著的 A 也要推（前景時 App 自己藏起來）');
    assert.equal(sent[0].n.body, '報告寫好了，放在桌面。');
    assert.equal(sent[0].n.title, 'Jarvis（Windows）');
    assert.equal(phone.devices.get(b.id).apnsToken, undefined, '410 之後權杖丟掉');
    ws.close();
  } finally { phone.stop(); }
});

await t('APNs：送出的 HTTP/2 請求格式', async () => {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  let headers, body = '';
  const fake = () => ({ on() {}, setTimeout() {}, closed: false, destroyed: false, request(h) {
    headers = h;
    const handlers = {};
    const r = { setTimeout() {}, on(ev, fn) { handlers[ev] = fn; return r; }, end(b) { body = b; handlers.response({ ':status': 200 }); handlers.end(); }, close() {} };
    return r;
  } });
  const a = new Apns({ keyPem: pem, keyId: 'K', teamId: 'T', bundleId: 'com.example.jarvis', connect: fake });
  const r = await a.send('ab'.repeat(32), { title: 'Jarvis', body: 'hi', seq: 3, computerId: 'c1' });
  assert.equal(r.status, 200);
  assert.equal(headers[':path'], '/3/device/' + 'ab'.repeat(32));
  assert.equal(headers['apns-topic'], 'com.example.jarvis');
  assert.match(headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  assert.deepEqual(JSON.parse(body).aps.alert, { title: 'Jarvis', body: 'hi' });
});

await t('APNs：資料夾裡的 AuthKey_XXXX.p8 自動找到；權杖環境不對就換另一邊', async () => {
  const d = fs.mkdtempSync(path.join(root, 'k-'));
  const base = { teamId: 'T', bundleId: 'com.example.jarvis' };
  assert.match(resolveApnsConfig(base, [d]).missing, /AuthKey/);
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  fs.writeFileSync(path.join(d, 'AuthKey_ABCDE12345.p8'), privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const r = resolveApnsConfig(base, [path.join(d, 'nope'), d]);
  assert.equal(r.keyId, 'ABCDE12345');
  assert.equal(r.keyFile, path.join(d, 'AuthKey_ABCDE12345.p8'));
  assert.match(resolveApnsConfig({ bundleId: 'x' }, [d]).missing, /teamId/);
  const hosts = [];
  const fake = (host) => ({ on() {}, setTimeout() {}, closed: false, destroyed: false, request() {
    hosts.push(host);
    const handlers = {};
    const ok = host.includes('sandbox');
    const rq = { setTimeout() {}, on(ev, fn) { handlers[ev] = fn; return rq; }, end() { handlers.response({ ':status': ok ? 200 : 400 }); if (!ok) handlers.data(JSON.stringify({ reason: 'BadDeviceToken' })); handlers.end(); }, close() {} };
    return rq;
  } });
  const a = new Apns({ ...r, connect: fake });
  assert.equal((await a.send('ab'.repeat(32), { title: 't', body: 'b' })).status, 200);
  assert.equal(a.env, 'sandbox');
  assert.deepEqual(hosts, ['https://api.push.apple.com', 'https://api.sandbox.push.apple.com']);
  // 金鑰晚一點才出現：apns 給函式，每次推播才去拿
  let inst = null;
  const sent = [];
  const { phone } = setup({ apns: () => inst });
  await phone.start();
  try {
    const p = await pair(phone, 'P');
    await req(phone, p, 'POST', '/phone/push-token', { token: 'cd'.repeat(32) });
    await phone.answer({ userId: 'phone:*' }, '第一則');
    inst = { send: async (token, n) => { sent.push(n.body); return { status: 200 }; } };
    await phone.answer({ userId: 'phone:*' }, '第二則');
    await until(() => sent.length);
    assert.deepEqual(sent, ['第二則']);
  } finally { phone.stop(); }
});

assert.equal(sha256(''),'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
await t('閒置連線撐得比 cloudflared（90 秒）久：同一條連線閒了 6 秒後 POST 照樣收得到（不會變成 502）', async () => {
  const { phone } = setup({ routes: async (m, p) => (m === 'POST' && p === '/phone/reviews/approve' ? { code: 200, body: { ok: true } } : null) });
  await phone.start();
  try {
    assert.ok(phone.server.keepAliveTimeout > 90000, '閒置連線太早關');
    assert.ok(phone.server.headersTimeout > phone.server.keepAliveTimeout);
    const dev = await pair(phone);
    const http = await import('node:http');
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const send = (method, url, body = '') => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: phone.port, path: url, method, agent,
        headers: { 'jarvis-auth': authHeader(dev.id, dev.privateKey, method, url, body), 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
        let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, socket: res.socket, body: d }));
      });
      r.on('error', reject);
      r.end(body);
    });
    const a = await send('GET', '/phone/me');
    assert.equal(a.status, 200);
    await sleep(6000);
    const b = await send('POST', '/phone/reviews/approve', '{"ids":["000000000000"]}');
    assert.equal(b.status, 200);
    assert.equal(b.socket, a.socket, '應該重用同一條連線');
    agent.destroy();
  } finally { phone.stop(); }
});

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n手機 App 伺服器：${passed} 項全部通過`);
