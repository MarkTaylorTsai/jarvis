// 斷線自動重連（node test/reconnecttest.mjs）：判斷哪些錯誤要等、指數退避、撐多久，
// 大腦斷線後在同一個工作階段接著做、等太久才放棄、等的時候可以打斷，背景工作等網路時不算逾時，手機清單顯示「等網路重連中」。
// 不連網路、不開 Claude：大腦的訊息串流用假的。
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { isTransient, backoff, limitMs, cliRetries, Retry, RESUME_NOTE, WAITING_TEXT } from '../reconnect.mjs';
import { Brain } from '../brain.mjs';
import { Tasks, describeTask } from '../tasks.mjs';
import { taskBoard } from '../phone-tasks.mjs';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('通過  ' + name); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 假的 Agent SDK 串流：push() 塞訊息進去，throw() 讓它出錯，不會自己結束。
function fakeQ() {
  const box = [];
  let wake = null, err = null;
  const q = {
    push(...m) { box.push(...m); if (wake) { const w = wake; wake = null; w(); } },
    throw(e) { err = e; if (wake) { const w = wake; wake = null; w(); } },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (err) throw err;
        if (!box.length) await new Promise((r) => { wake = r; });
        if (err) throw err;
        while (box.length) yield box.shift();
      }
    },
    async interrupt() {}, close() {},
  };
  return q;
}
const S = 'sess-1';
const netFail = () => [
  { type: 'assistant', error: 'unknown', parent_tool_use_id: null, session_id: S, message: { content: [{ type: 'text', text: 'API Error: Connection error.' }] } },
  { type: 'result', subtype: 'success', is_error: true, result: 'API Error: Connection error.', session_id: S },
];
const okReply = (text = '做好了') => [
  { type: 'stream_event', parent_tool_use_id: null, session_id: S, event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } },
  { type: 'result', subtype: 'success', is_error: false, result: text, session_id: S },
];
// 開一個大腦、接上假的串流，記下它發出的事件。
function rig(cfg = {}) {
  const b = new Brain({ reconnectBaseMs: 20, ...cfg }, null, { role: 'worker' });
  const q = fakeQ();
  b.q = q;
  b.epoch = 1;
  const ev = [];
  for (const k of ['reconnecting', 'reconnected', 'done', 'error', 'closed']) b.on(k, (x) => ev.push([k, x]));
  b.loop(q, 1);
  return { b, q, ev, of: (k) => ev.filter((e) => e[0] === k).map((e) => e[1]) };
}

await t('哪些錯誤要等網路', () => {
  assert.equal(isTransient('unknown', 'API Error: Connection error.'), true);
  assert.equal(isTransient(null, 'Request timed out.'), true);
  assert.equal(isTransient('server_error', ''), true);
  assert.equal(isTransient('overloaded', 'Overloaded'), true);
  assert.equal(isTransient(null, 'API Error: 529 {"type":"overloaded_error"}'), true);
  assert.equal(isTransient(null, 'fetch failed: getaddrinfo ENOTFOUND api.anthropic.com'), true);
  assert.equal(isTransient('rate_limit', 'Claude AI usage limit reached|1765400000'), false, '用量上限不是網路問題');
  assert.equal(isTransient(null, 'You have hit your usage limit · resets 5pm'), false);
  assert.equal(isTransient('authentication_failed', 'Invalid API key · Please run /login'), false);
  assert.equal(isTransient('invalid_request', 'prompt is too long'), false);
  assert.equal(isTransient(null, '步驟太多'), false);
});

await t('指數退避：一開始幾秒，越等越久，最多 5 分鐘一次；至少撐 30 分鐘', () => {
  const mid = () => 0.5;
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 12].map((n) => backoff(n, mid)), [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000]);
  assert.equal(limitMs({}), 35 * 60000);
  assert.equal(limitMs({ reconnectMinutes: 5 }), 30 * 60000, '設太短也至少 30 分鐘');
  assert.equal(limitMs({ reconnectMinutes: 90 }), 90 * 60000);
  assert.equal(cliRetries({}), '60');
  // 照預設一路等下去，放棄之前一定已經過了 30 分鐘
  let now = 0;
  const r = new Retry({}, () => now);
  let s, n = 0;
  while ((s = r.schedule())) { now += s.delay; n++; }
  assert.ok(now >= 30 * 60000, `只撐了 ${now / 60000} 分鐘`);
  assert.ok(n >= 8 && n < 30, `重試了 ${n} 次`);
});

await t('大腦斷線：不算失敗，網路回來在同一個工作階段接著做', async () => {
  const { b, q, ev, of } = rig();
  b.send('整理報告');
  b.waiting.length = 0;                  // 假裝已經送進去了
  q.push({ type: 'system', subtype: 'init', session_id: S }, ...netFail());
  await sleep(5);
  assert.equal(of('done').length, 0, '斷線不能直接回報失敗');
  assert.equal(b.busy, true);
  assert.equal(of('reconnecting')[0].first, true);
  assert.ok(b.netWait, '要記得正在等網路');
  assert.equal(b.sessionId, S);
  await sleep(60);
  assert.deepEqual(b.waiting, [RESUME_NOTE], '網路回來要叫它接著做，不是重送原本的指示');
  b.waiting.length = 0;
  q.push(...okReply());
  await sleep(5);
  assert.equal(of('reconnected').length, 1);
  const d = of('done');
  assert.equal(d.length, 1);
  assert.equal(d[0].ok, true);
  assert.equal(b.busy, false);
  assert.equal(b.netWait, null);
  assert.ok(!ev.some((e) => e[0] === 'error' || e[0] === 'closed'));
});

await t('連續斷好幾次：每次等更久，最後接著做完', async () => {
  const { b, q, of } = rig();
  b.send('跑測試');
  for (let i = 0; i < 3; i++) { q.push(...netFail()); await sleep(5); }
  const w = of('reconnecting');
  assert.equal(w.length, 3);
  assert.ok(w[2].delay > w[0].delay, '後面要等比較久');
  assert.equal(of('done').length, 0);
  q.push(...okReply());
  await sleep(5);
  assert.equal(of('done')[0].ok, true);
});

await t('等超過時限才放棄，並說明等了多久', async () => {
  const { b, q, of } = rig({ reconnectMinutes: 30 });
  let now = 1e12;
  b.retry.now = () => now;
  b.send('部署');
  q.push(...netFail());
  await sleep(5);
  assert.equal(of('done').length, 0);
  now += 31 * 60000;
  q.push(...netFail());
  await sleep(5);
  const d = of('done');
  assert.equal(d.length, 1);
  assert.equal(d[0].ok, false);
  assert.match(d[0].error, /等了 31 分鐘/);
  assert.equal(b.busy, false);
});

await t('等網路的時候可以打斷，打斷就不再重試', async () => {
  const { b, q, of } = rig({ reconnectBaseMs: 200 });
  b.send('查資料');
  q.push(...netFail());
  await sleep(5);
  await b.interrupt();
  assert.equal(of('done')[0].interrupted, true);
  assert.equal(b.busy, false);
  await sleep(300);
  assert.equal(b.waiting.length, 1, '打斷之後不能再送「接著做」');   // 只有一開始 send 的那則
});

await t('用量上限、登入過期：照原本直接回報，不等網路', async () => {
  const { b, q, of } = rig();
  b.send('a');
  q.push({ type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|1765400000', session_id: S });
  await sleep(5);
  assert.equal(of('reconnecting').length, 0);
  assert.equal(of('done')[0].ok, false);
  b.send('b');
  q.push({ type: 'assistant', error: 'authentication_failed', parent_tool_use_id: null, session_id: S, message: { content: [] } },
    { type: 'result', subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login', session_id: S });
  await sleep(5);
  assert.equal(of('reconnecting').length, 0);
  assert.equal(of('done')[1].login, true);
});

await t('Claude Code 自己在重試 API 時也顯示等網路，回來就收掉', async () => {
  const { b, q, of } = rig();
  b.send('a');
  q.push({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 60, retry_delay_ms: 600, error_status: null, error: 'unknown', session_id: S });
  q.push({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 60, retry_delay_ms: 1200, error_status: null, error: 'unknown', session_id: S });
  await sleep(5);
  assert.equal(of('reconnecting').length, 1, '同一段斷線只通知一次');
  assert.equal(b.netWait.attempt, 2);
  q.push(...okReply());
  await sleep(5);
  assert.equal(of('reconnected').length, 1);
  assert.equal(of('done')[0].ok, true);
});

await t('工作階段整個掛掉：用 resume 接回同一段對話，叫它接著做', async () => {
  const { b, q, of } = rig();
  let resumed = null;
  b.start = (r) => { resumed = r; };
  b.send('a');
  q.push({ type: 'system', subtype: 'init', session_id: S });
  await sleep(5);
  q.throw(new Error('socket hang up'));
  await sleep(60);
  assert.equal(resumed, S);
  assert.ok(b.waiting.includes(RESUME_NOTE));
  assert.equal(of('error').length, 0);
  assert.equal(of('closed').length, 0);
});

await t('備援鏈前面的模型不原地等（讓備援接手）', async () => {
  const { b, q, of } = rig();
  b.longRetry = false;
  b.send('a');
  q.push(...netFail());
  await sleep(5);
  assert.equal(of('reconnecting').length, 0);
  assert.equal(of('done')[0].ok, false);
  assert.equal(b.env().CLAUDE_CODE_MAX_RETRIES, undefined);
  assert.equal(new Brain({}, null, {}).env().CLAUDE_CODE_MAX_RETRIES, '60', '一般情況拉高 Claude Code 的重試次數（小幫手也吃）');
});

await t('背景工作等網路：不算逾時、顯示等網路重連中，回來後接著算時間', async () => {
  class W extends EventEmitter { start() {} send() {} stop() {} async interrupt() {} }
  let w;
  const tasks = new Tasks({ makeWorker: () => (w = new W()), timeoutMinutes: 0.002 });   // 120 毫秒逾時
  const task = tasks.start('整理資料', '把資料整理好');
  w.emit('reconnecting', { since: Date.now(), attempt: 1, delay: 5000, first: true });
  await sleep(250);
  assert.equal(task.status, 'running', '等網路的時間不能算逾時');
  assert.match(describeTask(task), new RegExp(WAITING_TEXT));
  const item = taskBoard({ tasks }).list().tasks[0];
  assert.equal(item.waiting, WAITING_TEXT);
  assert.equal(item.statusText, WAITING_TEXT);
  assert.equal(item.status, 'running', '手機上不能顯示失敗');
  w.emit('reconnected', { ms: 250 });
  assert.equal(task.net, null);
  assert.ok(task.steps.some((s) => s.label.startsWith('網路恢復')));
  await sleep(250);
  assert.equal(task.status, 'failed', '網路回來之後照常計時');
});

await t('派給另一台的工作：連線斷了顯示等網路重連中', () => {
  const peer = Object.assign(new EventEmitter(), {
    o: { peerName: 'Mac' }, online: () => false,
    state: { sent: [{ n: 1, id: 'x', title: '在 Mac 建置', status: 'running', started: Date.now() - 1000, ended: 0 }] },
    sentTask(n) { return this.state.sent.find((s) => s.n === n) || null; },
  });
  const board = taskBoard({ tasks: new Tasks({ makeWorker: () => null }), peer: () => peer });
  const item = board.list().tasks[0];
  assert.equal(item.where, 'peer');
  assert.equal(item.waiting, WAITING_TEXT);
  assert.equal(board.detail('p1').waiting, WAITING_TEXT);
});

console.log(`\n斷線自動重連：${passed} 項全部通過`);
process.exit(0);
