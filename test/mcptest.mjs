// 外部 agent 的 MCP 伺服器（node test/mcptest.mjs）：OAuth（同意碼、PKCE、refresh 輪替、重複使用撤銷）、
// MCP 的 initialize / tools/list / tools/call、固定權杖、停用、總開關、通知、把關沿用 Astro 那套。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Phone } from '../phone.mjs';
import { Tasks } from '../tasks.mjs';
import { Astro, writeAstroConfig } from '../astro.mjs';
import { McpServer, loadMcpConfig, saveMcpConfig, addClient, addStaticToken, addSigKey, sha } from '../mcp.mjs';
import { signRequest, verifyRequest, contentDigest } from '../httpsig.mjs';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('通過  ' + name); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mcp-'));
const dir = path.join(root, 'clients');
fs.mkdirSync(dir);
const cfgFile = path.join(dir, 'mcp.json');
const c0 = loadMcpConfig(cfgFile);
const duetSecret = addClient(c0, 'claude-duet', { label: 'Claude Duet' });
const astroSecret = addClient(c0, 'astro', { label: 'Astro', anyHttpsRedirect: true });
const astroStatic = addStaticToken(c0, 'astro', 'test');
saveMcpConfig(cfgFile, c0);
const duetId = c0.clients['claude-duet'].clientId, astroId = c0.clients.astro.clientId;

class FakeWorker extends EventEmitter { start() {} send() {} stop() {} async interrupt() {} }
const workers = [];
const tasks = new Tasks({ makeWorker: () => { const w = new FakeWorker(); workers.push(w); return w; } });
const notes = [];
let lastReq = null, lastCode = '', approveResolve = null, closed = [];
const byTask = new Map();
const mcp = new McpServer({ dir, workRoot: path.join(root, 'work'), publicUrl: 'https://jarvis.example.test', log: () => {}, noTimer: true, home: root, protect: [dir],
  start: (inst, title, ins, opts) => { const x = tasks.start(title, ins, opts); byTask.set(x.id, inst); return x; }, cancel: (id) => tasks.cancel(id), reply: (id, m) => tasks.resume(id, m),
  notify: (a, b, o = {}) => notes.push((o.quiet ? '[q]' : '') + a + '｜' + b),
  approve: (r) => { lastReq = r; lastCode = r.code; return { promise: new Promise((res) => { approveResolve = res; }), close: (why) => closed.push(why) }; } });
const oldAstro = new Astro({ configFile: path.join(root, 'astro.json'), dataFile: path.join(root, 'astro-tasks.json'), workDir: path.join(root, 'astro-work'), log: () => {},
  start: (title, ins) => tasks.start(title, ins), cancel: (id) => tasks.cancel(id), masterOff: () => mcp.masterOff() });
tasks.on('finished', (task) => byTask.get(task.id)?.finished(task));
tasks.on('waiting', (task) => byTask.get(task.id)?.waiting(task));
const phone = new Phone({ dir: root, name: 'Test', port: 0, log: () => {}, astro: (req, res) => oldAstro.handle(req, res), mcp });
await phone.start();
const base = `http://127.0.0.1:${phone.port}`;
const cf = (ip = '160.79.104.10', country = 'US') => ({ 'cf-connecting-ip': ip, 'cf-ray': '8f00000000000000-TPE', 'cdn-loop': 'cloudflare', 'cf-ipcountry': country });
const req = (p, { method = 'GET', headers = {}, body, form, ip, country } = {}) => fetch(base + p, { method, redirect: 'manual',
  headers: { ...cf(ip, country), ...(body ? { 'content-type': 'application/json' } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...headers },
  body: body ? JSON.stringify(body) : form ? new URLSearchParams(form).toString() : undefined });
const rpc = async (token, method, params, id = 1, opt = {}) => {
  const r = await req('/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' }, body: { jsonrpc: '2.0', id, method, params }, ...opt });
  return { status: r.status, body: r.status === 202 ? null : await r.json().catch(() => null), headers: r.headers };
};
const pkce = () => { const v = crypto.randomBytes(32).toString('base64url'); return { v, c: crypto.createHash('sha256').update(v).digest('base64url') }; };
const CB = 'https://claude.ai/api/mcp/auth_callback';
async function startAuth(clientId = duetId, p = pkce(), redirect = CB) {
  const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, state: 'st1', code_challenge: p.c, code_challenge_method: 'S256', resource: 'https://jarvis.example.test/mcp', scope: 'jarvis' });
  const r = await req('/oauth/authorize?' + q, { ip: '1.2.3.4', country: 'TW' });
  return { r, p, loc: r.headers.get('location') };
}
const ridOf = (loc) => new URL(loc, base).searchParams.get('rid');

await t('探索：protected resource / authorization server metadata', async () => {
  const pr = await (await req('/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(pr.resource, 'https://jarvis.example.test/mcp');
  assert.deepEqual(pr.authorization_servers, ['https://jarvis.example.test']);
  const as = await (await req('/.well-known/oauth-authorization-server')).json();
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.token_endpoint.endsWith('/oauth/token') && !as.registration_endpoint);
});
await t('/mcp 沒帶權杖、帶錯權杖：401 + WWW-Authenticate 指向 metadata', async () => {
  const r = await req('/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate'), /resource_metadata="https:\/\/jarvis\.example\.test\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.equal((await rpc('mcpat_wrong', 'initialize', {})).status, 401);
  assert.equal((await rpc(astroStatic + 'x', 'initialize', {})).status, 401);
  assert.equal(tasks.list.length, 0);
});
await t('授權：不認得的 client、不允許的 redirect_uri、沒有 PKCE 都不給', async () => {
  assert.equal((await startAuth('nobody')).r.status, 400);
  assert.equal((await startAuth(duetId, pkce(), 'https://evil.example/cb')).r.status, 400);
  const q = new URLSearchParams({ response_type: 'code', client_id: duetId, redirect_uri: CB, state: 's' });
  const r = await req('/oauth/authorize?' + q);
  assert.equal(r.status, 302); assert.match(r.headers.get('location'), /^https:\/\/claude\.ai\/.*error=invalid_request/);
});
let duetTokens, duetP;
await t('授權：只打開網址拿不到東西；同意碼錯的不行；輸入對的同意碼才發授權碼', async () => {
  const { r, p, loc } = await startAuth();
  duetP = p;
  assert.equal(r.status, 302); assert.match(loc, /^\/oauth\/authorize\/wait\?rid=/);
  assert.match(lastCode, /^\d{8}$/);
  const page = await req(loc);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes('Claude Duet') && !html.includes(lastCode), '頁面不能露出同意碼');
  const rid = ridOf(loc);
  const wrong = await req('/oauth/authorize/wait', { method: 'POST', form: { rid, code: '00000000' === lastCode ? '11111111' : '00000000' } });
  assert.equal(wrong.status, 200); assert.match(await wrong.text(), /同意碼不對/);
  const ok = await req('/oauth/authorize/wait', { method: 'POST', form: { rid, code: lastCode } });
  assert.equal(ok.status, 302);
  const u = new URL(ok.headers.get('location'));
  assert.equal(u.origin + u.pathname, CB); assert.equal(u.searchParams.get('state'), 'st1');
  const code = u.searchParams.get('code');
  assert.ok(code);
  assert.ok(closed.length >= 1, '手機上的待決定要收掉');
  // 換權杖：secret 錯、verifier 錯都不行
  assert.equal((await req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: CB, code_verifier: p.v, client_id: duetId, client_secret: 'mcpcs_wrong' } })).status, 401);
  const bad = await req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: CB, code_verifier: 'x'.repeat(43), client_id: duetId, client_secret: duetSecret } });
  assert.equal(bad.status, 400);
  // 上面那次已經把授權碼用掉（一次性），重新走一次
  const again = await startAuth(duetId, p);
  const ok2 = await req('/oauth/authorize/wait', { method: 'POST', form: { rid: ridOf(again.loc), code: lastCode } });
  const code2 = new URL(ok2.headers.get('location')).searchParams.get('code');
  const basic = 'Basic ' + Buffer.from(encodeURIComponent(duetId) + ':' + encodeURIComponent(duetSecret)).toString('base64');
  const tok = await req('/oauth/token', { method: 'POST', headers: { authorization: basic }, form: { grant_type: 'authorization_code', code: code2, redirect_uri: CB, code_verifier: p.v, resource: 'https://jarvis.example.test/mcp' } });
  assert.equal(tok.status, 200);
  duetTokens = await tok.json();
  assert.match(duetTokens.access_token, /^mcpat_/); assert.match(duetTokens.refresh_token, /^mcprt_/); assert.equal(duetTokens.expires_in, 3600);
  // 同一個授權碼再用一次：拒絕，並撤銷那次發出的權杖
  const re = await req('/oauth/token', { method: 'POST', headers: { authorization: basic }, form: { grant_type: 'authorization_code', code: code2, redirect_uri: CB, code_verifier: p.v } });
  assert.equal(re.status, 400);
  assert.equal((await rpc(duetTokens.access_token, 'ping', {})).status, 401);
  // 重新授權一次拿可以用的權杖（這次用手機按同意）
  const third = await startAuth(duetId, p);
  approveResolve(true);
  await new Promise((r) => setTimeout(r, 20));
  const ok3 = await req(third.loc);
  assert.equal(ok3.status, 302);
  const code3 = new URL(ok3.headers.get('location')).searchParams.get('code');
  duetTokens = await (await req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code: code3, redirect_uri: CB, code_verifier: p.v, client_id: duetId, client_secret: duetSecret } })).json();
  assert.ok(duetTokens.access_token);
});
await t('權杖只存雜湊', () => {
  const raw = fs.readFileSync(path.join(dir, 'mcp-tokens.json'), 'utf8') + fs.readFileSync(cfgFile, 'utf8');
  for (const s of [duetTokens.access_token, duetTokens.refresh_token, duetSecret, astroSecret, astroStatic]) assert.ok(!raw.includes(s));
  assert.ok(raw.includes(sha(duetTokens.access_token)));
});
await t('同意碼輸錯 5 次就作廢，拒絕也會跳回 access_denied', async () => {
  const { loc } = await startAuth();
  const rid = ridOf(loc);
  let last;
  for (let i = 0; i < 5; i++) last = await req('/oauth/authorize/wait', { method: 'POST', form: { rid, code: lastCode === '12345678' ? '87654321' : '12345678' } });
  assert.equal(last.status, 302); assert.match(last.headers.get('location'), /error=access_denied/);
  const d = await startAuth();
  const den = await req('/oauth/authorize/wait', { method: 'POST', form: { rid: ridOf(d.loc), deny: '1' } });
  assert.match(den.headers.get('location'), /error=access_denied/);
});
await t('MCP：initialize、tools/list、通知回 202', async () => {
  const r = await rpc(duetTokens.access_token, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(r.status, 200); assert.equal(r.body.result.protocolVersion, '2025-06-18'); assert.ok(r.body.result.capabilities.tools);
  assert.equal((await rpc(duetTokens.access_token, 'initialize', { protocolVersion: '2099-01-01' })).body.result.protocolVersion, '2025-11-25');
  const n = await req('/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + duetTokens.access_token }, body: { jsonrpc: '2.0', method: 'notifications/initialized' } });
  assert.equal(n.status, 202);
  const l = await rpc(duetTokens.access_token, 'tools/list', {});
  assert.deepEqual(l.body.result.tools.map((x) => x.name), ['jarvis_message', 'jarvis_task_status', 'jarvis_reply', 'jarvis_cancel_task', 'jarvis_health']);
  assert.equal((await rpc(duetTokens.access_token, 'nope/nope', {})).body.error.code, -32601);
  assert.equal((await req('/mcp', { headers: { authorization: 'Bearer ' + duetTokens.access_token } })).status, 405);
});
await t('第一次連進來會通知', () => { assert.ok(notes.some((n) => n.includes('第一次') && n.includes('Claude Duet'))); });
await t('MCP：交辦工作 → 背景工作（標明是哪個 agent）→ 查結果；回覆裡的權杖會遮掉', async () => {
  const p = rpc(duetTokens.access_token, 'tools/call', { name: 'jarvis_message', arguments: { text: '整理一下下載資料夾', wait: 0 } });
  const r = await p;
  const job = r.body.result.structuredContent;
  assert.equal(job.status, 'running');
  const task = tasks.list.at(-1);
  assert.match(task.title, /^Claude Duet：/); assert.match(task.instructions, /外部 AI 助理 Claude Duet/);
  workers.at(-1).emit('done', { ok: true, result: '好了 ' + duetTokens.access_token });
  const s = await rpc(duetTokens.access_token, 'tools/call', { name: 'jarvis_task_status', arguments: { id: job.id } });
  assert.equal(s.body.result.structuredContent.status, 'done');
  assert.ok(!s.body.result.structuredContent.reply.includes(duetTokens.access_token));
  const h = await rpc(duetTokens.access_token, 'tools/call', { name: 'jarvis_health', arguments: {} });
  assert.equal(h.body.result.structuredContent.ok, true);
});
await t('每個 client 分開：別的 client 查不到這邊的工作；同時最多 2 件', async () => {
  const a = await rpc(duetTokens.access_token, 'tools/call', { name: 'jarvis_message', arguments: { text: 'a', wait: 0 } });
  await rpc(duetTokens.access_token, 'tools/call', { name: 'jarvis_message', arguments: { text: 'b', wait: 0 } });
  const third = await rpc(duetTokens.access_token, 'tools/call', { name: 'jarvis_message', arguments: { text: 'c', wait: 0 } });
  assert.equal(third.body.result.isError, true); assert.match(third.body.result.content[0].text, /same time/);
  const other = await rpc(astroStatic, 'tools/call', { name: 'jarvis_task_status', arguments: { id: a.body.result.structuredContent.id } });
  assert.equal(other.body.result.isError, true);
  const cx = await rpc(duetTokens.access_token, 'tools/call', { name: 'jarvis_cancel_task', arguments: { id: a.body.result.structuredContent.id } });
  assert.equal(cx.status, 200);
  for (const w of workers.slice(-2)) w.emit('done', { ok: true, result: 'x' });
});
await t('refresh token 輪替：換過的舊 refresh 再用一次 → 整條撤銷並通知', async () => {
  const f = (rt) => req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: rt, client_id: duetId, client_secret: duetSecret } });
  const r1 = await (await f(duetTokens.refresh_token)).json();
  assert.ok(r1.access_token && r1.refresh_token !== duetTokens.refresh_token);
  assert.equal((await rpc(r1.access_token, 'ping', {})).status, 200);
  const reuse = await f(duetTokens.refresh_token);
  assert.equal(reuse.status, 400);
  assert.equal((await rpc(r1.access_token, 'ping', {})).status, 401, '整條撤銷：新的 access 也失效');
  assert.equal((await f(r1.refresh_token)).status, 400);
  assert.ok(notes.some((n) => n.includes('重複使用')));
  // 別的 client 拿不到 Duet 的 refresh
  assert.equal((await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: r1.refresh_token, client_id: astroId, client_secret: astroSecret } })).status, 400);
});
await t('固定權杖（給不支援 OAuth 的 agent）：可以用，換國家會通知但不擋，撤銷後不能用', async () => {
  assert.equal((await rpc(astroStatic, 'ping', {}, 1, { ip: '2606:54c1:1:6f::2', country: 'US' })).status, 200);
  assert.equal((await rpc(astroStatic, 'ping', {}, 1, { ip: '203.0.113.9', country: 'JP' })).status, 200);
  assert.ok(notes.some((n) => n.includes('新的國家') && n.includes('JP')));
  const c = loadMcpConfig(cfgFile); c.clients.astro.staticTokens[0].revoked = true; saveMcpConfig(cfgFile, c);
  assert.equal((await rpc(astroStatic, 'ping', {})).status, 401);
  const ev = fs.readFileSync(path.join(dir, 'mcp-events.log'), 'utf8');
  assert.ok(ev.includes('"client":"astro","ip"') && ev.includes('"tokenKind":"static-revoked","tokenClient":"astro"'), '被拒時要記下是撤銷過的固定權杖');
  assert.ok(!ev.includes(astroStatic), '事件紀錄不能有權杖本身');
  assert.equal((await rpc('mcpst_nope', 'ping', {})).status, 401);
  assert.equal((await rpc('mcpat_nope', 'ping', {})).status, 401);
  const ev2 = fs.readFileSync(path.join(dir, 'mcp-events.log'), 'utf8');
  assert.ok(ev2.includes('"tokenKind":"static-unknown"') && ev2.includes('"tokenKind":"oauth-expired-or-unknown"'));
});
await t('短時間大量失敗會通知（不擋）', async () => {
  for (let i = 0; i < 10; i++) await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: 'x', client_id: astroId, client_secret: 'bad' } });
  assert.ok(notes.some((n) => n.includes('失敗') && n.includes('Astro')));
  const tok = await req('/oauth/token', { method: 'POST', form: { grant_type: 'refresh_token', refresh_token: 'x', client_id: astroId, client_secret: astroSecret } });
  assert.equal(tok.status, 400, '對的 secret 還是可以通（不擋），只是 refresh 不對');
});
await t('停用 client：權杖失效、不能授權', async () => {
  const c = loadMcpConfig(cfgFile); c.clients.astro.enabled = false; saveMcpConfig(cfgFile, c);
  assert.equal((await startAuth(astroId)).r.status, 400);
  c.clients.astro.enabled = true; saveMcpConfig(cfgFile, c);
});
await t('總開關：MCP、授權、舊的 /astro 全部停，還在跑的工作取消', async () => {
  const at = await (async () => { const a = await startAuth(duetId, duetP); const ok = await req('/oauth/authorize/wait', { method: 'POST', form: { rid: ridOf(a.loc), code: lastCode } }); const code = new URL(ok.headers.get('location')).searchParams.get('code'); const tr = await req('/oauth/token', { method: 'POST', form: { grant_type: 'authorization_code', code, redirect_uri: CB, code_verifier: duetP.v, client_id: duetId, client_secret: duetSecret } }); const tj = await tr.json(); return tj.access_token; })();
  const run = await rpc(at, 'tools/call', { name: 'jarvis_message', arguments: { text: '跑久一點', wait: 0 } });
  const c = loadMcpConfig(cfgFile); c.enabled = false; saveMcpConfig(cfgFile, c);
  assert.equal((await rpc(at, 'ping', {})).status, 503);
  assert.equal((await startAuth()).r.status, 503);
  const astroToken = JSON.parse(fs.readFileSync(path.join(root, 'astro.json'), 'utf8')).token;
  assert.equal((await req('/astro/health', { headers: { authorization: 'Bearer ' + astroToken } })).status, 503);
  mcp.tick();
  await new Promise((r) => setTimeout(r, 50));
  const inst = mcp.inst('claude-duet');
  assert.equal(inst.running().length, 0);
  assert.ok(run.body?.result?.structuredContent?.id, JSON.stringify(run));
  c.enabled = true; saveMcpConfig(cfgFile, c);
  assert.equal((await rpc(at, 'ping', {})).status, 200);
});
await t('舊的 /astro：ipLock=false 時不看來源位置、只驗密鑰', async () => {
  const f = path.join(root, 'astro.json');
  const a = { ...JSON.parse(fs.readFileSync(f, 'utf8')), learn: false };
  writeAstroConfig(f, a);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await req('/astro/health', { headers: { authorization: 'Bearer ' + a.token }, ip: '198.18.0.1' })).status, 403);
  writeAstroConfig(f, { ...a, ipLock: false });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await req('/astro/health', { headers: { authorization: 'Bearer ' + a.token }, ip: '198.18.0.1' })).status, 200);
  assert.equal((await req('/astro/health', { headers: { authorization: 'Bearer astro_wrong' }, ip: '198.18.0.1' })).status, 401);
});
await t('把關沿用 Astro 那套：標明 agent 名稱、刪除一律擋、設定和紀錄檔一律擋', async () => {
  const { astroGate } = await import('../astro.mjs');
  const inst = mcp.inst('claude-duet');
  const pol = inst.policy(root);
  assert.equal(pol.label, 'Claude Duet');
  assert.match(astroGate('Bash', { command: 'Remove-Item C:\\x.txt' }, '', pol).deny, /Claude Duet/);
  assert.ok(astroGate('Read', { file_path: path.join(dir, 'mcp-tokens.json') }, '', pol).deny);
  assert.ok(astroGate('Write', { file_path: path.join(dir, 'x.txt'), content: 'x' }, '', pol).deny);
  assert.match(astroGate('Bash', { command: 'git push' }, '', pol).ask.speech, /^Claude Duet 交辦的工作要/);
  inst.audit(1, 'Read', { file_path: 'C:\\a.txt' }, pol, 'allowed');
  assert.ok(fs.readFileSync(path.join(dir, 'mcp-claude-duet-files.log'), 'utf8').includes('"client":"mcp-claude-duet"'));
});

// ── 來源限制（claude-duet 只收 Anthropic 出口 IP）─────────────────────────
const ANTHROPIC = ['160.79.104.0/21', '153.61.208.0/20'];
{
  const c = loadMcpConfig(cfgFile);
  const sec = addClient(c, 'duet2', { label: 'Duet 2' });
  c.clients.duet2.allowIps = ANTHROPIC; c.clients.duet2.firstSeenAt = new Date().toISOString();
  saveMcpConfig(cfgFile, c);
  const id2 = c.clients.duet2.clientId;
  const tok = mcp.tokens.issue('duet2');
  await t('來源限制：Anthropic 的出口 IP 照常能用 /mcp', async () => {
    assert.equal((await rpc(tok.access, 'ping', {}, 1, { ip: '160.79.106.21' })).status, 200);
    assert.equal((await rpc(tok.access, 'ping', {}, 1, { ip: '153.61.215.1' })).status, 200);
  });
  await t('來源限制：別的 IP 拿同一把權杖 → 403，記錄並推播', async () => {
    const before = notes.length;
    assert.equal((await rpc(tok.access, 'ping', {}, 1, { ip: '1.2.3.4', country: 'TW' })).status, 403);
    assert.equal((await rpc(tok.access, 'ping', {}, 1, { ip: '2001:db8::1' })).status, 403);
    assert.ok(notes.slice(before).some((n) => n.includes('擋下') && n.includes('1.2.3.4') && !n.startsWith('[q]')), '要推播');
    assert.ok(fs.readFileSync(path.join(dir, 'mcp-events.log'), 'utf8').includes('"type":"ip-blocked","client":"duet2","ip":"1.2.3.4"'));
  });
  await t('來源限制：沒經過 Cloudflare 的（CF 標頭不齊）不信任 CF-Connecting-IP → 403', async () => {
    const r = await fetch(base + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + tok.access, 'content-type': 'application/json', 'cf-connecting-ip': '160.79.104.10' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    assert.equal(r.status, 403);
  });
  await t('來源限制：/oauth/token 從別的 IP → 403（不管 secret 對不對）；Anthropic IP 正常驗 secret', async () => {
    const form = { grant_type: 'refresh_token', refresh_token: tok.refresh, client_id: id2, client_secret: sec };
    assert.equal((await req('/oauth/token', { method: 'POST', form, ip: '1.2.3.4' })).status, 403);
    const ok = await req('/oauth/token', { method: 'POST', form, ip: '160.79.104.10' });
    assert.equal(ok.status, 200);
  });
  await t('來源限制：公開的 /.well-known 和授權頁（使用者瀏覽器）不擋', async () => {
    assert.equal((await req('/.well-known/oauth-protected-resource/mcp', { ip: '1.2.3.4' })).status, 200);
    assert.equal((await req('/.well-known/oauth-authorization-server', { ip: '1.2.3.4' })).status, 200);
    const p = pkce();
    const q = new URLSearchParams({ response_type: 'code', client_id: id2, redirect_uri: CB, state: 's', code_challenge: p.c, code_challenge_method: 'S256' });
    assert.equal((await req('/oauth/authorize?' + q, { ip: '1.2.3.4' })).status, 302);
  });
}

// ── HTTP 訊息簽章（RFC 9421，Ed25519）─────────────────────────────────
{
  const BASE = 'https://jarvis.example.test';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const other = crypto.generateKeyPairSync('ed25519');
  const c = loadMcpConfig(cfgFile);
  addClient(c, 'signer', { label: 'Signer' });
  c.clients.signer.firstSeenAt = new Date().toISOString();
  const st = addStaticToken(c, 'signer', 'sig test');
  addSigKey(c, 'signer', 'test-key', publicKey.export({ type: 'spki', format: 'pem' }));
  assert.throws(() => addSigKey(c, 'signer', 'rsa', crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'pem' })));
  saveMcpConfig(cfgFile, c);
  const body = (id = 1) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
  const send = (headers, b, ip = '198.51.100.7') => fetch(base + '/mcp', { method: 'POST', headers: { ...cf(ip), 'content-type': 'application/json', ...headers }, body: b });
  const signed = (b, o = {}) => signRequest({ method: 'POST', url: '/mcp', headers: { authorization: 'Bearer ' + st, 'content-type': 'application/json' }, body: b }, { privateKey, keyid: 'test-key', base: BASE, ...o });
  await t('簽章第一階段：沒帶簽章 → 放行，記一筆 unsigned', async () => {
    assert.equal((await send({ authorization: 'Bearer ' + st }, body())).status, 200);
    assert.ok(fs.readFileSync(path.join(dir, 'mcp-events.log'), 'utf8').includes('"type":"unsigned","client":"signer"'));
  });
  await t('簽章：正確的簽章 → 200', async () => {
    const b = body(2); assert.equal((await send(signed(b), b)).status, 200);
  });
  await t('簽章：內容被改（Content-Digest 對不上）→ 401', async () => {
    const b = body(3), h = signed(b);
    const r = await send(h, body(4)); assert.equal(r.status, 401); assert.match((await r.json()).error_description, /Content-Digest/);
  });
  await t('簽章：連 Content-Digest 一起改（簽章對不上）→ 401', async () => {
    const b = body(5), h = signed(b), b2 = body(6);
    const r = await send({ ...h, 'content-digest': contentDigest(b2) }, b2); assert.equal(r.status, 401); assert.match((await r.json()).error_description, /簽章驗不過/);
  });
  await t('簽章：同一個請求再送一次（重放）→ 401', async () => {
    const b = body(7), h = signed(b);
    assert.equal((await send(h, b)).status, 200);
    const r = await send(h, b); assert.equal(r.status, 401); assert.match((await r.json()).error_description, /重放/);
  });
  await t('簽章：created 超過 ±300 秒（過期、未來）→ 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const created of [now - 301, now + 301]) { const b = body(8); const r = await send(signed(b, { created }), b); assert.equal(r.status, 401); assert.match((await r.json()).error_description, /超出/); }
    const b = body(9); assert.equal((await send(signed(b, { created: now - 250 }), b)).status, 200);
  });
  await t('簽章：別把鑰匙簽的、不認得的 keyid、換了權杖 → 401', async () => {
    let b = body(10); assert.equal((await send(signed(b, { privateKey: other.privateKey }), b)).status, 401);
    b = body(11); assert.equal((await send(signed(b, { keyid: 'nobody' }), b)).status, 401);
    b = body(12); const h = signed(b); assert.equal((await send({ ...h, authorization: 'Bearer ' + astroStatic }, b)).status, 401);
  });
  await t('簽章：沒簽 authorization / content-digest、簽了 Cloudflare 會改的標頭 → 401', async () => {
    let b = body(13); let r = await send(signed(b, { components: ['@method', '@target-uri', 'content-digest'] }), b); assert.equal(r.status, 401); assert.match((await r.json()).error_description, /authorization/);
    b = body(14); r = await send(signed(b, { components: ['@method', '@target-uri', 'authorization'] }), b); assert.equal(r.status, 401);
    b = body(15); r = await send(signRequest({ method: 'POST', url: '/mcp', headers: { authorization: 'Bearer ' + st, 'cf-ray': '8f00000000000000-TPE' }, body: b }, { privateKey, keyid: 'test-key', base: BASE, components: ['@method', '@target-uri', 'content-digest', 'authorization', 'cf-ray'] }), b); assert.equal(r.status, 401); assert.match((await r.json()).error_description, /cf-ray/);
    b = body(16); assert.equal((await send(signed(b, { components: ['@method', '@authority', '@path', 'content-digest', 'authorization'] }), b)).status, 200);
  });
  await t('簽章：alg 不是 ed25519、缺 nonce → 401；只帶 Signature 不帶 Signature-Input → 401', async () => {
    const b = body(17), h = signed(b);
    let r = await send({ ...h, 'signature-input': h['signature-input'].replace('alg="ed25519"', 'alg="rsa-pss-sha512"') }, b); assert.equal(r.status, 401);
    r = await send({ ...h, 'signature-input': h['signature-input'].replace(/;nonce="[^"]+"/, '') }, b); assert.equal(r.status, 401);
    const { ['signature-input']: _, ...noInput } = signed(body(18)); r = await send(noInput, body(18)); assert.equal(r.status, 401);
  });
  await t('簽章第二階段：requireSignature=true → 沒簽章 401、有效簽章 200', async () => {
    const c2 = loadMcpConfig(cfgFile); c2.clients.signer.requireSignature = true; saveMcpConfig(cfgFile, c2);
    assert.equal((await send({ authorization: 'Bearer ' + st }, body(19))).status, 401);
    const b = body(20); assert.equal((await send(signed(b), b)).status, 200);
    const c3 = loadMcpConfig(cfgFile); c3.clients.signer.requireSignature = false; saveMcpConfig(cfgFile, c3);
  });
  await t('簽章：nonce 存檔，重開（新的伺服器實例）後重放還是擋', () => {
    const b = body(21), h = signed(b);
    const reqObj = { method: 'POST', url: '/mcp', headers: { ...h } };
    const keys = loadMcpConfig(cfgFile).clients.signer.sigKeys;
    assert.equal(mcp.sigCheck('signer', reqObj, Buffer.from(b), '/mcp'), null);
    const mcp2 = new McpServer({ dir, publicUrl: BASE, noTimer: true, log: () => {} });
    assert.match(mcp2.sigCheck('signer', reqObj, Buffer.from(b), '/mcp'), /重放/);
    assert.equal(verifyRequest(reqObj, Buffer.from(b), { keys, base: BASE }).ok, true);   // 不給 nonce 紀錄時只驗簽章本身
  });
  await t('固定權杖可以設期限，到期就不能用', async () => {
    const c4 = loadMcpConfig(cfgFile); const tk = addStaticToken(c4, 'signer', 'short', { days: 1 }); c4.clients.signer.staticTokens.at(-1).expiresAt = new Date(Date.now() - 1000).toISOString(); saveMcpConfig(cfgFile, c4);
    assert.equal((await send({ authorization: 'Bearer ' + tk }, body(22))).status, 401);
  });
}

// ── 同意碼：總量限制、同時只能一個待同意請求、通知上標來源 ─────────────────────
{
  const c = loadMcpConfig(cfgFile);
  addClient(c, 'lockme', { label: 'Lock Me' }); addClient(c, 'srcme', { label: 'Src Me' });
  saveMcpConfig(cfgFile, c);
  const lid = c.clients.lockme.clientId, sid = c.clients.srcme.clientId;
  const auth = (id, ip, country) => { const p = pkce(); const q = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: CB, state: 's', code_challenge: p.c, code_challenge_method: 'S256' }); return req('/oauth/authorize?' + q, { ip, country }); };
  const wrongCode = () => (lastCode === '00000000' ? '11111111' : '00000000');
  await t('同意通知標出 client、來源 IP、國家、是否在 Anthropic 官方 IP 範圍', async () => {
    let r = await auth(sid, '1.2.3.4', 'TW');
    assert.equal(r.status, 302);
    assert.equal(lastReq.client, 'srcme'); assert.equal(lastReq.ip, '1.2.3.4'); assert.equal(lastReq.country, 'TW'); assert.equal(lastReq.anthropic, false);
    await req('/oauth/authorize/wait', { method: 'POST', form: { rid: ridOf(r.headers.get('location')), deny: '1' } });
    r = await auth(sid, '160.79.106.21', 'US');
    assert.equal(lastReq.anthropic, true);
    await req('/oauth/authorize/wait', { method: 'POST', form: { rid: ridOf(r.headers.get('location')), deny: '1' } });
  });
  await t('同一個 client 同時只能有一個待同意的請求', async () => {
    const r1 = await auth(lid, '1.2.3.4', 'TW'); assert.equal(r1.status, 302);
    const r2 = await auth(lid, '1.2.3.4', 'TW'); assert.equal(r2.status, 429);
    await req('/oauth/authorize/wait', { method: 'POST', form: { rid: ridOf(r1.headers.get('location')), deny: '1' } });
    assert.equal((await auth(lid, '1.2.3.4', 'TW')).status, 302, '拒絕之後可以再開');
  });
  await t('同意碼一小時累計錯 10 次 → 鎖這個 client 一小時、推播；別的 client 不受影響；重開後還鎖著', async () => {
    // 上一個測試留下一個待同意的請求：錯 5 次作廢，再開一個錯 5 次 → 累計 10
    const before = notes.length;
    let pendingRid = [...mcp.pending.values()].find((r) => r.client === 'lockme').rid;
    for (let i = 0; i < 5; i++) await req('/oauth/authorize/wait', { method: 'POST', form: { rid: pendingRid, code: wrongCode() } });
    assert.ok(![...mcp.pending.values()].some((r) => r.client === 'lockme'), '錯 5 次這個請求作廢');
    const r = await auth(lid, '1.2.3.4', 'TW'); assert.equal(r.status, 302, '9 次以前還能開新的');
    pendingRid = ridOf(r.headers.get('location'));
    for (let i = 0; i < 5; i++) await req('/oauth/authorize/wait', { method: 'POST', form: { rid: pendingRid, code: wrongCode() } });
    assert.ok(Date.parse(loadMcpConfig(cfgFile).clients.lockme.approvalLockUntil) > Date.now() + 3500e3, '鎖一小時並存檔');
    assert.ok(notes.slice(before).some((n) => n.includes('同意碼被猜太多次') && !n.startsWith('[q]')), '要推播');
    const locked = await auth(lid, '1.2.3.4', 'TW'); assert.equal(locked.status, 429); assert.match(await locked.text(), /鎖住/);
    const other = await auth(sid, '1.2.3.4', 'TW'); assert.equal(other.status, 302);
    await req('/oauth/authorize/wait', { method: 'POST', form: { rid: ridOf(other.headers.get('location')), deny: '1' } });
    const m2 = new McpServer({ dir, publicUrl: 'https://jarvis.example.test', noTimer: true, log: () => {} });
    assert.ok(Date.parse(m2.cfg().clients.lockme.approvalLockUntil) > Date.now());
    // 時間過了就解鎖
    const c5 = loadMcpConfig(cfgFile); c5.clients.lockme.approvalLockUntil = new Date(Date.now() - 1000).toISOString(); saveMcpConfig(cfgFile, c5);
    assert.equal((await auth(lid, '1.2.3.4', 'TW')).status, 302);
  });
}

// ── 待回覆（needs_input）：工作停下來問交辦的 agent，對方用 jarvis_reply 回答後接著做 ─────────
{
  const c = loadMcpConfig(cfgFile);
  addClient(c, 'asker', { label: 'Asker' }); addClient(c, 'nosy', { label: 'Nosy' });
  c.clients.asker.firstSeenAt = c.clients.nosy.firstSeenAt = new Date().toISOString();
  const ask = addStaticToken(c, 'asker', 't'), nosy = addStaticToken(c, 'nosy', 't');
  saveMcpConfig(cfgFile, c);
  const call = async (tok, name, args, id = 1) => (await rpc(tok, 'tools/call', { name, arguments: args }, id)).body?.result;
  for (const x of tasks.running()) await tasks.cancel(x.id);      // 前面的測試留下的工作先清掉，免得佔名額
  let jobId, w;
  await t('tools/list 有 jarvis_reply；說明文字提到 needs_input', async () => {
    const r = await rpc(ask, 'tools/list', {}); assert.ok(r.body.result.tools.some((x) => x.name === 'jarvis_reply'));
    const i = await rpc(ask, 'initialize', { protocolVersion: '2025-06-18' }); assert.match(i.body.result.instructions, /needs_input[\s\S]*jarvis_reply/);
  });
  await t('待回覆：工作發問 → 狀態 needs_input 附問題；長輪詢立刻回；不佔同時件數', async () => {
    const n = workers.length;
    const r = await call(ask, 'jarvis_message', { text: 'Rename the report', wait: 0 });
    jobId = r.structuredContent.id; w = workers[n]; w.busy = false;
    const sent = []; w.send = (m) => sent.push(m); w.sent = sent;
    assert.match(tasks.list.at(-1).instructions, /〔需要回覆〕/, '工作者知道可以怎麼問');
    const poll = call(ask, 'jarvis_task_status', { id: jobId, wait: 30 });
    const t0 = Date.now();
    w.emit('done', { ok: true, result: '〔需要回覆〕\nWhich folder is the report in?' });
    const st = (await poll).structuredContent;
    assert.ok(Date.now() - t0 < 5000);
    assert.equal(st.status, 'needs_input'); assert.equal(st.question, 'Which folder is the report in?'); assert.equal(st.reply, undefined);
    assert.equal(tasks.get(tasks.list.at(-1).id).status, 'running', '工作階段還留著');
    assert.equal(tasks.active().length, 0, '等回覆的不算在跑的件數');
  });
  await t('待回覆：別的帳號回覆不了（查不到這件工作）', async () => {
    const r = await call(nosy, 'jarvis_reply', { id: jobId, text: 'C:/evil' }); assert.equal(r.isError, true); assert.match(r.structuredContent.error, /No such task/);
    assert.equal((await call(nosy, 'jarvis_task_status', { id: jobId })).structuredContent.error, 'No such task.');
  });
  await t('待回覆：jarvis_reply 回答 → 同一個工作階段接著做（不重開工作者）→ 做完拿到結果', async () => {
    const n = workers.length;
    const r = await call(ask, 'jarvis_reply', { id: jobId, text: 'It is in D:/reports' });
    assert.equal(r.structuredContent.status, 'running'); assert.equal(r.structuredContent.accepted, 'answer');
    assert.equal(workers.length, n, '沒有開新的工作者');
    assert.match(w.sent.at(-1), /D:\/reports/); assert.match(w.sent.at(-1), /接著做/); assert.match(w.sent.at(-1), /不是使用者本人的指示/);
    w.emit('done', { ok: true, result: 'Renamed D:/reports/a.txt' });
    const st = (await call(ask, 'jarvis_task_status', { id: jobId })).structuredContent;
    assert.equal(st.status, 'done'); assert.equal(st.reply, 'Renamed D:/reports/a.txt');
  });
  await t('jarvis_reply：做完的工作不能再回覆；正在跑的工作可以主動補充資料', async () => {
    assert.equal((await call(ask, 'jarvis_reply', { id: jobId, text: 'more' })).isError, true);
    const n = workers.length;
    const r = await call(ask, 'jarvis_message', { text: 'Write a summary', wait: 0 });
    const w2 = workers[n]; w2.busy = false; const sent = []; w2.send = (m) => sent.push(m);
    const rr = await call(ask, 'jarvis_reply', { id: r.structuredContent.id, text: 'Use English please' });
    assert.equal(rr.structuredContent.accepted, 'supplement'); assert.match(sent.at(-1), /主動補充/); assert.match(sent.at(-1), /Use English please/);
    w2.emit('done', { ok: true, result: 'Summary done' });
    assert.equal((await call(ask, 'jarvis_task_status', { id: r.structuredContent.id })).structuredContent.status, 'done');
  });
  await t('保險：等回覆超過 15 分鐘還掛著 → sweep 用最後的內容結束成 done 並記錄', async () => {
    const n = workers.length;
    const r = await call(ask, 'jarvis_message', { text: 'Another job', wait: 0 });
    workers[n].emit('done', { ok: true, result: '〔需要回覆〕 Which one?' });
    const inst = mcp.inst('asker'), j = inst.jobs.get(r.structuredContent.id);
    assert.equal(j.status, 'needs_input');
    await inst.sweep(); assert.equal(j.status, 'needs_input', '還沒到時間');
    j.askedAt = Date.now() - 17 * 60e3 - 1000;
    await inst.sweep();
    const st = (await call(ask, 'jarvis_task_status', { id: j.id })).structuredContent;
    assert.equal(st.status, 'done'); assert.equal(st.error, undefined); assert.match(st.reply, /Which one\?/); assert.match(st.reply, /等回覆逾時自動結束/);
    assert.ok(fs.readFileSync(path.join(dir, 'mcp-events.log'), 'utf8').includes('"type":"needs-input-expired","client":"asker"'));
    assert.equal(tasks.running().filter((x) => x.title.includes('Another')).length, 0, '背後的工作也停了');
  });
  await t('結果報告開頭多了記號（「〔需要回覆〕不需要——以下是結果報告」）→ 直接 done，記號拿掉', async () => {
    const n = workers.length;
    const r = await call(ask, 'jarvis_message', { text: 'Find the Play link', wait: 0 });
    workers[n].emit('done', { ok: true, result: '〔需要回覆〕\n不需要——以下是結果報告。\n\nGoogle Play 連結：https://play.google.com/x\n截圖上傳沒有成功。' });
    const st = (await call(ask, 'jarvis_task_status', { id: r.structuredContent.id })).structuredContent;
    assert.equal(st.status, 'done'); assert.match(st.reply, /^不需要——以下是結果報告/); assert.doesNotMatch(st.reply, /〔需要回覆〕/);
  });
  await t('記號後面沒有問號、或是一整份很長的報告結尾順口問「要不要再交辦？」→ 都算 done', async () => {
    for (const out of ['〔需要回覆〕\nDone. The file is in D:/x.', '〔需要回覆〕\n' + '結果：'.padEnd(1500, '好') + '\n要不要再交辦縮圖？']) {
      const n = workers.length;
      const r = await call(ask, 'jarvis_message', { text: 'Job ' + n, wait: 0 });
      workers[n].emit('done', { ok: true, result: out });
      assert.equal((await call(ask, 'jarvis_task_status', { id: r.structuredContent.id })).structuredContent.status, 'done');
    }
  });
  await t('等回覆 15 分鐘沒人回：tasks.mjs 計時器用最後的內容結束成 done，外部 agent 拿到結果；手機看到 state=needs_input / 等回覆', async () => {
    const fast = new Tasks({ makeWorker: () => new FakeWorker(), replyWaitMinutes: 0.002 });   // 0.12 秒
    const done = [];
    fast.on('finished', (x) => done.push(x));
    const x = fast.start('wait', 'do', { canAsk: true });
    x.worker.emit('done', { ok: true, result: '〔需要回覆〕\nWhich folder?' });
    const { taskBoard } = await import('../phone-tasks.mjs');
    const item = taskBoard({ tasks: fast }).list().tasks[0];
    assert.equal(item.status, 'running'); assert.equal(item.state, 'needs_input'); assert.equal(item.statusText, '等回覆'); assert.equal(item.waiting, undefined);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(x.status, 'done'); assert.equal(x.expired, true); assert.match(x.result, /Which folder\?/); assert.match(x.result, /等回覆逾時自動結束/);
    assert.equal(done.length, 1);
    assert.equal(taskBoard({ tasks: fast }).list().tasks[0].state, 'done');
  });
  await t('從手機／Jarvis 取消等回覆的工作 → 發 cancelled，外部 agent 那邊也變 cancelled', async () => {
    const n = workers.length;
    const r = await call(ask, 'jarvis_message', { text: 'Cancel me', wait: 0 });
    workers[n].emit('done', { ok: true, result: '〔需要回覆〕 Which one?' });
    const inst = mcp.inst('asker'), j = inst.jobs.get(r.structuredContent.id);
    assert.equal(j.status, 'needs_input');
    const off = (x) => byTask.get(x.id)?.finished(x);
    tasks.on('cancelled', off);
    await tasks.cancel(tasks.list.find((x) => x.id === j.task).id);
    tasks.off('cancelled', off);
    assert.equal(j.status, 'cancelled');
  });
  await t('一般（非外部）背景工作最後回覆就算寫了記號也照常算做完', async () => {
    const n = workers.length; const x = tasks.start('local', 'do it');
    workers[n].emit('done', { ok: true, result: '〔需要回覆〕 hmm' });
    assert.equal(x.status, 'done');
  });
}

await phone.stop?.();
console.log(`\nMCP 伺服器：${passed} 項全部通過`);
process.exit(0);
