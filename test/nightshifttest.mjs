// 夜班的測試（npm run nightshifttest）：時段、閒置才動手、使用者回來就停並還原畫面、段落接力、早報只送一次。
// 不需要 Electron、網路或 Claude：工作者、時鐘、滑鼠鍵盤狀態都用假的。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { NightShift, nightOf, atOfNight, nightConfig } from '../nightshift.mjs';

let passed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

class FakeWorker extends EventEmitter {
  constructor(opts, list) { super(); this.opts = opts; this.sent = []; this.stopped = false; this.interrupted = false; list.push(this); }
  start() {}
  send(x) { this.sent.push(x); }
  async interrupt() { this.interrupted = true; }
  stop() { this.stopped = true; }
  finish(ok = true, text = '摘要') { this.emit('text', text); this.emit('done', { ok, result: text }); }
}

function rig({ clock, enabled = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-night-'));
  const now = { t: clock };
  const env = { idle: 3600, busy: '', input: '', workers: [], screen: [], sent: [], holds: [] };
  const ns = new NightShift({
    cfg: () => ({ nightshift: { enabled, playbook: 'P.md', logDir: path.join(dir, 'log') } }),
    stateFile: path.join(dir, 'state.json'),
    now: () => now.t,
    host: {
      makeWorker: (o) => new FakeWorker(o, env.workers),
      canAct: () => env.busy,
      idleSeconds: () => env.idle,
      userInput: () => env.input,
      hold: (r) => env.holds.push(r),
      screen: async (m) => { env.screen.push(m); return m; },
      send: async (x) => { env.sent.push(x); },
    },
  });
  return { ns, now, env, dir };
}
const at = (s) => new Date(s).getTime();
const flush = () => new Promise((r) => setTimeout(r, 0));

t('時段：21:00～04:00 跨日，凌晨算前一晚', () => {
  assert.equal(nightOf(at('2026-12-06T21:00:00'), '21:00', '04:00'), '2026-12-06');
  assert.equal(nightOf(at('2026-12-07T03:59:00'), '21:00', '04:00'), '2026-12-06');
  assert.equal(nightOf(at('2026-12-07T04:00:00'), '21:00', '04:00'), '');
  assert.equal(nightOf(at('2026-12-06T20:59:00'), '21:00', '04:00'), '');
  assert.equal(new Date(atOfNight('2026-12-06', '02:00', '21:00')).getDate(), 7);
  assert.equal(nightConfig({}).enabled, false);
});

t('白天不動；晚上開工：做影片馬上開始，要操作畫面的等閒置', async () => {
  const { ns, now, env } = rig({ clock: at('2026-12-06T15:00:00') });
  await ns.tick();
  assert.equal(env.workers.length, 0);
  now.t = at('2026-12-06T21:01:00');
  env.idle = 60;   // 使用者一分鐘前還在
  await ns.tick();
  assert.deepEqual(env.workers.map((w) => w.opts.screen), [false]);
  assert.match(env.workers[0].sent[0], /段落：make/);
  env.idle = 20 * 60;
  await ns.tick();
  assert.deepEqual(env.workers.map((w) => w.opts.screen), [false, true]);
  assert.match(env.workers[1].sent[0], /段落：linkedin/);
  assert.deepEqual(env.screen, ['save']);
});

t('Jarvis 在忙或鎖定時不操作畫面', async () => {
  const { ns, env } = rig({ clock: at('2026-12-06T22:00:00') });
  env.busy = 'Jarvis 正在忙';
  await ns.tick();
  assert.equal(env.workers.filter((w) => w.opts.screen).length, 0);
});

t('使用者一動就停手、還原畫面；閒置夠久再從紀錄接著做', async () => {
  const { ns, now, env } = rig({ clock: at('2026-12-06T22:00:00') });
  await ns.tick();
  const li = env.workers.find((w) => w.opts.screen);
  env.input = '使用者動了滑鼠鍵盤';
  await new Promise((r) => setTimeout(r, 1300));   // 監看每秒一次
  assert.ok(li.interrupted && li.stopped);
  assert.ok(env.holds.some((h) => h.includes('先停手')));
  assert.deepEqual(env.screen, ['save', 'restore']);
  assert.equal(ns.state.nights['2026-12-06'].phases.linkedin.status, 'pending');
  env.input = ''; env.idle = 30;
  now.t += 60000;
  await ns.tick();
  assert.equal(env.workers.filter((w) => w.opts.screen).length, 1, '還沒閒置夠久，不重開');
  env.idle = 16 * 60;
  await ns.tick();
  const again = env.workers.filter((w) => w.opts.screen);
  assert.equal(again.length, 2);
  assert.match(again[1].sent[0], /第 2 次/);
  assert.match(again[1].sent[0], /不要重複/);
  ns.stop();
});

t('Jarvis 自己動滑鼠讓系統閒置時間歸零，不算使用者在用：下一段照樣開始', async () => {
  const { ns, env } = rig({ clock: at('2026-12-06T22:00:00') });
  await ns.tick();
  env.workers[1].finish();     // LinkedIn 做完；剛才都是 Jarvis 自己在動，系統閒置只有 5 秒
  env.idle = 5;
  await flush(); await ns.tick();
  env.workers[0].finish();
  await flush(); await ns.tick();
  assert.ok(env.workers.some((w) => /段落：upload/.test(w.sent[0])), '沒有使用者動作，不用再等 15 分鐘');
  ns.stop();
});

t('上傳等影片做完；寫早報等前面做完；全部做完就收工、關掉夜班開的視窗', async () => {
  const { ns, env } = rig({ clock: at('2026-12-06T22:00:00') });
  await ns.tick();
  const mk = env.workers[0], li = env.workers[1];
  li.finish();
  await flush(); await ns.tick();
  assert.equal(env.workers.length, 2, '影片還沒好，不上傳');
  mk.finish();
  await flush(); await ns.tick();
  const up = env.workers[2];
  assert.match(up.sent[0], /段落：upload/);
  up.finish();
  await flush(); await ns.tick();
  const wr = env.workers[3];
  assert.match(wr.sent[0], /段落：wrapup/);
  wr.finish();
  await flush(); await ns.tick();
  assert.equal(ns.state.nights['2026-12-06'].closed, true);
  assert.equal(env.screen.at(-1), 'close');
  ns.stop();
});

t('到了 uploadBy 影片還沒好也開始上傳；到了 wrapupBy 還在傳就先停', async () => {
  const { ns, now, env } = rig({ clock: at('2026-12-06T22:00:00') });
  await ns.tick();
  env.workers[1].finish();
  await flush();
  now.t = at('2026-12-07T02:01:00');
  await ns.tick();
  const up = env.workers.find((w) => /段落：upload/.test(w.sent[0]));
  assert.ok(up, '到時間就上傳');
  now.t = at('2026-12-07T03:11:00');
  await ns.tick();
  assert.ok(up.interrupted, '上傳先停');
  assert.ok(env.workers.some((w) => /段落：wrapup/.test(w.sent[0])));
  ns.stop();
});

t('04:00 收工：還在做的停掉', async () => {
  const { ns, now, env } = rig({ clock: at('2026-12-06T22:00:00') });
  await ns.tick();
  now.t = at('2026-12-07T04:00:30');
  await ns.tick();
  assert.ok(env.workers.every((w) => w.stopped));
  assert.equal(env.screen.at(-1), 'close');
});

t('早報：07:30 傳一次，用工作者寫的早報.txt；沒寫就拼一份；不重送', async () => {
  const { ns, now, env, dir } = rig({ clock: at('2026-12-06T22:00:00') });
  await ns.tick();
  now.t = at('2026-12-07T04:01:00');
  await ns.tick();
  fs.writeFileSync(path.join(dir, 'log', '2026-12-06', '早報.txt'), '昨晚發了 1 篇 LinkedIn');
  now.t = at('2026-12-07T07:00:00');
  await ns.tick();
  assert.equal(env.sent.length, 0);
  now.t = at('2026-12-07T07:31:00');
  await ns.tick();
  await ns.tick();
  assert.deepEqual(env.sent, ['昨晚發了 1 篇 LinkedIn']);
  // 隔天：前一晚完全沒跑也要說一聲
  now.t = at('2026-12-08T07:40:00');
  await ns.tick();
  assert.equal(env.sent.length, 2);
  assert.match(env.sent[1], /沒有寫出早報/);
});

t('手動測試：不管時段，照樣等閒置；做完馬上傳早報', async () => {
  const { ns, env, dir } = rig({ clock: at('2026-12-06T11:00:00'), enabled: false });
  const night = ns.runNow({ test: true });
  await ns.tick();
  assert.equal(night, '2026-12-06-test');
  assert.ok(env.workers.every((w) => /測試模式/.test(w.sent[0])));
  for (let i = 0; i < 4; i++) { for (const w of env.workers.filter((x) => !x.stopped && x.listenerCount('done'))) w.finish(); await flush(); await ns.tick(); }
  assert.equal(env.workers.length, 4);
  assert.equal(env.sent.length, 1);
  assert.ok(fs.existsSync(path.join(dir, 'log', night, 'jarvis-排程紀錄.log')));
  ns.stop();
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('✓', name); }
  catch (e) { console.log('✗', name, '\n ', e.stack.split('\n').slice(0, 4).join('\n  ')); }
}
console.log(`\n夜班測試：${passed}/${tests.length} 通過`);
process.exit(passed === tests.length ? 0 : 1);
