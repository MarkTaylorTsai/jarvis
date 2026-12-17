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
const alerts = () => pushes.filter((x) => x.headers['apns-push-type'] === 'alert');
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

// 假的主機檢查：DGX 的 ssh 輸出、網站回應都由測試決定，不會真的連出去。
const hostWorld = { dgx: 'ok', sites: 200 };
const dgxOut = () => hostWorld.dgx === 'down' ? { out: '', err: 'ssh: connect to host timed out' } : { out: `GPU=3, 45
MEM=80.0/121.7
PORT_18782=${hostWorld.dgx === 'engines-off' ? '000' : '200'}
PORT_18785=${hostWorld.dgx === 'engines-off' ? '000' : '200'}
PID_server=up
PID_edge=up
PID_cloudflared-named=up
LOAD=0.1
END=1`, err: '' };
let hostClock = new Date(2026, 11, 9, 10, 0).getTime();
const hostRun = { ssh: async () => dgxOut(), http: async (url) => (url.includes('/phone/me') ? { status: 401, ms: 5 } : { status: hostWorld.sites, body: '{"status":"ok","sessions":2}', ms: 5 }) };

// 假的螢幕和滑鼠鍵盤：記下做了什麼。
const screenWorld = { idle: 600, own: false, locked: false, busy: '', did: [], notes: [], logs: [] };
const screen = {
  look: async (d) => ({ total: 2, shots: d === '9' ? [] : [{ index: Number(d), width: 1920, height: 1080, jpeg: 'AAAA' }] }),
  click: async (x, y, b, n) => { screenWorld.did.push(['click', x, y, b, n]); },
  type: async (s) => { screenWorld.did.push(['type', s]); },
  keys: async (k) => { screenWorld.did.push(['keys', k]); },
  idle: () => ({ seconds: screenWorld.idle, own: screenWorld.own, locked: screenWorld.locked }),
  busy: () => screenWorld.busy,
  notify: (title, body) => screenWorld.notes.push(body),
};
const logs = [];
const { Tasks } = await import('../tasks.mjs');
class FW extends EventEmitter { start() {} send() {} stop() {} async interrupt() {} }
const glanceWorkers = [];
const liveTasks = new Tasks({ makeWorker: () => { const w = new FW(); glanceWorkers.push(w); return w; } });
let glanceClock = Date.now();
extras = startExtras({ phone, apns: () => fakeApns, dataDir: root, name: 'Windows', log: (s) => logs.push(s), hostRun, screen: { ...screen, settle: 0 },
  tasks: liveTasks, glance: { now: () => glanceClock, startAfter: 120000, updateGap: 20000, bgGap: 50 } });
extras.hosts.now = () => hostClock;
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
  assert.equal(alerts().length, 1);
  assert.equal(alerts()[0].headers['apns-push-type'], 'alert');
  assert.equal(alerts()[0].payload.kind, 'inbox');
  assert.match(alerts()[0].payload.aps.alert.title, /需要你決定：要刪除 old\.log 嗎/);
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
  assert.equal(alerts().length, 1, '同一件只推一次');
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

// ── B. 晨間簡報卡 ────────────────────────────────────────────────
{
  const { nightPosts } = await import('../phone-briefing.mjs');
  const nightDir = path.join(root, 'night');
  fs.mkdirSync(path.join(nightDir, '2026-12-08'), { recursive: true });
  fs.writeFileSync(path.join(nightDir, '2026-12-08', '早報.txt'), `夜班早報 12/08 晚上

【發了什麼】
LinkedIn：沒發也沒互動。Chrome 的 LinkedIn 還是停在登入頁。
YouTube（今晚做好 1 長 3 短）：
長片「Claude Code Skills vs MCP vs Hooks」8 分 28 秒，排 12/09 凌晨 4:00 https://youtu.be/fv3Wowqk-90
Short 1「MCP Server Ate 12,496 Tokens」排 12/09 中午 12:00 https://youtube.com/shorts/M_54Zs2DlZc

【表現】
YouTube 48 小時觀看 142

【卡住、要你處理】
1. LinkedIn 要重新登入。
2. 其他沒有。
`);
  fs.writeFileSync(path.join(root, 'nightshift-state.json'), JSON.stringify({ nights: { '2026-12-08': { phases: { make: { status: 'done' }, linkedin: { status: 'done' }, upload: { status: 'done' }, wrapup: { status: 'failed' } } } } }));
  class W extends EventEmitter { start() {} send() {} stop() {} async interrupt() {} }
  const ws = [];
  const tasks = new Tasks({ makeWorker: () => { const w = new W(); ws.push(w); return w; } });
  tasks.start('整理會議記錄', '整理'); tasks.start('掃描弱點', '掃描'); tasks.start('寫週報', '寫');
  ws[0].emit('done', { ok: true, result: '好了' });
  ws[1].emit('done', { ok: false, error: '登入過期' });
  const planner = { reminders: () => [{ id: 1, text: '跟 MIA 開會', at: new Date(2026, 11, 9, 10, 0).getTime() }, { id: 2, text: '下週的事', at: new Date(2026, 11, 15, 9, 0).getTime() }], todos: () => [{ id: 3, text: '回覆宇祥' }] };
  let clock = new Date(2026, 11, 9, 3, 59).getTime();
  const sent = [];
  // 用 extras 裡那一份（API 才是同一個），換成測試用的時鐘和資料。
  const b = extras.briefing;
  Object.assign(b.o, { tasks, planner: () => planner, nightDir: () => nightDir, nightState: () => path.join(root, 'nightshift-state.json'), push: (c) => sent.push(c) });
  b.now = () => clock;

  await t('B 早報解析：YouTube 每支一行、LinkedIn 那一行、要你處理的事', async () => {
    const p = nightPosts(fs.readFileSync(path.join(nightDir, '2026-12-08', '早報.txt'), 'utf8'));
    assert.deepEqual(p.youtube.map((v) => [v.kind, v.title]), [['長片', 'Claude Code Skills vs MCP vs Hooks'], ['Short', 'MCP Server Ate 12,496 Tokens']]);
    assert.match(p.linkedin[0], /沒發也沒互動/);
    assert.deepEqual(p.stuck, ['1. LinkedIn 要重新登入。']);
  });

  await t('B 04:00 到了才推一次、同一天不重推，卡片內容齊全', async () => {
    assert.equal(await b.tick(), false);
    clock = new Date(2026, 11, 9, 4, 0, 10).getTime();
    const c = await b.tick();
    assert.ok(c);
    assert.equal(await b.tick(), false, '同一天只送一次');
    assert.equal(sent.length, 1);
    assert.equal(c.title, '晨間簡報 12/9（週三）');
    assert.match(c.summary, /YouTube 2 支.*工作完成 1、失敗 1.*今天提醒 1.*待決定 \d/);
    const sec = Object.fromEntries(c.sections.map((s) => [s.key, s]));
    assert.match(sec.night.lines.map((l) => l.text).join('\n'), /長片：「Claude Code Skills vs MCP vs Hooks」/);
    assert.match(sec.night.lines.map((l) => l.text).join('\n'), /數字與早報 沒做完/);
    assert.ok(sec.night.lines.some((l) => l.warn && /重新登入/.test(l.text)));
    assert.deepEqual(sec.tasks.lines.map((l) => l.text), ['完成：「整理會議記錄」', '失敗：「掃描弱點」（登入過期）', '進行中：「寫週報」']);
    assert.deepEqual(sec.today.lines.map((l) => l.text), ['10:00 提醒：跟 MIA 開會', '待辦：回覆宇祥']);
    assert.match(c.speech, /晨間簡報/);
    assert.match(c.full, /夜班早報/);
  });

  await t('B 找不到的欄位寫沒有資料，原因列在 missing', async () => {
    clock = new Date(2026, 11, 11, 4, 1).getTime();
    const c = b.make(clock, false);
    assert.ok(c.missing.some((m) => /2026-12-10 晚上的早報/.test(m)));
    assert.ok(c.sections[0].lines.some((l) => l.text === 'YouTube：沒有資料'));
  });

  await t('B API：要簽章、看今天的卡、改時間、馬上重做', async () => {
    clock = new Date(2026, 11, 9, 8, 0).getTime();
    assert.equal((await call(null, 'GET', '/phone/briefing')).status, 401);
    const r = await call(dev, 'GET', '/phone/briefing');
    assert.equal(r.status, 200);
    assert.equal(r.body.card.id, '2026-12-09');
    assert.equal(r.body.preview, false);
    assert.equal((await call(dev, 'POST', '/phone/briefing/settings', { at: '25:00' })).status, 400);
    const s = await call(dev, 'POST', '/phone/briefing/settings', { at: '9:30' });
    assert.deepEqual(s.body.settings, { at: '09:30', enabled: true });
    assert.equal((await call(dev, 'GET', '/phone/briefing/list')).body.cards[0].id, '2026-12-09');
    const n = await call(dev, 'POST', '/phone/briefing/now', {});
    assert.equal(n.status, 200);
    assert.equal(sent.length, 1, '沒說要推就不推');
  });
}

// ── C. 主機狀態燈 ────────────────────────────────────────────────
await t('C 都正常：DGX 細節、網站場次、兩台 Jarvis，顯示 DGX 現在給誰用', async () => {
  assert.equal((await call(null, 'GET', '/phone/hosts')).status, 401);
  const r = await call(dev, 'POST', '/phone/hosts/check', {});
  assert.equal(r.status, 200);
  assert.equal(r.body.summary.text, '5 項都正常');
  assert.equal(r.body.owner.who, '即時翻譯');
  assert.match(r.body.owner.text, /18:00 起讓給台電法律案/);
  const dgx = r.body.checks[0];
  assert.equal(dgx.id, 'dgx');
  assert.ok(dgx.details.some((d) => d.label === '翻譯（Gemma）' && d.value === '正常回應'));
  assert.ok(r.body.checks.find((x) => x.id === 'translate').details.some((d) => d.label === '正在進行的場次' && d.value === '2'));
});

await t('C 異常要連續兩次才推、同一個問題不重推、恢復時推一次', async () => {
  pushes.length = 0;
  hostWorld.sites = 502;
  hostClock += 5 * 60000; await extras.hosts.check();
  assert.equal(alerts().length, 0, '第一次失敗先不推');
  assert.equal(extras.hosts.view().checks.find((x) => x.id === 'translate').statusText, '剛剛沒回應，再確認中');
  hostClock += 5 * 60000; await extras.hosts.check();
  assert.equal(alerts().length, 2, '兩個網站各推一次');
  assert.match(alerts()[0].payload.aps.alert.title, /^異常：/);
  assert.equal(alerts()[0].payload.kind, 'hosts');
  hostClock += 5 * 60000; await extras.hosts.check();
  assert.equal(alerts().length, 2, '同一個問題不重推');
  assert.equal(extras.hosts.view().summary.bad, 2);
  hostWorld.sites = 200;
  hostClock += 5 * 60000; await extras.hosts.check();
  assert.equal(alerts().length, 4);
  assert.match(alerts()[3].payload.aps.alert.title, /^恢復正常：/);
});

await t('C 晚上讓給台電法律案：模型服務停著不算異常；白天停著才算', async () => {
  pushes.length = 0;
  hostWorld.dgx = 'engines-off';
  hostClock = new Date(2026, 11, 9, 23, 0).getTime();
  let v = await extras.hosts.check(); hostClock += 5 * 60000; v = await extras.hosts.check();
  assert.equal(v.owner.who, '台電法律案');
  assert.match(v.owner.text, /06:15 還給即時翻譯/);
  assert.equal(v.checks[0].state, 'ok');
  assert.ok(v.checks[0].details.some((d) => /讓出時段，正常/.test(d.value)));
  assert.equal(alerts().length, 0);
  hostClock = new Date(2026, 11, 10, 7, 0).getTime();
  await extras.hosts.check(); hostClock += 5 * 60000; v = await extras.hosts.check();
  assert.equal(v.checks[0].state, 'bad');
  assert.match(v.checks[0].text, /語音辨識.*沒回應/);
  assert.equal(alerts().length, 1);
  hostWorld.dgx = 'down';
  hostClock += 5 * 60000; v = await extras.hosts.check();
  assert.match(v.checks[0].text, /連不上 DGX/);
  assert.equal(alerts().length, 1, '還是同一台異常，不重推');
  hostWorld.dgx = 'ok';
  hostClock += 5 * 60000; await extras.hosts.check();
});

await t('C 設定關掉（例如 Mac 那台）：不檢查，API 回 404 讓 App 改看另一台', async () => {
  const { HostWatch } = await import('../phone-hosts.mjs');
  const off = new HostWatch({ dir: root, cfg: () => ({ enabled: false }), run: hostRun });
  off.start();
  assert.equal(off.timer, null);
  assert.equal(await off.routes()('GET', '/phone/hosts'), null);
});

// ── D. 手機遠端看螢幕 ────────────────────────────────────────────
await t('D 看螢幕：要簽章、回傳截圖和電腦前有沒有人', async () => {
  assert.equal((await call(null, 'GET', '/phone/screen?display=1')).status, 401);
  const r = await call(dev, 'GET', '/phone/screen?display=2');
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.total, r.body.display, r.body.width, r.body.height, r.body.jpeg], [2, 2, 1920, 1080, 'AAAA']);
  assert.equal(r.body.user.active, false);
  assert.match(r.body.user.text, /沒人在用（閒置 10 分鐘）/);
  assert.equal((await call(dev, 'GET', '/phone/screen?display=9')).status, 503);
  assert.ok(screenWorld.notes.some((n) => /正在看/.test(n)), '電腦上會跳通知');
});

await t('D 點擊：手機圖上的位置換算到實際截圖、做完回新截圖、電腦上跳通知', async () => {
  screenWorld.did.length = 0;
  const r = await call(dev, 'POST', '/phone/screen/click', { display: 1, x: 195, y: 108, shotWidth: 390, shotHeight: 219.4 });
  assert.equal(r.status, 200);
  assert.equal(r.body.jpeg, 'AAAA');
  assert.deepEqual(screenWorld.did[0], ['click', 960, 532, 'left', 1]);
  assert.ok(screenWorld.notes.some((n) => /點了一下（螢幕 1）/.test(n)));
  assert.equal((await call(dev, 'POST', '/phone/screen/click', { x: 500, y: 1, shotWidth: 390, shotHeight: 200 })).status, 400, '點在圖外面');
});

await t('D 電腦前有人在用就先擋、按「還是要送」才做；夜班在操作畫面、鎖定一律擋', async () => {
  screenWorld.did.length = 0;
  screenWorld.idle = 5;
  await sleep(450);
  const r = await call(dev, 'POST', '/phone/screen/click', { x: 10, y: 10, shotWidth: 390, shotHeight: 219 });
  assert.equal(r.status, 409);
  assert.equal(r.body.userActive, true);
  assert.match(r.body.error, /電腦前有人在用（5 秒前動過滑鼠鍵盤）/);
  assert.equal(screenWorld.did.length, 0);
  const f = await call(dev, 'POST', '/phone/screen/click', { x: 10, y: 10, shotWidth: 390, shotHeight: 219, force: true });
  assert.equal(f.status, 200);
  assert.equal(screenWorld.did.length, 1);
  screenWorld.own = true;                     // 是 Jarvis 自己剛動過的，不算有人
  await sleep(450);
  assert.equal((await call(dev, 'POST', '/phone/screen/key', { keys: 'enter' })).status, 200);
  screenWorld.own = false; screenWorld.idle = 600;
  screenWorld.busy = '夜班正在操作畫面';
  await sleep(450);
  const b = await call(dev, 'POST', '/phone/screen/click', { x: 10, y: 10, shotWidth: 390, shotHeight: 219, force: true });
  assert.equal(b.status, 409);
  assert.match(b.body.error, /夜班正在操作畫面/);
  screenWorld.busy = ''; screenWorld.locked = true;
  assert.equal((await call(dev, 'POST', '/phone/screen/type', { text: 'x', force: true })).status, 409);
  screenWorld.locked = false;
});

await t('D 打字：送得出去，內容不進紀錄；不能送的按鍵擋掉', async () => {
  screenWorld.did.length = 0; logs.length = 0;
  await sleep(450);
  const r = await call(dev, 'POST', '/phone/screen/type', { text: '機密密碼123', enter: true });
  assert.equal(r.status, 200);
  assert.deepEqual(screenWorld.did, [['type', '機密密碼123'], ['keys', 'enter']]);
  assert.ok(logs.some((l) => /手機遠端：打字/.test(l)));
  assert.ok(!logs.some((l) => l.includes('機密密碼123')), '打的字不能出現在紀錄');
  assert.ok(!screenWorld.notes.some((l) => l.includes('機密密碼123')), '也不出現在通知');
  await sleep(450);
  assert.equal((await call(dev, 'POST', '/phone/screen/key', { keys: 'ctrl+alt+delete' })).status, 400);
  assert.equal((await call(dev, 'POST', '/phone/screen/type', { text: '' })).status, 400);
});

// ── F. 一鍵語音捷徑 ──────────────────────────────────────────────
await t('F 問 Jarvis：要簽章、送進大腦、等到回答一起帶回去；等不到就回沒答完', async () => {
  assert.equal((await call(null, 'POST', '/phone/ask', { text: '今天天氣' })).status, 401);
  const heard = [];
  const onMsg = (m) => { heard.push(m); setTimeout(() => phone.answer(m, '今天台北晴，最高 22 度。'), 200); };
  phone.on('message', onMsg);
  const r = await call(dev, 'POST', '/phone/ask', { text: '今天天氣怎樣', cid: 'siri-1', wait: 5 });
  assert.equal(r.status, 200);
  assert.equal(r.body.answered, true);
  assert.equal(r.body.reply, '今天台北晴，最高 22 度。');
  assert.equal(heard[0].text, '今天天氣怎樣');
  assert.equal(heard[0].userId, 'phone:' + dev.id, '回答送回手機這邊');
  phone.off('message', onMsg);
  const slow = await call(dev, 'POST', '/phone/ask', { text: '幫我查一下', wait: 0.5 });
  assert.equal(slow.body.answered, false);
  assert.equal((await call(dev, 'POST', '/phone/ask', { text: '  ' })).status, 400);
});

// ── E. 小工具摘要、即時動態 ──────────────────────────────────────
await t('E 小工具摘要：要簽章、工作數、待決定、主機狀態；數字變了送背景推播（不跳通知）', async () => {
  assert.equal((await call(null, 'GET', '/phone/summary')).status, 401);
  pushes.length = 0;
  const task = liveTasks.start('長時間的報告', '寫報告');
  await sleep(120);
  const r = await call(dev, 'GET', '/phone/summary');
  assert.equal(r.status, 200);
  assert.equal(r.body.running, 1);
  assert.deepEqual(r.body.runningTitles, ['長時間的報告']);
  assert.equal(typeof r.body.pending, 'number');
  assert.equal(r.body.hosts.total, 5);
  const bg = pushes.filter((x) => x.headers['apns-push-type'] === 'background');
  assert.equal(bg.length, 1);
  assert.equal(bg[0].headers['apns-priority'], '5');
  assert.equal(bg[0].payload.aps['content-available'], 1);
  assert.equal(bg[0].payload.aps.alert, undefined, '背景推播不跳通知');
  assert.equal(bg[0].payload.summary.running, 1);
  task.__keep = true;
});

await t('E 即時動態：權杖要簽章、跑超過兩分鐘遠端開始、每步更新（節流）、做完結束', async () => {
  const task = liveTasks.running()[0];
  assert.equal((await call(null, 'POST', '/phone/activity', { kind: 'start-token', token: 'cd'.repeat(32) })).status, 401);
  assert.equal((await call(dev, 'POST', '/phone/activity', { kind: 'start-token', token: 'not hex' })).status, 400);
  assert.equal((await call(dev, 'POST', '/phone/activity', { kind: 'start-token', token: 'cd'.repeat(32) })).status, 200);
  pushes.length = 0;
  extras.glance.scan();
  await sleep(20);
  assert.equal(pushes.filter((x) => x.headers['apns-push-type'] === 'liveactivity').length, 0, '還沒跑滿兩分鐘');
  glanceClock = Date.now() + 121000;
  extras.glance.scan();
  await sleep(20);
  const start = pushes.find((x) => x.headers['apns-push-type'] === 'liveactivity');
  assert.ok(start);
  assert.equal(start.headers['apns-topic'], 'uk.marktsai.jarvis.push-type.liveactivity');
  assert.equal(start.payload.aps.event, 'start');
  assert.equal(start.payload.aps['attributes-type'], 'JarvisTaskAttributes');
  assert.equal(start.payload.aps.attributes.task, 't' + task.id);
  assert.equal(start.payload.aps['content-state'].title, '長時間的報告');
  extras.glance.scan();
  await sleep(20);
  assert.equal(pushes.filter((x) => x.payload.aps.event === 'start').length, 1, '同一件只開一次');
  // App 把更新權杖交回來，之後每一步更新
  assert.equal((await call(dev, 'POST', '/phone/activity', { kind: 'update-token', task: 't' + task.id, token: 'ef'.repeat(32) })).status, 200);
  const first = pushes.filter((x) => x.payload.aps.event === 'update');
  assert.equal(first.length, 1);
  assert.equal(first[0].headers['apns-priority'], '5');
  glanceWorkers[glanceWorkers.length - 1].emit('tool', 'Read', { file_path: 'C:\\x\\報告.md' });
  await sleep(20);
  assert.equal(pushes.filter((x) => x.payload.aps.event === 'update').length, 1, '20 秒內不重複更新');
  glanceClock += 21000;
  extras.glance.scan();
  await sleep(20);
  const ups = pushes.filter((x) => x.payload.aps.event === 'update');
  assert.equal(ups.length, 2, '節流過了就補送');
  assert.equal(ups[1].payload.aps['content-state'].step, '讀 報告.md');
  glanceWorkers[glanceWorkers.length - 1].emit('done', { ok: true, result: '好了' });
  await sleep(20);
  const end = pushes.find((x) => x.payload.aps.event === 'end');
  assert.ok(end);
  assert.equal(end.payload.aps['content-state'].statusText, '完成');
  assert.ok(end.payload.aps['dismissal-date'] > end.payload.aps.timestamp);
  assert.equal(extras.glance.state().acts['t' + task.id], undefined);
});

// ── 結束 ─────────────────────────────────────────────────────────
phone.stop();
extras.stop?.();
console.log(`\n${passed} 項通過`);
process.exit(0);
