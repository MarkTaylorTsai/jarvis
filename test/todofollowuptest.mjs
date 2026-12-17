// 每日待辦追蹤（node test/todofollowuptest.mjs）：到時間才傳、一天一次、重開不重傳、晚開機當天補傳、沒有待辦不傳、
// 訊息格式（編號、空行、沒有 markdown 符號）、背景工作進度、手機 API（列表、完成、改回、留言轉給 Jarvis、設定）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Planner } from '../planner.mjs';
import { TodoFollowup, parseSuggestions, suggestPrompt, ageText } from '../todo-followup.mjs';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('通過  ' + name); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-todofollow-'));
const at = (s) => new Date(s).getTime();

let clock = at('2026-12-18T07:00:00');
const planner = new Planner(root);
const sent = [];
const fakeTasks = { list: [], get(id) { return this.list.find((x) => x.id === id) || null; } };
const make = (extra = {}) => new TodoFollowup({ dir: root, planner: () => planner, tasks: fakeTasks, now: () => clock, defaults: { at: '08:30' },
  send: async (text, f) => { sent.push({ text, f }); return ['手機 App', 'LINE']; }, ...extra });
let f = make();

await t('沒有待辦：到時間也不傳，但當天算處理過了', async () => {
  clock = at('2026-12-17T08:31:00');
  const r = await f.tick();
  assert.equal(r.sent, false);
  assert.equal(sent.length, 0);
  assert.equal(f.state.lastDay, '2026-12-17');
});

await t('時間還沒到不傳', async () => {
  planner.addTodo('宇祥商城分潤連結做完交驗收', { source: 'voice' });
  clock = at('2026-12-18T08:29:00');
  assert.equal(await f.tick(), false);
  assert.equal(sent.length, 0);
});

await t('到時間傳一次，訊息有編號、空行、進度和建議，沒有 markdown', async () => {
  const b = planner.addTodo('家家記帳 iOS 版面修正，派給 Mac 用模擬器測');
  planner.data.todos.find((x) => x.id === b.id).added = at('2026-12-10T10:00:00');
  planner.save();
  clock = at('2026-12-18T08:30:10');
  const r = await f.tick();
  assert.equal(r.sent, true);
  assert.equal(sent.length, 1);
  const text = sent[0].text;
  assert.match(text, /還有 2 件沒完成/);
  assert.match(text, /\n\n1\. 家家記帳 iOS 版面修正，派給 Mac 用模擬器測（放了 7 天）\n進度：還沒有人動手\n建議：.*Mac/);
  assert.match(text, /\n\n2\. 宇祥商城/);
  assert.doesNotMatch(text, /[*#`]/);
  assert.deepEqual(planner.followup().items.map((x) => x.n), [1, 2]);
  assert.equal(planner.followup().items[0].id, b.id);
});

await t('同一天不再傳；重開（新的物件讀同一個檔）也不傳', async () => {
  clock = at('2026-12-18T12:00:00');
  assert.equal(await f.tick(), false);
  f = make();
  assert.equal(await f.tick(), false);
  assert.equal(sent.length, 1);
});

await t('隔天電腦晚開機：當天補傳一次', async () => {
  clock = at('2026-12-19T15:40:00');
  const r = await f.tick();
  assert.equal(r.sent, true);
  assert.equal(sent.length, 2);
  assert.equal(f.state.history.at(-1).why, 'late');
});

await t('模型給的建議會用上，壞掉的 JSON 退回預設建議', async () => {
  assert.deepEqual(parseSuggestions('好的\n{"3": "要我派背景工作嗎？", "x": 1}'), { 3: '要我派背景工作嗎？' });
  assert.equal(parseSuggestions('not json'), null);
  assert.match(suggestPrompt([{ id: 3, text: 'a', age: '剛加的', progress: '還沒有人動手' }]), /#3「a」/);
  const id = planner.todos()[0].id;
  const g = make({ suggest: async () => ({ [id]: '**要我直接派背景工作處理嗎？**' }) });
  const r = await g.run(at('2026-12-19T16:00:00'));
  assert.match(r.text, /建議：要我直接派背景工作處理嗎？/);
});

await t('連著背景工作：進度寫狀態；重開後編號對不上就不亂認', async () => {
  const id = planner.todos()[1].id;
  fakeTasks.list.push({ id: 5, title: '分潤連結', status: 'running', started: 1000, steps: [{ label: '跑測試' }] });
  planner.updateTodo(id, { task: fakeTasks.list[0] });
  let row = f.list(1000 + 120000).open.find((x) => x.id === id);
  assert.match(row.progress, /背景工作 #5「分潤連結」進行中.*跑測試/);
  assert.match(row.suggestion, /做完時/);
  fakeTasks.list[0].started = 999;   // 重開後同一個編號是別的工作
  row = f.list().open.find((x) => x.id === id);
  assert.match(row.progress, /看不到它的結果/);
});

await t('手機 API：列表、新增、完成、改回、留言轉給 Jarvis、設定', async () => {
  const forwarded = [];
  const r = f.routes({ forward: async (dev, text) => { forwarded.push({ dev, text }); return 42; } });
  const body = (o) => Buffer.from(JSON.stringify(o));
  let x = await r('GET', '/phone/todos', {}, 'dev1');
  assert.equal(x.code, 200);
  assert.equal(x.body.open.length, 2);
  assert.equal(x.body.settings.at, '08:30');
  x = await r('POST', '/phone/todos', {}, 'dev1', body({ text: '寄出合約' }));
  const nid = x.body.item.id;
  assert.equal(x.body.item.source, 'phone');
  x = await r('POST', `/phone/todos/${nid}/done`, {}, 'dev1', body({}));
  assert.ok(x.body.item.done);
  x = await r('GET', '/phone/todos', {}, 'dev1');
  assert.ok(x.body.done.some((d) => d.id === nid));
  x = await r('POST', `/phone/todos/${nid}/reopen`, {}, 'dev1', body({}));
  assert.equal(x.body.item.done, null);
  x = await r('POST', `/phone/todos/${nid}/comment`, {}, 'dev1', body({ text: '照你說的做' }));
  assert.equal(x.body.forwarded, true);
  assert.equal(forwarded[0].dev, 'dev1');
  assert.match(forwarded[0].text, new RegExp(`^〔待辦 #${nid}「寄出合約」的留言〕照你說的做`));
  assert.equal(planner.todo(nid).notes.at(-1).by, 'me');
  x = await r('POST', '/phone/todos/settings', {}, 'dev1', body({ at: '9:05' }));
  assert.equal(x.body.settings.at, '09:05');
  x = await r('POST', '/phone/todos/settings', {}, 'dev1', body({ at: '25:00' }));
  assert.equal(x.code, 400);
  x = await r('POST', '/phone/todos/999/done', {}, 'dev1', body({}));
  assert.equal(x.code, 404);
  assert.equal(await r('GET', '/phone/other', {}, 'dev1'), null);
});

await t('改時間之後照新時間；關掉就不傳', async () => {
  clock = at('2026-12-20T08:40:00');
  assert.equal(await f.tick(), false);          // 改成 09:05 了
  clock = at('2026-12-20T09:06:00');
  f.setSettings({ enabled: false });
  assert.equal(await f.tick(), false);
  f.setSettings({ enabled: true });
  assert.equal((await f.tick()).sent, true);
});

await t('手動觸發檔：新的 token 傳一次，同一個 token 不再傳', async () => {
  const n = sent.length;
  fs.writeFileSync(path.join(root, 'todo-followup-now.json'), JSON.stringify({ token: 'a1' }));
  clock = at('2026-12-21T05:00:00');
  assert.equal((await f.tick()).sent, true);
  assert.equal(sent.length, n + 1);
  assert.equal(await f.tick(), false);          // 同一個 token、今天也傳過了
  f = make();
  assert.equal(await f.tick(), false);          // 重開也一樣
  assert.equal(sent.length, n + 1);
});

await t('放了多久的說法', async () => {
  assert.equal(ageText(0, 60000), '剛加的');
  assert.equal(ageText(0, 3 * 3600000), '3 小時前加的');
  assert.equal(ageText(0, 2 * 86400000 + 5), '放了 2 天');
});

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n全部 ${passed} 項通過`);
