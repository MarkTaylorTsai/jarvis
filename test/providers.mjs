// 模型供應商的測試（npm run providertest）：設定和金鑰怎麼讀、工具格式轉換、OpenAI 相容的工具呼叫迴圈（假的模型伺服器）、備援切換。
// 不需要 Electron、網路或任何金鑰。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../config.mjs';
import { PROVIDERS, brainChain, resolveTarget, keyFor, loadKeys, keysTemplate, targetLabel } from '../providers.mjs';
import { createBrain, FallbackBrain } from '../brains.mjs';
import { Brain, persona, workerPersona, RELAY_RULE } from '../brain.mjs';
import { ApiBrain } from '../api-brain.mjs';
import { toJsonSchema, readStream, parseArgs, ApiError, joinUrl } from '../llm.mjs';
import { Memory } from '../memory.mjs';
import { Journal } from '../journal.mjs';
import { Planner } from '../planner.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-prov-'));
let passed = 0;
const tests = [];
const t = (name, fn) => tests.push([name, fn]);

// ── 假的 OpenAI 相容伺服器：每個請求交給 script 裡的下一個函式處理 ──
function mockServer() {
  const s = { reqs: [], script: [] };
  s.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      const j = body ? JSON.parse(body) : {};
      s.reqs.push({ url: req.url, headers: req.headers, body: j });
      const fn = s.script.shift();
      if (!fn) { res.writeHead(500); res.end('{"error":{"message":"no script"}}'); return; }
      await fn(j, res, req);
    });
  });
  return new Promise((r) => s.server.listen(0, '127.0.0.1', () => { s.url = `http://127.0.0.1:${s.server.address().port}/v1`; r(s); }));
}
const sse = (res, chunks, delay = 0) => (async () => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const c of chunks) { res.write(`data: ${JSON.stringify(c)}\n\n`); if (delay) await new Promise((r) => setTimeout(r, delay)); }
  res.end('data: [DONE]\n\n');
})();
const delta = (d, finish = null) => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
const json = (res, obj, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
const target = (url, over = {}) => ({ provider: 'mock', name: '假模型', kind: 'openai', model: 'mock-1', baseURL: url, apiKey: 'sk-test', headers: {}, tools: true, vision: true, streamTools: true, schema: 'plain', ok: true, ...over });

function run(brain, text, opts) {
  return new Promise((resolve) => {
    const ev = { text: '', tools: [], breaks: 0, notices: [] };
    const on = { text: (d) => { ev.text += d; }, tool: (n, a) => ev.tools.push([n, a]), break: () => ev.breaks++, notice: (s) => ev.notices.push(s) };
    for (const [k, f] of Object.entries(on)) brain.on(k, f);
    brain.once('done', (r) => { for (const [k, f] of Object.entries(on)) brain.off(k, f); resolve({ ...ev, r }); });
    brain.send(text, opts);
  });
}

// ── 設定與金鑰 ──
t('設定：預設是 Claude，跟原本一樣用 Brain（Agent SDK）', () => {
  const cfg = loadConfig(path.join(dir, 'none'));
  assert.equal(cfg.provider, 'claude');
  assert.deepEqual(cfg.fallbacks, []);
  const b = createBrain(cfg, null, {});
  assert.ok(b instanceof Brain);
  assert.equal(b.cfg, cfg);                                  // 同一個設定物件，沒有被複製或改動
  const { chain } = brainChain(cfg, { keys: {}, env: {} });
  assert.equal(chain.length, 1);
  assert.equal(chain[0].kind, 'claude-sdk');
  assert.equal(chain[0].model, cfg.model);
});

t('設定：config.json 選別家，keys.json 讀金鑰，順序是 keys.json > config > 環境變數', () => {
  const d = path.join(dir, 'cfg1');
  fs.mkdirSync(d);
  fs.writeFileSync(path.join(d, 'config.json'), JSON.stringify({ provider: 'gemini', providerModel: 'gemini-3.8-flash', fallbacks: [{ provider: 'deepseek' }, { provider: 'claude' }], providers: { deepseek: { apiKey: 'from-config' } } }));
  fs.writeFileSync(path.join(d, 'keys.json'), JSON.stringify({ gemini: 'from-keys' }));
  const cfg = loadConfig(d);
  const keys = loadKeys(d);
  assert.equal(keyFor('gemini', { cfg, keys, env: { GEMINI_API_KEY: 'from-env' } }), 'from-keys');
  assert.equal(keyFor('deepseek', { cfg, keys, env: { DEEPSEEK_API_KEY: 'from-env' } }), 'from-config');
  assert.equal(keyFor('openai', { cfg, keys, env: { OPENAI_API_KEY: 'from-env' } }), 'from-env');
  assert.equal(keyFor('openai', { cfg, keys, env: {} }), '');
  const { chain } = brainChain(cfg, { keys, env: {} });
  assert.deepEqual(chain.map((x) => x.provider + '/' + x.model), ['gemini/gemini-3.8-flash', 'deepseek/deepseek-v4-pro', 'claude/claude-opus-5-5']);
  assert.equal(chain[0].baseURL, PROVIDERS.gemini.baseURL);
  assert.equal(chain[0].schema, 'gemini');
  assert.equal(chain[1].vision, false);                       // deepseek-v4-pro 不能看圖
  assert.equal(resolveTarget({ provider: 'deepseek', model: 'deepseek-flash' }, { cfg, keys }).vision, true);
  assert.equal(chain[0].apiKey, 'from-keys');
  const b = createBrain(cfg, null, { chain: undefined });
  assert.ok(b instanceof FallbackBrain);
});

t('設定：沒有金鑰的跳過；主要的也沒金鑰就退回 Claude；本機和自訂端點', () => {
  const cfg = { provider: 'openai', fallbacks: ['kimi'], model: 'claude-sonnet-5-5' };
  const r = brainChain(cfg, { keys: {}, env: {} });
  assert.equal(r.chain.length, 1);
  assert.equal(r.chain[0].provider, 'claude');
  assert.equal(r.chain[0].model, 'claude-sonnet-5-5');
  assert.equal(r.skipped.length, 2);
  assert.match(r.skipped[0].why, /沒有金鑰/);
  const local = brainChain({ provider: 'ollama', providerModel: 'llama3.3' }, { keys: {}, env: {} }).chain[0];
  assert.equal(local.provider, 'ollama');
  assert.equal(local.apiKey, '');
  assert.equal(local.vision, false);
  const custom = brainChain({ provider: 'custom', providers: { custom: { baseURL: 'https://x.test/v1', model: 'm1', vision: true } } }, { keys: { custom: 'k' }, env: {} }).chain[0];
  assert.deepEqual([custom.provider, custom.baseURL, custom.model, custom.vision], ['custom', 'https://x.test/v1', 'm1', true]);
  assert.equal(brainChain({ provider: 'custom' }, { keys: { custom: 'k' } }).chain[0].provider, 'claude');   // 沒填網址
  assert.equal(brainChain({ provider: 'nope' }, {}).chain[0].provider, 'claude');
  assert.equal(targetLabel(local), 'LLAMA3.3');
  assert.equal(targetLabel(r.chain[0]), 'SONNET 5.5');
});

t('設定：金鑰範本、每一家都有網址或說明、模型清單', () => {
  const d = path.join(dir, 'tpl');
  const f = keysTemplate(d);
  const k = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.ok('gemini' in k && 'deepseek' in k && 'qwen' in k && !('claude' in k) && !('ollama' in k));
  fs.writeFileSync(f, JSON.stringify({ gemini: 'x' }));
  keysTemplate(d);                                            // 已經有了不覆蓋
  assert.equal(loadKeys(d).gemini, 'x');
  for (const [id, p] of Object.entries(PROVIDERS)) {
    assert.ok(p.name && p.keyUrl, id);
    if (p.kind !== 'claude-sdk' && id !== 'custom') assert.match(p.baseURL, /^https?:\/\//, id);
    if (!['lmstudio', 'custom'].includes(id)) assert.ok(p.models.length, id);
  }
  const want = ['openai', 'gemini', 'xai', 'groq', 'together', 'mistral', 'deepseek', 'qwen', 'kimi', 'glm', 'minimax', 'doubao', 'qianfan', 'openrouter', 'ollama', 'lmstudio', 'custom'];
  for (const id of want) assert.ok(PROVIDERS[id], id);
  assert.equal(joinUrl(PROVIDERS.gemini.baseURL + '/', 'chat/completions'), 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
});

// ── 工具格式轉換 ──
function makeAssistFor(d) {
  return { memory: new Memory(path.join(d, 'memory')), journal: new Journal(path.join(d, 'journal')), planner: new Planner(path.join(d, 'planner'), () => {}),
    host: { readClipboard: async () => '', writeClipboard: async () => {}, notify: async () => {}, open: async () => '' } };
}

t('工具：Jarvis 的所有工具都轉得成 OpenAI 格式，Gemini 版拿掉不支援的欄位', () => {
  const assist = makeAssistFor(path.join(dir, 'tools'));
  for (const schema of ['plain', 'gemini']) {
    const b = new ApiBrain({ cwd: dir }, assist, { target: target('http://x', { schema }), tasks: {} });
    b.start();
    const names = b.apiTools.map((x) => x.function.name);
    for (const n of ['look_at_screen', 'mouse_click', 'remember', 'recall', 'set_reminder', 'start_background_task', 'go_standby', 'Read', 'Write', 'Edit', 'WebFetch']) assert.ok(names.includes(n), n);
    assert.ok(names.includes(process.platform === 'win32' ? 'PowerShell' : 'Bash'));
    assert.equal(new Set(names).size, names.length);
    for (const x of b.apiTools) {
      assert.match(x.function.name, /^[a-zA-Z0-9_-]{1,64}$/);
      assert.equal(x.function.parameters.type, 'object');
      assert.ok(x.function.parameters.properties);
      const s = JSON.stringify(x.function.parameters);
      assert.ok(!s.includes('$schema'));
      if (schema === 'gemini') assert.ok(!s.includes('additionalProperties') && !s.includes('exclusiveM'), x.function.name);
    }
    const click = b.apiTools.find((x) => x.function.name === 'mouse_click').function.parameters;
    assert.deepEqual(click.required.sort(), ['x', 'y']);
    assert.deepEqual(click.properties.button.enum, ['left', 'right', 'middle']);
    assert.ok(b.toolNames.includes('mcp__jarvis__look_at_screen'));
  }
  // 背景工作者：記憶只讀，沒有 go_standby
  const w = new ApiBrain({ cwd: dir }, { memory: assist.memory, readOnly: true }, { role: 'worker', target: target('http://x') });
  w.start();
  const wn = w.apiTools.map((x) => x.function.name);
  assert.ok(wn.includes('recall') && !wn.includes('remember') && !wn.includes('go_standby'));
});

t('工具：參數解析容錯、zod 轉 JSON Schema', () => {
  assert.deepEqual(parseArgs('{"a":1}'), { a: 1 });
  assert.deepEqual(parseArgs('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(parseArgs(''), {});
  assert.deepEqual(parseArgs({ a: 3 }), { a: 3 });
  assert.equal(parseArgs('{壞掉'), null);
  assert.deepEqual(toJsonSchema({}), { type: 'object', properties: {} });
});

t('人設：其他家模型不提 Claude Code 和小幫手；不能用工具時照實說', () => {
  const p = persona({ dispatch: false }, null, null, null, 'basic');
  assert.ok(!p.includes('Claude Code 工具') && !p.includes('派小幫手（subagent）') && p.includes('WebFetch'));
  const n = persona({}, null, {}, null, 'none');
  assert.ok(n.includes('不能使用工具') && !n.includes('start_background_task'));
  assert.ok(!workerPersona(null, 'basic').includes('Agent 工具'));
  assert.ok(persona({}, null, {}, null).includes('你是調度員'));
});

t('人設：傳話給其他 AI 要直接下指示，不轉述「使用者說…」（調度、一般、背景工作者、其他家模型都有）', () => {
  assert.match(RELAY_RULE, /使用者說/);
  assert.match(RELAY_RULE, /口氣就像使用者本人直接下指示/);
  for (const p of [persona({}, null, {}, null), persona({ dispatch: false }, null, {}, null), persona({ dispatch: false }, null, null, null, 'basic'), workerPersona(null), workerPersona(null, 'basic')]) assert.ok(p.includes(RELAY_RULE));
  assert.ok(!persona({}, null, {}, null, 'none').includes(RELAY_RULE));
});

t('串流：工具呼叫的參數分好幾段送來也拼得回去，Gemini 的 thought_signature 留著', async () => {
  const chunks = [
    delta({ role: 'assistant', content: '好' }),
    delta({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'Read', arguments: '{"file_' }, extra_content: { google: { thought_signature: 'sig' } } }] }),
    delta({ tool_calls: [{ index: 0, function: { arguments: 'path":"a.txt"}' } }] }),
    delta({ tool_calls: [{ index: 1, id: 'c2', type: 'function', function: { name: 'Write', arguments: '{}' } }] }, 'tool_calls'),
  ];
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  const res = new Response(new ReadableStream({ start(c) { const b = new TextEncoder().encode(body); for (let i = 0; i < b.length; i += 7) c.enqueue(b.slice(i, i + 7)); c.close(); } }));
  let said = '';
  const r = await readStream(res, (d) => { said += d; });
  assert.equal(said, '好');
  assert.equal(r.toolCalls.length, 2);
  assert.deepEqual(JSON.parse(r.toolCalls[0].function.arguments), { file_path: 'a.txt' });
  assert.equal(r.toolCalls[0].extra_content.google.thought_signature, 'sig');
  assert.equal(r.toolCalls[1].function.name, 'Write');
});

t('錯誤分類：哪些可以重試、哪些是功能不支援', () => {
  assert.equal(new ApiError(429, '').retryable, true);
  assert.equal(new ApiError(503, '').retryable, true);
  assert.equal(new ApiError(401, '').auth, true);
  assert.equal(new ApiError(400, '{"error":{"message":"This model does not support tools"}}').unsupported, 'tools');
  assert.equal(new ApiError(400, '{"error":{"message":"image_url is not supported"}}').unsupported, 'vision');
  assert.match(new ApiError(400, '{"error":{"message":"bad thing"}}', 'gemini').message, /gemini HTTP 400：bad thing/);
});

// ── 工具呼叫迴圈（假伺服器）──
t('迴圈：串流 → 模型要讀檔 → 執行 → 結果送回去 → 模型回答', async () => {
  const s = await mockServer();
  const work = path.join(dir, 'loop1'); fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'hello.txt'), '密碼是 42');
  s.script.push((b, res) => sse(res, [delta({ content: '我看一下。' }), delta({ tool_calls: [{ index: 0, id: 'r1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"hello.txt"}' } }] }, 'tool_calls')]));
  s.script.push((b, res) => sse(res, [delta({ content: '檔案裡寫' }), delta({ content: '密碼是 42。' }, 'stop'), { choices: [], usage: { total_tokens: 9 } }]));
  const b = new ApiBrain({ cwd: work, confirm: 'bypass' }, null, { role: 'worker', target: target(s.url) });
  b.start();
  const ev = await run(b, '讀 hello.txt');
  s.server.close();
  assert.equal(ev.r.ok, true, ev.r.error);
  assert.equal(ev.r.result, '檔案裡寫密碼是 42。');
  assert.equal(ev.r.via, 'mock');
  assert.deepEqual(ev.r.usage, { total_tokens: 9 });
  assert.equal(ev.text, '我看一下。檔案裡寫密碼是 42。');
  assert.deepEqual(ev.tools.map((x) => x[0]), ['Read']);
  assert.equal(ev.breaks, 2);
  assert.equal(s.reqs.length, 2);
  assert.equal(s.reqs[0].url, '/v1/chat/completions');
  assert.equal(s.reqs[0].headers.authorization, 'Bearer sk-test');
  assert.equal(s.reqs[0].body.model, 'mock-1');
  assert.equal(s.reqs[0].body.stream, true);
  assert.equal(s.reqs[0].body.messages[0].role, 'system');
  assert.match(s.reqs[0].body.messages[1].content, /^\[現在 .*\]\n讀 hello.txt$/);
  const second = s.reqs[1].body.messages;
  const tm = second.find((m) => m.role === 'tool');
  assert.equal(tm.tool_call_id, 'r1');
  assert.match(tm.content, /1\t密碼是 42/);
  assert.ok(!JSON.stringify(second).includes('_turn') && !JSON.stringify(second).includes('_name'));
  assert.equal(b.busy, false);
});

t('迴圈：不能邊串流邊用工具的家（Qwen）改成一次拿完；看螢幕的截圖送給看得到圖的模型', async () => {
  const s = await mockServer();
  s.script.push((b, res) => json(res, { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'l1', type: 'function', function: { name: 'look_at_screen', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }));
  s.script.push((b, res) => json(res, { choices: [{ message: { role: 'assistant', content: '畫面上是記事本。' }, finish_reason: 'stop' }] }));
  const b = new ApiBrain({ cwd: dir, confirm: 'bypass' }, null, { target: target(s.url, { streamTools: false }) });
  b.control = { look: async () => ({ total: 1, shots: [{ index: 1, width: 10, height: 10, jpeg: 'QUJD' }] }) };
  b.start();
  const ev = await run(b, '看一下螢幕');
  s.server.close();
  assert.equal(ev.r.ok, true, ev.r.error);
  assert.equal(ev.text, '畫面上是記事本。');
  assert.equal(s.reqs[0].body.stream, undefined);
  assert.deepEqual(ev.tools.map((x) => x[0]), ['mcp__jarvis__look_at_screen']);
  const msgs = s.reqs[1].body.messages;
  assert.match(msgs.find((m) => m.role === 'tool').content, /截圖 1 附在下一則訊息/);
  const img = msgs.at(-1);
  assert.equal(img.role, 'user');
  assert.equal(img.content[1].image_url.url, 'data:image/jpeg;base64,QUJD');
});

t('迴圈：看不到圖的模型收到文字說明；LINE 傳來的圖片也一樣', async () => {
  const s = await mockServer();
  s.script.push((b, res) => sse(res, [delta({ tool_calls: [{ index: 0, id: 'l1', type: 'function', function: { name: 'look_at_screen', arguments: '' } }] })]));
  s.script.push((b, res) => sse(res, [delta({ content: '我看不到圖。' })]));
  s.script.push((b, res) => sse(res, [delta({ content: '收到。' })]));
  const b = new ApiBrain({ cwd: dir, confirm: 'bypass' }, null, { target: target(s.url, { vision: false }) });
  b.control = { look: async () => ({ total: 1, shots: [{ index: 1, width: 10, height: 10, jpeg: 'QUJD' }] }) };
  b.start();
  await run(b, '看螢幕');
  const ev = await run(b, '這張圖', { line: { images: [{ mediaType: 'image/png', data: 'AAAA' }] } });
  s.server.close();
  assert.equal(ev.r.ok, true);
  assert.ok(!JSON.stringify(s.reqs.map((r) => r.body)).includes('image_url'));
  assert.match(s.reqs[1].body.messages.find((m) => m.role === 'tool').content, /模型看不到圖片內容/);
  assert.match(s.reqs[2].body.messages.at(-1).content, /1 張圖，但目前的模型看不到圖片/);
  assert.match(s.reqs[0].body.messages[0].content, /這個模型看不到圖片/);
});

t('迴圈：模型不支援工具 → 降級成純聊天並提示，之後不再送工具', async () => {
  const s = await mockServer();
  s.script.push((b, res) => json(res, { error: { message: 'tools is not supported for this model' } }, 400));
  s.script.push((b, res) => sse(res, [delta({ content: '我只能聊天。' })]));
  s.script.push((b, res) => sse(res, [delta({ content: '好。' })]));
  const b = new ApiBrain({ cwd: dir }, null, { target: target(s.url) });
  b.start();
  const ev = await run(b, '幫我開檔案');
  await run(b, '那算了');
  s.server.close();
  assert.equal(ev.r.ok, true);
  assert.equal(ev.text, '我只能聊天。');
  assert.match(ev.notices[0], /不支援工具/);
  assert.ok(s.reqs[0].body.tools?.length > 0);
  assert.equal(s.reqs[1].body.tools, undefined);
  assert.equal(s.reqs[2].body.tools, undefined);
  assert.match(s.reqs[1].body.messages[0].content, /不能使用工具/);
});

t('迴圈：暫時性錯誤（429）會等一下重試；金鑰錯誤直接回報', async () => {
  const s = await mockServer();
  s.script.push((b, res) => json(res, { error: { message: 'slow down' } }, 429));
  s.script.push((b, res) => sse(res, [delta({ content: '好了。' })]));
  s.script.push((b, res) => json(res, { error: { message: 'invalid api key' } }, 401));
  const b = new ApiBrain({ cwd: dir }, null, { target: target(s.url) });
  b.start();
  const ev = await run(b, '嗨');
  assert.equal(ev.r.ok, true);
  const ev2 = await run(b, '再一次');
  s.server.close();
  assert.equal(ev2.r.ok, false);
  assert.equal(ev2.r.auth, true);
  assert.match(ev2.r.error, /金鑰不對/);
  assert.equal(b.history.filter((m) => m._turn).length, 1);    // 失敗那一輪沒留在紀錄裡
});

t('迴圈：危險指令照樣先問；沒同意就不執行', async () => {
  const s = await mockServer();
  const shell = process.platform === 'win32' ? 'PowerShell' : 'Bash';
  const victim = path.join(dir, 'keep.txt'); fs.writeFileSync(victim, 'x');
  s.script.push((b, res) => sse(res, [delta({ tool_calls: [{ index: 0, id: 'd1', type: 'function', function: { name: shell, arguments: JSON.stringify({ command: `Remove-Item "${victim}"; rm "${victim}"` }) } }] })]));
  s.script.push((b, res) => sse(res, [delta({ content: '你沒有同意，所以沒刪。' })]));
  const b = new ApiBrain({ cwd: dir, confirm: 'ask' }, null, { role: 'worker', target: target(s.url) });
  const asked = [];
  b.confirm = async (q) => { asked.push(q); return false; };
  b.start();
  const ev = await run(b, '刪掉 keep.txt');
  s.server.close();
  assert.equal(asked.length, 1);
  assert.match(asked[0], /Remove-Item|rm/);
  assert.ok(fs.existsSync(victim));
  assert.match(s.reqs[1].body.messages.find((m) => m.role === 'tool').content, /沒有執行：使用者沒有同意/);
  assert.equal(ev.r.ok, true);
});

t('迴圈：調度模式下主大腦自己動手太多步會被擋，要交給背景', async () => {
  const s = await mockServer();
  const call = (id) => (b, res) => sse(res, [delta({ tool_calls: [{ index: 0, id, type: 'function', function: { name: 'Read', arguments: '{"file_path":"x"}' } }] })]);
  s.script.push(call('a'), call('b'), call('c'));
  s.script.push((b, res) => sse(res, [delta({ content: '我交給背景。' })]));
  const b = new ApiBrain({ cwd: dir, confirm: 'bypass' }, null, { target: target(s.url), tasks: { start() {}, running: () => [], list: () => [] } });
  b.start();
  await run(b, '查很多東西');
  s.server.close();
  const toolMsgs = s.reqs[3].body.messages.filter((m) => m.role === 'tool');
  assert.equal(toolMsgs.length, 3);
  assert.match(toolMsgs[2].content, /start_background_task/);
});

t('迴圈：說到一半被打斷 → 停下來，紀錄補齊，下一句照常', async () => {
  const s = await mockServer();
  s.script.push((b, res) => sse(res, Array.from({ length: 40 }, (_, i) => delta({ content: `第${i}句。` })), 50));
  s.script.push((b, res) => sse(res, [delta({ tool_calls: [{ index: 0, id: 'w1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"x"}' } }] })]));
  s.script.push((b, res) => sse(res, [delta({ content: '好。' })]));
  const b = new ApiBrain({ cwd: dir, confirm: 'bypass' }, null, { target: target(s.url) });
  b.start();
  const p = run(b, '講個長故事');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(b.busy, true);
  await b.interrupt();
  const ev = await p;
  assert.equal(ev.r.ok, false);
  assert.equal(ev.r.error, '被打斷了');
  assert.equal(b.busy, false);
  assert.match(b.history.at(-1).content, /（被打斷）$/);
  const ev2 = await run(b, '換個話題');
  s.server.close();
  assert.equal(ev2.r.ok, true);
  const roles = s.reqs[2].body.messages.map((m) => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'user', 'assistant', 'tool']);
});

t('迴圈：思考內容（reasoning_content）原樣送回去；被拒絕就拿掉再試', async () => {
  const s = await mockServer();
  s.script.push((b, res) => sse(res, [delta({ reasoning_content: '想一想' }), delta({ tool_calls: [{ index: 0, id: 't1', type: 'function', function: { name: 'Read', arguments: '{"file_path":"x"}' } }] })]));
  s.script.push((b, res) => json(res, { error: { message: 'unknown field reasoning_content' } }, 400));
  s.script.push((b, res) => sse(res, [delta({ content: '好。' })]));
  const b = new ApiBrain({ cwd: dir, confirm: 'bypass' }, null, { role: 'worker', target: target(s.url) });
  b.start();
  const ev = await run(b, '想');
  s.server.close();
  assert.equal(ev.r.ok, true);
  assert.equal(s.reqs[1].body.messages.find((m) => m.role === 'assistant').reasoning_content, '想一想');
  assert.equal(s.reqs[2].body.messages.find((m) => m.role === 'assistant').reasoning_content, undefined);
});

t('紀錄：太長從最舊的一輪丟，舊截圖換成文字', () => {
  const b = new ApiBrain({ cwd: dir, historyMessages: 10 }, null, { target: target('http://x') });
  for (let i = 0; i < 8; i++) {
    b.history.push({ role: 'user', content: [{ type: 'text', text: 'q' + i }, { type: 'image_url', image_url: { url: 'data:x' } }], _turn: true });
    b.history.push({ role: 'assistant', content: 'a' + i });
  }
  b.trim();
  assert.equal(b.history.length, 10);
  assert.ok(b.history[0]._turn);
  assert.equal(b.history.filter((m) => Array.isArray(m.content)).length, 2);
  assert.match(b.history[0].content, /^q3.*已經從紀錄裡拿掉/);
});

// ── 備援 ──
t('備援：主要的還沒開口就失敗 → 換備援重做同一句；開口之後失敗就不換', async () => {
  const a = await mockServer(), c = await mockServer();
  a.script.push((b, res) => json(res, { error: { message: 'bad key' } }, 401));
  c.script.push((b, res) => sse(res, [delta({ content: '備援來回答。' })]));
  a.script.push((b, res) => sse(res, [delta({ content: '主要的回來了。' })]));
  const chain = [target(a.url, { provider: 'p1', model: 'm1' }), target(c.url, { provider: 'p2', model: 'm2' })];
  const fb = createBrain({ cwd: dir, confirm: 'bypass' }, null, { chain });
  assert.ok(fb instanceof FallbackBrain);
  const ctl = { look: async () => ({ total: 0, shots: [] }) };
  fb.control = ctl;
  fb.start();
  fb.note('剛才的提醒');
  const ev = await run(fb, '你好');
  assert.equal(ev.r.ok, true);
  assert.equal(ev.r.via, 'p2');
  assert.equal(ev.text, '備援來回答。');
  assert.match(ev.notices.join(), /p1\/m1 失敗.*改用備援 p2\/m2/);
  const sent = c.reqs[0].body.messages.at(-1).content;
  assert.match(sent, /剛才的提醒/);
  assert.match(sent, /備援模型 m2/);
  assert.equal(fb.members[1].control, ctl);                  // 外面設的屬性也轉給備援
  const ev2 = await run(fb, '再來');                          // 下一句還是先試主要的
  assert.equal(ev2.r.via, 'p1');
  assert.equal(ev2.text, '主要的回來了。');
  a.script.push((b, res) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.write(`data: ${JSON.stringify(delta({ content: '說到一半' }))}\n\n`); setTimeout(() => res.destroy(), 150); });
  const ev3 = await run(fb, '第三句');
  a.server.close(); c.server.close();
  assert.equal(ev3.r.ok, false);
  assert.equal(ev3.r.via, 'p1');
  assert.equal(c.reqs.length, 1);
  assert.equal(fb.busy, false);
  fb.stop();
});

t('備援：被打斷不算失敗，不會換備援', async () => {
  const a = await mockServer(), c = await mockServer();
  a.script.push((b, res) => sse(res, Array.from({ length: 30 }, () => delta({ content: '' })), 50));
  const fb = createBrain({ cwd: dir }, null, { chain: [target(a.url, { provider: 'p1' }), target(c.url, { provider: 'p2' })] });
  fb.start();
  const p = run(fb, '嗨');
  await new Promise((r) => setTimeout(r, 200));
  await fb.interrupt();
  const ev = await p;
  a.server.close(); c.server.close();
  assert.equal(ev.r.ok, false);
  assert.equal(c.reqs.length, 0);
});

(async () => {
  for (const [name, fn] of tests) {
    try { await fn(); passed++; console.log('通過  ' + name); }
    catch (e) { console.log('失敗  ' + name + '\n' + (e.stack || e)); process.exitCode = 1; }
  }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  console.log(process.exitCode ? `模型供應商測試：${passed}/${tests.length} 通過` : `模型供應商測試 ${passed} 項全部通過`);
  setTimeout(() => process.exit(process.exitCode || 0), 100);
})();
