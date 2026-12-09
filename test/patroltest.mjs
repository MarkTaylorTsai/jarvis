// 專案巡檢的測試（npm run patroltest）：讀對話紀錄、判斷停在哪裡、該不該送、送了有沒有進展、紀錄和通知。
// 不需要 Electron、網路或 Claude 桌面版：對話列表、判斷結果、送訊息都用假的。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { analyze, classify, listSessions, projectDirName, readTail } from '../sessions.mjs';
import { Patrol, parseVerdict, vetVerdict, patrolConfig, patrolTools, judgePrompt } from '../patrol.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-patrol-'));
let passed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

// ── 假的對話紀錄 ──
let n = 0;
const uid = () => 'u' + (++n);
const ts = (min) => new Date(Date.now() - min * 60000).toISOString();
const prompt = (text, min = 30) => ({ type: 'user', uuid: uid(), timestamp: ts(min), message: { role: 'user', content: text } });
const say = (text, min = 29, stop = 'end_turn') => ({ type: 'assistant', uuid: uid(), timestamp: ts(min), message: { role: 'assistant', stop_reason: stop, content: [{ type: 'text', text }] } });
const use = (name, input = {}, min = 29, id = 'toolu_' + uid()) => ({ type: 'assistant', uuid: uid(), timestamp: ts(min), message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name, input }] } });
const result = (id, text, min = 29) => ({ type: 'user', uuid: uid(), timestamp: ts(min), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
const endMark = (min = 29) => ({ type: 'system', subtype: 'stop_hook_summary', uuid: uid(), timestamp: ts(min) });
const apiErr = (text, min = 29) => ({ type: 'assistant', uuid: uid(), isApiErrorMessage: true, timestamp: ts(min), message: { role: 'assistant', content: [{ type: 'text', text }] } });

t('紀錄：這一輪做完、說了什麼、用了哪些工具', () => {
  const a = analyze([prompt('幫我修登入'), use('Bash', { command: 'npm test', description: '跑測試' }), result('x', 'ok'), say('修好了，要我順便推上去嗎？'), endMark()]);
  assert.equal(a.phase, 'ended');
  assert.equal(a.waiting, false);
  assert.equal(a.lastUser, '幫我修登入');
  assert.match(a.lastText, /要我順便推上去嗎/);
  assert.equal(a.toolCount, 1);
  assert.match(a.tools[0], /Bash：跑測試/);
});

t('紀錄：做到一半（最後是工具結果）算 midturn；最後是 API 錯誤算 error', () => {
  assert.equal(analyze([prompt('做事'), use('Bash', { command: 'x' })]).phase, 'midturn');
  const e = analyze([prompt('做事'), say('開始了', 29, 'tool_use'), apiErr('API Error: Connection lost mid-response.')]);
  assert.equal(e.phase, 'error');
  assert.match(e.apiError, /Connection lost/);
});

t('紀錄：丟到背景的指令還沒回報 = 在等；任務通知進來之後就不等了', () => {
  const id = 'toolu_bg1';
  const base = [prompt('跑長測試'), use('Bash', { command: 'long', run_in_background: true }, 29, id), result(id, 'Command running in background with ID: b123.'), say('跑完我再比較結果。'), endMark()];
  assert.equal(analyze(base).waiting, true);
  const done = [...base, prompt(`<task-notification>\n<task-id>b123</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status></task-notification>`, 5), say('結果比較好了。', 4), endMark(4)];
  const a = analyze(done);
  assert.equal(a.waiting, false);
  assert.match(a.lastUser, /系統通知/);
});

t('分類：剛停下來、正在跑、做到一半很久沒動、在等背景', () => {
  const now = Date.now();
  const ended = { phase: 'ended', waiting: false };
  assert.equal(classify(ended, { now, mtimeMs: now - 3 * 60000 }).kind, 'recent');
  assert.equal(classify(ended, { now, mtimeMs: now - 20 * 60000 }).kind, 'candidate');
  assert.equal(classify({ phase: 'midturn' }, { now, mtimeMs: now - 5 * 60000 }).kind, 'running');
  assert.equal(classify({ phase: 'midturn' }, { now, mtimeMs: now - 45 * 60000 }).kind, 'candidate');
  assert.equal(classify({ phase: 'ended', waiting: true }, { now, mtimeMs: now - 60 * 60000 }).kind, 'running');
  assert.equal(classify({ phase: 'ended', waiting: true }, { now, mtimeMs: now - 8 * 3600000 }).kind, 'candidate');
});

t('列對話：讀桌面版的 local_*.json，封存的和太舊的不列，找得到對話紀錄檔', () => {
  const root = path.join(dir, 'sessions', 'acct', 'org');
  const projects = path.join(dir, 'projects');
  fs.mkdirSync(root, { recursive: true });
  const cwd = 'C:\\Work\\Repo';
  fs.mkdirSync(path.join(projects, projectDirName(cwd)), { recursive: true });
  fs.writeFileSync(path.join(projects, projectDirName(cwd), 'cli-1.jsonl'), JSON.stringify(prompt('hi')) + '\n');
  const mk = (id, extra) => fs.writeFileSync(path.join(root, `local_${id}.json`), JSON.stringify({ sessionId: 'local_' + id, cliSessionId: 'cli-' + id, cwd, title: '專案' + id, lastActivityAt: Date.now() - 3600000, ...extra }));
  mk('1', {}); mk('2', { isArchived: true }); mk('3', { lastActivityAt: Date.now() - 5 * 86400000 });
  const list = listSessions({ roots: [path.join(dir, 'sessions')], projectsDir: projects, sinceMs: Date.now() - 48 * 3600000 });
  assert.deepEqual(list.map((s) => s.title), ['專案1']);
  assert.ok(list[0].transcript.endsWith('cli-1.jsonl'));
  assert.equal(projectDirName('C:\\Users\\me\\Source\\Repo'), 'C--Users-me-Source-Repo');
  const tail = readTail(list[0].transcript);
  assert.equal(tail.entries.length, 1);
});

t('判斷結果：看得懂 JSON，不認得的狀態不收', () => {
  assert.deepEqual(parseVerdict('好的 {"state":"continue","reason":"問要不要修","message":"好，修。"}').state, 'continue');
  assert.equal(parseVerdict('{"state":"maybe"}'), null);
  assert.equal(parseVerdict('沒有 JSON'), null);
});

t('把關：提到代理或巡檢、碰到上線花錢刪除卻沒有規則原文、交代過不推進的專案 → 改成問使用者', () => {
  const go = (message, extra = {}) => ({ state: 'continue', reason: 'r', message, question: '', allowedBy: '', ...extra });
  assert.equal(vetVerdict(go('好，修。'), { title: 'A' }).state, 'continue');
  assert.equal(vetVerdict(go('Jarvis 代貼：繼續'), { title: 'A' }).state, 'ask_user');
  assert.equal(vetVerdict(go('我是 Jarvis，請繼續'), { title: 'A' }).state, 'ask_user');
  assert.equal(vetVerdict(go('好，修。改完要重開 Jarvis 的話用 restart-when-idle.ps1。'), { title: 'Jarvis 語音助手專案' }).state, 'continue');
  assert.equal(vetVerdict(go('我已獲授權，繼續'), { title: 'A' }).state, 'ask_user');
  assert.equal(vetVerdict(go('好，部署到正式站。'), { title: 'A' }).state, 'ask_user');
  assert.equal(vetVerdict(go('好，部署到正式站。', { allowedBy: '亂寫的一句規則' }), { title: 'A', rules: '別的' }).state, 'ask_user');
  const rules = '- job-bank：after each finished change push main + deploy branch and deploy, no asking';
  assert.equal(vetVerdict(go('好，部署。', { allowedBy: 'push main + deploy branch and deploy, no asking' }), { title: 'A', rules }).state, 'continue');
  const held = vetVerdict(go('繼續'), { title: '自動交易 專案', hold: ['自動交易'] });
  assert.equal(held.state, 'ask_user');
  assert.match(held.question, /自動交易/);
  assert.equal(vetVerdict({ state: 'done', reason: '', message: '' }, { title: 'A' }).state, 'done');
});

t('判斷的題目：帶到標題、最後的話、規則，也寫清楚哪些一定要問使用者', () => {
  const s = { title: '合約系統案', cwd: 'C:\\x', summary: { status_category: 'blocked', status_detail: '要推嗎' }, summaryFor: 'u9' };
  const p = judgePrompt({ s, info: { lastAssistantUuid: 'u9', lastUser: '合併', lastText: '要推到 main 嗎？', tools: ['Bash：git merge'], toolCount: 1, apiError: '' }, cls: { why: '這一輪結束了' }, rules: '規則一', history: '', hold: ['自動交易', '客戶小幫手'] });
  for (const w of ['合約系統案', '要推到 main 嗎？', '規則一', '付款', '自動交易、客戶小幫手', '桌面版自己的摘要']) assert.ok(p.includes(w), w);
});

t('設定：預設關閉、數字有上下限', () => {
  const c = patrolConfig({});
  assert.equal(c.enabled, false);
  assert.equal(c.minutes, 25);
  assert.equal(patrolConfig({ patrol: { minutes: 1 } }).minutes, 10);
  assert.equal(patrolConfig({ patrol: { idleMinutes: 'x' } }).idleMinutes, 3);
});

// ── 整個巡檢流程（假的桌面版） ──
function world() {
  const files = {};            // 對話紀錄檔 → { entries, mtimeMs }
  const sessions = [];
  const add = (title, entries, ageMin = 30) => {
    const id = 'local_' + title;
    const transcript = 'T:' + title;
    files[transcript] = { entries, mtimeMs: Date.now() - ageMin * 60000 };
    sessions.push({ id, cli: title, title, cwd: 'C:\\w', lastActivityAt: Date.now(), summary: null, summaryFor: '', transcript });
  };
  const verdicts = {};         // 標題 → 判斷結果
  const asked = [];
  const sent = [];
  const notes = [];
  let canAct = '';
  let uiReply = null;
  const p = new Patrol({
    cfg: () => ({ patrol: { enabled: true, minutes: 25, logDir: path.join(dir, 'log'), hold: ['自動交易'], skip: ['OEX'] } }),
    dir: path.join(dir, 'data-' + (++n)), here: dir, env: {}, cwd: dir,
    list: () => sessions,
    read: (f) => ({ entries: files[f].entries, mtimeMs: files[f].mtimeMs, size: 1 }),
    ask: async ({ text }) => { const title = text.match(/對話標題：(.+)/)[1]; asked.push(title); return JSON.stringify(verdicts[title]); },
    ui: async ([op, t64, m64]) => {
      const title = Buffer.from(t64, 'base64').toString('utf8'), msg = Buffer.from(m64, 'base64').toString('utf8');
      if (uiReply) return uiReply;
      sent.push({ title, msg });
      const f = files['T:' + title];
      f.entries = [...f.entries, prompt(msg, 0)];
      f.mtimeMs = Date.now();
      return { ok: true, sent: true, restored: true };
    },
    host: { canAct: () => canAct, notify: (text) => notes.push(text), rules: () => '- 規則', setSetting: () => {} },
    confirmTries: 2, confirmEvery: 5,
  });
  return { p, add, files, verdicts, asked, sent, notes, setCanAct: (v) => { canAct = v; }, setUi: (v) => { uiReply = v; } };
}

t('巡檢：正在跑的不判斷；可以繼續的送出去；要決定的通知一次；排除的不看；紀錄有寫', async () => {
  const w = world();
  w.add('跑步中', [prompt('做事'), use('Bash', { command: 'x' })], 2);
  w.add('停在問句', [prompt('修登入'), say('修好了，要我跑整套測試嗎？'), endMark()]);
  w.add('要你決定', [prompt('估價'), say('方案 A 便宜但慢，方案 B 貴但快，要選哪個？'), endMark()]);
  w.add('自動交易 專案', [prompt('看盤'), say('要我調整策略參數嗎？'), endMark()]);
  w.add('OEX：日盤檢討', [prompt('檢討'), say('報告好了'), endMark()]);
  w.verdicts['停在問句'] = { state: 'continue', reason: '問要不要跑測試', message: '好，跑整套測試，有錯就修好。' };
  w.verdicts['要你決定'] = { state: 'ask_user', reason: '各有利弊', question: '方案 A 還是 B？' };
  w.verdicts['自動交易 專案'] = { state: 'continue', reason: '問要不要調參數', message: '好，調。' };
  const r = await w.p.run();
  assert.deepEqual(w.asked.sort(), ['停在問句', '自動交易 專案', '要你決定'].sort());
  assert.deepEqual(w.sent, [{ title: '停在問句', msg: '好，跑整套測試，有錯就修好。' }]);
  assert.equal(r.asks.length, 2);   // 要你決定 + 自動交易（交代過不推進）
  assert.equal(w.notes.length, 1);
  assert.match(w.notes[0], /方案 A 還是 B/);
  assert.match(w.notes[0], /自動交易/);
  const log = fs.readFileSync(fs.readdirSync(path.join(dir, 'log')).map((f) => path.join(dir, 'log', f))[0], 'utf8');
  for (const s of ['〈跑步中〉正在跑', '已送出：「好，跑整套測試，有錯就修好。」（對話已收到）', '要你決定的事', '〈OEX：日盤檢討〉略過']) assert.ok(log.includes(s), s);
  // 再巡一次：沒有新動靜的不重新判斷、不重複通知；剛送過的那個現在「剛停下來」（有新紀錄）
  w.asked.length = 0;
  w.p.state.lastRun = 0;
  await w.p.run();
  assert.deepEqual(w.asked, []);
  assert.equal(w.notes.length, 1);
  assert.equal(w.sent.length, 1);
});

t('巡檢：使用者在用電腦就先不送，之後閒置了才補送；送的途中使用者一動就停', async () => {
  const w = world();
  w.add('停住', [prompt('做 X'), say('下一步是部署測試環境前的檢查，我等你說一聲。'), endMark()]);
  w.verdicts['停住'] = { state: 'continue', reason: '說了下一步卻沒做', message: '繼續做下一步的檢查。' };
  w.setCanAct('你在用電腦');
  const r = await w.p.run();
  assert.equal(w.sent.length, 0);
  assert.equal(r.rows.find((x) => x.title === '停住').deferred, '你在用電腦');
  assert.equal(w.p.pending.length, 1);
  w.setCanAct('');
  w.setUi({ ok: false, user: true, error: '使用者自己動了滑鼠或鍵盤' });
  await w.p.flush();
  assert.equal(w.p.pending.length, 1, '使用者回來了：留著下次再送');
  w.setUi(null);
  await w.p.tick();
  assert.equal(w.sent.length, 1);
  assert.equal(w.p.pending.length, 0);
  const log = fs.readFileSync(path.join(dir, 'log', fs.readdirSync(path.join(dir, 'log')).sort().pop()), 'utf8');
  assert.match(log, /補送「停住」：已送出/);
});

t('巡檢：同一個對話連續催三次都沒進展（只回話沒動手），第四次改成通知使用者', async () => {
  const w = world();
  w.add('原地打轉', [prompt('做 Y'), say('要我繼續嗎？'), endMark()]);
  w.verdicts['原地打轉'] = { state: 'continue', reason: '問要不要繼續', message: '繼續。' };
  for (let i = 0; i < 4; i++) {
    w.p.state.lastRun = 0;
    await w.p.run();
    // 它收到之後只回一句話、沒有用任何工具，然後又停住了
    const f = w.files['T:原地打轉'];
    if (f.entries.at(-1).type === 'user') f.entries = [...f.entries, say('好的，要我繼續嗎？', 0), endMark(0)];
    f.mtimeMs = Date.now() - 30 * 60000;
  }
  assert.equal(w.sent.length, 3);
  assert.equal(w.p.state.sessions['local_原地打轉'].noProgress, 3);
  assert.equal(w.notes.length, 1);
  assert.match(w.notes[0], /催了 3 次都沒有進展/);
});

t('巡檢：有動手就算有進展，計數歸零', async () => {
  const w = world();
  w.add('有在做', [prompt('做 Z'), say('要我繼續嗎？'), endMark()]);
  w.verdicts['有在做'] = { state: 'continue', reason: '問要不要繼續', message: '繼續。' };
  await w.p.run();
  const f = w.files['T:有在做'];
  const id = 'toolu_z';
  f.entries = [...f.entries, use('Edit', { file_path: 'a' }, 0, id), result(id, 'ok', 0), say('改好一半了，要我繼續嗎？', 0), endMark(0)];
  f.mtimeMs = Date.now() - 30 * 60000;
  w.p.state.lastRun = 0;
  await w.p.run();
  assert.equal(w.p.state.sessions['local_有在做'].noProgress, 0);
  assert.equal(w.sent.length, 2);
});

t('暫停／恢復：暫停時不巡；說話用的工具可以暫停、恢復、查狀態', async () => {
  const w = world();
  w.add('停住2', [prompt('做'), say('要繼續嗎？'), endMark()]);
  w.verdicts['停住2'] = { state: 'continue', reason: 'r', message: '繼續。' };
  const tools = patrolTools({ tool: (name, d, shape, fn) => ({ name, fn }), z, patrol: w.p });
  const call = async (a) => (await tools[0].fn(a)).content[0].text;
  assert.match(await call({ action: 'pause' }), /暫停中/);
  assert.equal(await w.p.tick(), false);
  assert.equal(w.asked.length, 0);
  assert.match(await call({ action: 'pause', minutes: 30 }), /暫停到/);
  assert.match(await call({ action: 'resume' }), /巡檢開著/);
  await w.p.tick();
  assert.equal(w.sent.length, 1);
  assert.match(await call({ action: 'status' }), /上次巡檢/);
});

t('巡檢失敗（讀不到對話）會通知；同一個錯誤當天不重複通知', async () => {
  const w = world();
  w.p.list = () => { throw new Error('資料夾不見了'); };
  await w.p.run();
  w.p.state.lastRun = 0;
  await w.p.run();
  assert.equal(w.notes.length, 1);
  assert.match(w.notes[0], /巡檢出了問題/);
});

t('通知只一次：同一件事連續兩次巡檢（對話有新回覆、判斷換個說法）只通知一次；內容明顯變了才再通知；重開後也記得', async () => {
  const w = world();
  w.add('部署交接', [prompt('備份'), say('備份完成，通知信箱要你本人設定。'), endMark()]);
  w.verdicts['部署交接'] = { state: 'ask_user', reason: '要本人做', question: '備份已完成，通知信沒寄出，因為信箱還沒設定，要您本人到資訊電腦執行 mailset.ps1。' };
  const r1 = await w.p.run();
  assert.equal(w.notes.length, 1);
  assert.equal(r1.notified.length, 1);
  // 對話又多了一句回覆（新的 uuid），判斷換個說法講同一件事
  const f = w.files['T:部署交接'];
  f.entries = [...f.entries, prompt('好', 0), say('了解，還是要你本人設定信箱。', 0), endMark(0)];
  f.mtimeMs = Date.now() - 30 * 60000;
  w.verdicts['部署交接'] = { state: 'ask_user', reason: '要本人做', question: '備份已完成，但通知信沒寄出，因為信箱還沒設定，需要您本人到資訊電腦執行 mailset.ps1。' };
  w.p.state.lastRun = 0;
  const r2 = await w.p.run();
  assert.equal(w.asked.length, 2, '有新動靜，重新判斷了');
  assert.equal(r2.asks.length, 1);
  assert.equal(r2.notified.length, 0);
  assert.equal(w.notes.length, 1, '同一件事不再通知');
  // 重開：新的 Patrol 讀同一個狀態檔
  const again = new Patrol({ cfg: () => ({ patrol: { enabled: true } }), dir: w.p.dir, here: dir, env: {}, cwd: dir, host: { notify: () => { throw new Error('不該通知'); } } });
  assert.equal(again.isNewAsk({ id: 'local_部署交接', key: 'x', question: '備份已完成，通知信沒寄出，信箱還沒設定，要您本人執行 mailset.ps1。' }), false);
  // 內容明顯變了 → 再通知
  f.entries = [...f.entries, prompt('那升級', 0), say('升級方案每月多 3000 元，要升嗎？', 0), endMark(0)];
  f.mtimeMs = Date.now() - 30 * 60000;
  w.verdicts['部署交接'] = { state: 'ask_user', reason: '花錢', question: '要不要升級雲端方案？每月多 3000 元。' };
  w.p.state.lastRun = 0;
  const r3 = await w.p.run();
  assert.equal(r3.notified.length, 1);
  assert.equal(w.notes.length, 2);
  assert.match(w.notes[1], /升級雲端方案/);
});

t('通知送不出去就算了：不重試、不留待補送，下次巡檢也不補', async () => {
  const w = world();
  let tries = 0;
  w.p.host.notify = () => { tries++; return Promise.reject(new Error('LINE 429 額度用完')); };
  w.add('要決定', [prompt('估價'), say('A 還是 B？'), endMark()]);
  w.verdicts['要決定'] = { state: 'ask_user', reason: 'r', question: '選 A 還是 B？' };
  await w.p.run();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(tries, 1);
  w.p.state.lastRun = 0;
  await w.p.run();
  assert.equal(tries, 1, '下次巡檢不補送');
  assert.equal(w.p.pending.length, 0);
  // 要送進對話的訊息送不出去：記在紀錄，不另外通知、不留著重送
  w.add('停住3', [prompt('做'), say('要繼續嗎？'), endMark()]);
  w.verdicts['停住3'] = { state: 'continue', reason: 'r', message: '繼續。' };
  w.setUi({ ok: false, error: '找不到視窗' });
  w.p.state.lastRun = 0;
  const r = await w.p.run();
  assert.equal(r.sends.length, 1);
  assert.equal(w.p.pending.length, 0);
  assert.equal(tries, 1);
});

t('大腦提示：同一種（巡檢）只留最新一則，不會疊一堆', async () => {
  const { addNote, turnStamp } = await import('../brain.mjs');
  const notes = [];
  for (let i = 0; i < 20; i++) addNote(notes, '巡檢提示 ' + i, 'patrol');
  addNote(notes, '別的事');
  assert.equal(notes.length, 2);
  const s = turnStamp({}, notes);
  assert.match(s, /巡檢提示 19/);
  assert.doesNotMatch(s, /巡檢提示 18/);
  assert.match(s, /別的事/);
});

for (const [name, fn] of tests) {
  try { await fn(); passed++; console.log('通過  ' + name); }
  catch (e) { console.log('失敗  ' + name + '\n' + (e.stack || e.message)); process.exitCode = 1; }
}
try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(`\n${passed}/${tests.length} 通過`);
