// Jarvis 的遠端 MCP 伺服器：外部 AI agent（claude.ai 自訂連接器、Claude Duet、Astro…）只從這裡交辦工作給 Jarvis。
// 掛在手機 App 的本機伺服器上（127.0.0.1:28792），公開網址由 Cloudflare 通道轉進來：
//   /mcp（Streamable HTTP，JSON-RPC）、/oauth/*（授權）、/.well-known/oauth-*（探索）。
//
// 安全（規格見 docs/mcp.md）：
// - 驗證：OAuth 2.1 授權碼 + PKCE（S256）。每個 agent 一個 client（client_id + client_secret），可以單獨停用、換 secret、撤銷權杖。
//   授權一定要使用者本人同意：授權頁要輸入推到手機的一次性同意碼，或在手機上按同意；只打開網址拿不到任何東西。
// - access token 1 小時；refresh token 每用一次就換新的，舊的作廢；舊的又被拿來用（重複使用）就整條撤銷並通知。
// - 不支援 OAuth 的 agent 可以發一把長效、可撤銷、只能用在 /mcp 的固定權杖（mcpst_）。
// - 權杖、secret 都只存 SHA-256 雜湊，不存明文。
// - 預設不鎖來源 IP（雲端 agent 的位置會變），改成通知：新的 client 第一次連進來、同一個權杖出現在新的國家或網路、短時間大量失敗。
//   例外：client 設了 allowIps（例如 claude-duet 只收 Anthropic 公開的出口 IP）就只收清單裡的來源（換權杖 /oauth/token 和 /mcp；
//   授權頁是使用者自己的瀏覽器開的，不擋）。來源只認經 Cloudflare 通道進來的 CF-Connecting-IP（astro.mjs clientIp），擋下來會記錄並推播。
// - HTTP 訊息簽章（RFC 9421，Ed25519，httpsig.mjs）：client 登記了 sigKeys 就驗。帶了簽章就一定要對（錯、過期、重放都拒絕）；
//   沒帶時看 requireSignature：false（第一階段）= 放行但記錄，true（第二階段）= 一律拒絕。/mcp 和 /oauth/token 都適用。
// - 總開關：clients/mcp.json 的 enabled（scripts/mcp.mjs off）一關，所有外部 agent（MCP 和舊的 /astro）都停，還在跑的工作取消。
// - 權限：每個 client 是一個 astro.mjs 的 Astro 實例，把關（C 槽讀寫、密鑰類檔案禁止、刪除一律拒絕、其他要使用者同意）、
//   稽核紀錄、速率限制（一小時 30 件、同時 2 件）都跟 Astro 同一套，各自分開。
// 這個檔不引用 Electron，測試 test/mcptest.mjs 可以直接跑。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Astro, clientIp, ipAllowed, readBody, withFileDefaults, writeAstroConfig } from './astro.mjs';
import { verifyRequest, NonceStore } from './httpsig.mjs';

export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const ACCESS_TTL = 3600e3;
const REFRESH_TTL = 30 * 24 * 3600e3;
const CODE_TTL = 5 * 60e3;
const REQUEST_TTL = 10 * 60e3;
const FAIL_WINDOW = 10 * 60e3;
const FAIL_NOTIFY = 10;               // 10 分鐘內失敗幾次就通知（不擋）
const MAX_PENDING = 1;                // 同一個 client 同時只能有一個等同意的授權請求
const CODE_TRIES = 5;                 // 同一個請求的同意碼最多輸錯幾次
const CODE_FAIL_MAX = 10;             // 同一個 client 一小時內累計輸錯幾次就鎖
const CODE_FAIL_WINDOW = 3600e3;
const CODE_LOCK = 3600e3;             // 鎖多久（存在 mcp.json 的 approvalLockUntil，重開也記得）
// Anthropic 官方公開的出口 IP（https://platform.claude.com/docs/en/api/ip-addresses「Outbound IP addresses」，2026-12-12 查；沒有 IPv6 出口）。
// claude.ai 的連接器（Claude Duet）換權杖、呼叫 /mcp 都從這裡出來。清單本身存在各 client 的 allowIps，這裡只用來在同意通知上標示。
export const ANTHROPIC_EGRESS = ['160.79.104.0/21', '153.61.208.0/20'];
const MAX_BODY = 256e3;
export const CLAUDE_CALLBACKS = ['https://claude.ai/api/mcp/auth_callback', 'https://claude.com/api/mcp/auth_callback'];

export const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (prefix, n = 32) => prefix + '_' + crypto.randomBytes(n).toString('base64url');
const eqHash = (a, b) => { try { return a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b)); } catch { return false; } };
const b64sha = (s) => crypto.createHash('sha256').update(String(s)).digest('base64url');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const netOf = (ip) => { const v = String(ip || ''); if (v.includes(':')) return v.split(':').slice(0, 2).join(':') + '::/32'; const p = v.split('.'); return p.length === 4 ? `${p[0]}.${p[1]}.0.0/16` : v; };
// 檔案版本：修改時間 + 大小（同一毫秒內被寫兩次時只看時間會讀到舊的）
const stamp = (f) => { try { const st = fs.statSync(f); return st.mtimeMs + ':' + st.size; } catch { return '0'; } };
const CLIENT_ID_RE = /^[a-z0-9][a-z0-9-]{1,40}$/;

// ── 設定檔：clients/mcp.json（總開關 + client 清單，只有雜湊）──────────────────
export function loadMcpConfig(file) {
  let c = null;
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  if (!c || typeof c !== 'object') {
    c = { enabled: true, note: '外部 AI agent 連 Jarvis 的 MCP 設定。enabled = 總開關（false = 所有外部 agent 都停）。secret、權杖只存雜湊。用 scripts/mcp.mjs 管理。', clients: {} };
    writeAstroConfig(file, c);
  }
  c.clients ||= {};
  return c;
}
export const saveMcpConfig = (file, c) => { c.changedAt = new Date().toISOString(); writeAstroConfig(file, c); };

// 新增一個 client，回傳明文 secret（只有這一次拿得到，呼叫的人自己寫進連線資料檔）。
export function addClient(c, id, { label, redirectUris = CLAUDE_CALLBACKS, anyHttpsRedirect = false } = {}) {
  if (!CLIENT_ID_RE.test(id)) throw new Error('client 名稱只能用小寫英數和 -');
  if (c.clients[id]) throw new Error('已經有 ' + id);
  const secret = rand('mcpcs');
  c.clients[id] = { label: label || id, enabled: true, clientId: id + '-' + crypto.randomBytes(6).toString('hex'), secretHash: sha(secret), secretSetAt: new Date().toISOString(),
    redirectUris: [...redirectUris], anyHttpsRedirect: !!anyHttpsRedirect, staticTokens: [], createdAt: new Date().toISOString(), ...withFileDefaults({}) };
  return secret;
}
export function rotateSecret(c, id) {
  const e = c.clients[id]; if (!e) throw new Error('沒有 ' + id);
  const secret = rand('mcpcs'); e.secretHash = sha(secret); e.secretSetAt = new Date().toISOString();
  return secret;
}
export function addStaticToken(c, id, note = '', { days = 0 } = {}) {
  const e = c.clients[id]; if (!e) throw new Error('沒有 ' + id);
  const token = rand('mcpst');
  e.staticTokens = [...(e.staticTokens || []), { id: crypto.randomBytes(4).toString('hex'), hash: sha(token), createdAt: new Date().toISOString(), note,
    ...(days > 0 ? { expiresAt: new Date(Date.now() + days * 86400e3).toISOString() } : {}) }];
  return token;
}

// 登記簽章公鑰（Ed25519，SPKI PEM）。同一個 keyid 不能重複。
export function addSigKey(c, id, keyid, pem) {
  const e = c.clients[id]; if (!e) throw new Error('沒有 ' + id);
  if (!/^[A-Za-z0-9._:-]{1,64}$/.test(keyid)) throw new Error('keyid 只能用英數和 . _ : -');
  const k = crypto.createPublicKey(String(pem));
  if (k.asymmetricKeyType !== 'ed25519') throw new Error('只收 Ed25519 公鑰');
  if ((e.sigKeys || []).some((x) => x.keyid === keyid)) throw new Error('已經有 ' + keyid);
  const publicKey = k.export({ type: 'spki', format: 'pem' }).toString().trim();
  e.sigKeys = [...(e.sigKeys || []), { keyid, alg: 'ed25519', publicKey, addedAt: new Date().toISOString() }];
  return e.sigKeys.at(-1);
}

// ── 權杖：clients/mcp-tokens.json（只有雜湊）──────────────────────────
export class TokenStore {
  constructor(file, now = Date.now) { this.file = file; this.now = now; this.d = { families: {} }; this.at = -1; this.fresh(); }
  // 檔案被別人（scripts/mcp.mjs revoke）改過就重新讀，免得舊的記憶體內容把撤銷蓋回去
  fresh() {
    const m = stamp(this.file);
    if (m === this.at) return;
    try { this.d = JSON.parse(fs.readFileSync(this.file, 'utf8')); this.d.families ||= {}; } catch { this.d = { families: {} }; }
    this.at = m;
  }
  save() { try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); fs.writeFileSync(this.file, JSON.stringify(this.d), { mode: 0o600 }); this.at = stamp(this.file); } catch {} }
  prune() {
    const now = this.now();
    for (const [k, f] of Object.entries(this.d.families)) {
      f.access = (f.access || []).filter((a) => a.exp > now);
      if ((f.revoked && now - Date.parse(f.revokedAt || 0) > 30 * 86400e3) || (!f.revoked && f.refresh && f.refresh.exp < now && !f.access.length)) delete this.d.families[k];
    }
  }
  issue(client, famId = null) {
    this.fresh();
    const now = this.now();
    const access = rand('mcpat'), refresh = rand('mcprt');
    let f = famId && this.d.families[famId];
    if (!f) { famId = crypto.randomBytes(8).toString('hex'); f = this.d.families[famId] = { client, createdAt: new Date(now).toISOString(), access: [], oldRefresh: [], countries: [], nets: [] }; }
    if (f.refresh) f.oldRefresh = [...(f.oldRefresh || []), f.refresh.hash].slice(-200);
    f.refresh = { hash: sha(refresh), exp: now + REFRESH_TTL };
    f.access = [...(f.access || []).filter((a) => a.exp > now), { hash: sha(access), exp: now + ACCESS_TTL }];
    f.lastIssuedAt = new Date(now).toISOString();
    this.prune(); this.save();
    return { famId, access, refresh, expiresIn: ACCESS_TTL / 1000 };
  }
  // 用 refresh token 換新的：回傳 { ok, famId } / { reuse: famId } / { bad: true }
  useRefresh(token, client) {
    this.fresh();
    const h = sha(token), now = this.now();
    for (const [k, f] of Object.entries(this.d.families)) {
      if (f.refresh && eqHash(f.refresh.hash, h)) {
        if (f.revoked || f.client !== client || f.refresh.exp < now) return { bad: true, famId: k };
        return { ok: true, famId: k };
      }
      if ((f.oldRefresh || []).some((x) => eqHash(x, h))) return { reuse: k, client: f.client };
    }
    return { bad: true };
  }
  findAccess(token) {
    this.fresh();
    const h = sha(token), now = this.now();
    for (const [k, f] of Object.entries(this.d.families)) if (!f.revoked && (f.access || []).some((a) => a.exp > now && eqHash(a.hash, h))) return { famId: k, client: f.client, fam: f };
    return null;
  }
  revoke(famId, why) { this.fresh(); const f = this.d.families[famId]; if (!f) return false; f.revoked = true; f.revokedAt = new Date(this.now()).toISOString(); f.revokedWhy = why; f.access = []; this.save(); return true; }
  revokeClient(client, why) { this.fresh(); let n = 0; for (const [k, f] of Object.entries(this.d.families)) if (f.client === client && !f.revoked) { this.revoke(k, why); n++; } return n; }
  list(client) { this.fresh(); return Object.entries(this.d.families).filter(([, f]) => !client || f.client === client).map(([k, f]) => ({ id: k, client: f.client, createdAt: f.createdAt, lastIssuedAt: f.lastIssuedAt, lastSeenAt: f.lastSeenAt, revoked: !!f.revoked, revokedWhy: f.revokedWhy, countries: f.countries, nets: f.nets })); }
}

// ── MCP 伺服器 ───────────────────────────────────────────────────────
// o：{ dir（clients 資料夾）, workRoot, publicUrl, log, now, notify(title, body)（電腦通知 + 手機推播）,
//      approve({ client, label, redirectHost, code }) → Promise<boolean>（推到手機請使用者按同意；沒有手機就回 false 不影響輸入同意碼）,
//      start(inst, title, instructions) → { id }, cancel(id), home, protect, secrets() }
export class McpServer {
  constructor(o) {
    this.o = o;
    this.log = o.log || (() => {});
    this.now = o.now || Date.now;
    this.file = path.join(o.dir, 'mcp.json');
    this.events = path.join(o.dir, 'mcp-events.log');
    this.tokens = new TokenStore(path.join(o.dir, 'mcp-tokens.json'), this.now);
    this.nonces = new NonceStore(path.join(o.dir, 'mcp-nonces.json'), this.now);
    this.base = String(o.publicUrl || 'https://jarvis.marktsai.uk').replace(/\/+$/, '');
    this.resource = this.base + '/mcp';
    this.cfgAt = -1; this.cfgCache = null;
    this.insts = new Map();       // client 名稱 → Astro 實例
    this.pending = new Map();     // 授權請求 rid → { … }
    this.codes = new Map();       // 授權碼雜湊 → { … }
    this.usedCodes = new Map();   // 用過的授權碼雜湊 → famId（被重複使用就撤銷）
    this.fails = [];              // { at, client, ip }
    this.notified = new Map();
    this.codeFails = new Map();   // client → [輸錯同意碼的時間]
    this.cfg();
    if (!o.noTimer) { this.timer = setInterval(() => this.tick(), 15000); this.timer.unref?.(); }
  }
  cfg() {
    const m = stamp(this.file);
    if (!this.cfgCache || m !== this.cfgAt) { this.cfgCache = loadMcpConfig(this.file); this.cfgAt = stamp(this.file); }
    return this.cfgCache;
  }
  saveCfg(c) { saveMcpConfig(this.file, c); this.cfgCache = null; }
  masterOff() { return this.cfg().enabled === false ? '總開關關閉' : ''; }
  auto() { try { return this.o.autoApprove?.() === true; } catch { return false; } }
  runLimit() { const n = Number(this.o.runLimit?.()); return n >= 1 ? n : 2; }
  rulesText() {
    return 'Deleting files or data is always refused; key/secret files and payments are off limits; '
      + (this.auto() ? 'other actions (pushing, publishing, sending) run without waiting for the owner.' : 'pushing, publishing or sending anything outside needs the owner\'s approval on their phone, so some tasks wait or come back refused.');
  }
  // 總開關一關：取消所有外部 agent 還在跑的工作（舊的 /astro 由主程式另外接）
  tick() {
    if (this.masterOff()) for (const i of this.insts.values()) if (i.running().length) i.cancelAll('總開關');
    for (const i of this.insts.values()) i.sweep().catch(() => {});      // 保險：等回覆逾時還掛著的工作，用最後的內容結束
    this.o.onTick?.(this.masterOff());
  }

  inst(name) {
    const e = this.cfg().clients[name];
    if (!e) return null;
    let i = this.insts.get(name);
    if (!i) {
      i = new Astro({ name: 'mcp-' + name, label: e.label || name, configFile: this.file, dataFile: path.join(this.o.dir, `mcp-${name}-tasks.json`),
        workDir: path.join(this.o.workRoot || path.join(this.o.dir, '..', 'agent-work'), name), auditFile: path.join(this.o.dir, `mcp-${name}-files.log`),
        log: this.log, now: this.now, home: this.o.home, protect: this.o.protect, secrets: this.o.secrets,
        runLimit: () => this.o.runLimit?.(), autoApprove: () => this.auto(),
        load: () => { const c = this.cfg(), x = c.clients[name] || {}; return { ...x, enabled: c.enabled !== false && x.enabled !== false }; },
        start: (title, ins, opts) => this.o.start(i, title, ins, opts), cancel: (id) => this.o.cancel(id), reply: (id, msg) => this.o.reply?.(id, msg), event: (e) => this.event(e), notify: (t, b) => this.o.notify?.(t, b, { quiet: true }) });
      i.client = name;
      this.insts.set(name, i);
    }
    return i;
  }
  instances() { return Object.keys(this.cfg().clients).map((n) => this.inst(n)).filter(Boolean); }

  event(e) {
    try {
      if (fs.existsSync(this.events) && fs.statSync(this.events).size > 5e6) fs.renameSync(this.events, this.events + '.1');
      fs.appendFileSync(this.events, JSON.stringify({ at: new Date(this.now()).toISOString(), ...e }) + '\n');
    } catch {}
  }
  alert(key, title, body, every = 3600e3) {
    const now = this.now();
    if (now - (this.notified.get(key) || 0) < every) return;
    this.notified.set(key, now);
    if (this.notified.size > 1000) this.notified.delete(this.notified.keys().next().value);
    this.log('MCP：' + title + '：' + body);
    this.o.notify?.(title, body);
  }
  fail(client, ip, why, extra = {}) {
    const now = this.now();
    this.fails = this.fails.filter((f) => now - f.at < FAIL_WINDOW);
    this.fails.push({ at: now, client, ip });
    this.event({ type: 'fail', client: client || '?', ip, why, ...extra });
    const n = this.fails.filter((f) => f.client === client).length;
    if (n >= FAIL_NOTIFY) this.alert('fail:' + (client || '?'), 'Jarvis 外部連線失敗很多次', `${client ? '「' + this.label(client) + '」' : '不明的用戶端'} 10 分鐘內驗證失敗 ${n} 次（最近一次來自 ${ip}，${why}）。沒有擋，只是通知你；不是你在設定的話，用 scripts/mcp.mjs 撤銷或換 secret。`);
  }
  label(client) { return this.cfg().clients[client]?.label || client; }
  // 來源限制：client 有 allowIps 就只收清單裡、而且確實經 Cloudflare 通道進來的來源。擋下來記錄 + 推播（同一個來源一小時一次）。
  ipOk(client, req, where) {
    const e = this.cfg().clients[client];
    const list = Array.isArray(e?.allowIps) ? e.allowIps : [];
    if (!list.length) return true;
    const src = clientIp(req);
    if (src.via === 'cloudflare' && ipAllowed(src.ip, list)) return true;
    this.fail(client, src.ip, where + ': source not allowed', { via: src.via, country: String(req.headers['cf-ipcountry'] || '').slice(0, 4) });
    this.event({ type: 'ip-blocked', client, ip: src.ip, via: src.via, where });
    this.alert(`ipblock:${client}:${src.ip}`, 'Jarvis 擋下不明來源', `有人拿「${this.label(client)}」的身分從 ${src.ip}（${src.via === 'cloudflare' ? String(req.headers['cf-ipcountry'] || '??') : '沒經過 Cloudflare'}）連 ${where}，不在允許的來源清單裡，已經擋下。不是你在測試的話，權杖或 secret 可能外流了，可以用 scripts/mcp.mjs revoke ${client} 撤銷。`);
    return false;
  }
  // 簽章：回傳 null = 放行，否則是拒絕的原因
  sigCheck(client, req, body, where) {
    const e = this.cfg().clients[client] || {};
    const keys = (Array.isArray(e.sigKeys) ? e.sigKeys : []).filter((k) => !k.revoked);
    const v = verifyRequest(req, body, { keys, base: this.base, nonces: this.nonces, now: this.now });
    if (v.ok) return null;
    if (v.absent) {
      if (e.requireSignature === true) { this.fail(client, clientIp(req).ip, where + ': signature required'); return '這個帳號一定要帶 HTTP 訊息簽章（RFC 9421）'; }
      if (keys.length) {
        const now = this.now(), k = 'unsigned:' + client;
        if (now - (this.notified.get(k) || 0) > 60e3) { this.notified.set(k, now); this.event({ type: 'unsigned', client, ip: clientIp(req).ip, where }); }
      }
      return null;
    }
    this.fail(client, clientIp(req).ip, where + ': bad signature', { detail: v.why });
    return v.why;
  }
  // 驗過權杖之後：第一次連進來、新國家、新網路 → 通知（不擋）
  seen(client, holder, req, ip) {
    const now = new Date(this.now()).toISOString();
    const country = String(req.headers['cf-ipcountry'] || '').toUpperCase().slice(0, 4) || '??';
    const net = netOf(ip);
    const c = this.cfg(), e = c.clients[client];
    if (e && !e.firstSeenAt) {
      e.firstSeenAt = now; this.saveCfg(c);
      this.alert('first:' + client, '外部 agent 第一次連進 Jarvis', `「${e.label}」第一次用 MCP 連進來（${country}，${ip}）。不是你設定的話，用 scripts/mcp.mjs disable ${client} 停掉。`, 0);
      this.event({ type: 'first-seen', client, ip, country });
    }
    if (!holder) return;
    const isNew = (list, v) => !list.includes(v);
    const known = holder.countries.length > 0;
    const newC = isNew(holder.countries, country), newN = isNew(holder.nets, net);
    if (newC) holder.countries = [...holder.countries, country].slice(-20);
    if (newN) holder.nets = [...holder.nets, net].slice(-20);
    const stale = !holder.lastSeenAt || this.now() - Date.parse(holder.lastSeenAt) > 600e3;
    holder.lastSeenAt = now;
    if (known && newC) { this.alert(`cc:${holder.key}:${country}`, 'Jarvis 權杖出現在新的國家', `「${this.label(client)}」的權杖從新的國家 ${country}（${ip}）連進來，之前只在 ${holder.countries.slice(0, -1).join('、')}。沒有擋；不對勁就用 scripts/mcp.mjs revoke ${client} 撤銷。`, 0); this.event({ type: 'new-country', client, ip, country }); }
    else if (known && newN) { this.alert(`net:${holder.key}:${net}`, 'Jarvis 權杖出現在新的網路', `「${this.label(client)}」的權杖從新的網路 ${net}（${country}）連進來。雲端 agent 換位置很常見，沒有擋，只是讓你知道。`, 0); this.event({ type: 'new-network', client, ip, country, net }); }
    if (newC || newN || stale) holder.save();
  }

  match(p) { return p === '/mcp' || p.startsWith('/mcp/') || p.startsWith('/oauth/') || p.startsWith('/.well-known/oauth-') || p === '/.well-known/openid-configuration'; }

  async handle(req, res) {
    const [p, q = ''] = String(req.url || '/').split('?');
    const query = new URLSearchParams(q);
    try {
      if (req.method === 'OPTIONS') return this.send(res, 204, null, { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id' });
      if (p.startsWith('/.well-known/oauth-protected-resource')) return this.send(res, 200, this.prMeta(), { 'access-control-allow-origin': '*' });
      if (p.startsWith('/.well-known/oauth-authorization-server') || p === '/.well-known/openid-configuration') return this.send(res, 200, this.asMeta(), { 'access-control-allow-origin': '*' });
      if (p === '/oauth/authorize' && req.method === 'GET') return this.authorize(req, res, query);
      if (p === '/oauth/authorize/wait') return this.waitPage(req, res, query);
      if (p === '/oauth/token' && req.method === 'POST') return await this.token(req, res);
      if (p === '/mcp' || p === '/mcp/') return await this.mcp(req, res);
      return this.send(res, 404, { error: 'not_found' });
    } catch (e) {
      this.log('MCP：處理請求出錯：' + e.message);
      return this.send(res, 500, { error: 'server_error' });
    }
  }
  send(res, code, body, headers = {}) {
    if (res.headersSent) return;
    if (body === null) { res.writeHead(code, { 'cache-control': 'no-store', ...headers }); return res.end(); }
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
  }
  html(res, code, title, inner, headers = {}) {
    if (res.headersSent) return;
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'", ...headers });
    res.end(`<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font-family:system-ui,"Microsoft JhengHei",sans-serif;max-width:30rem;margin:2rem auto;padding:0 1rem;line-height:1.6;color:#111;background:#fafafa}
h1{font-size:1.3rem}input{font-size:1.4rem;letter-spacing:.2em;width:10em;padding:.3em}button{font-size:1rem;padding:.5em 1.2em;margin:.3em .3em 0 0;border:2px solid #111;background:#fff}
button.ok{background:#111;color:#fff}.box{border:2px solid #111;padding:1rem;background:#fff}.muted{color:#555;font-size:.9rem}</style></head><body>${inner}</body></html>`);
  }

  prMeta() { return { resource: this.resource, authorization_servers: [this.base], bearer_methods_supported: ['header'], scopes_supported: ['jarvis'], resource_name: 'Jarvis' }; }
  asMeta() {
    return { issuer: this.base, authorization_endpoint: this.base + '/oauth/authorize', token_endpoint: this.base + '/oauth/token',
      response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'], scopes_supported: ['jarvis'], service_documentation: this.base + '/mcp' };
  }
  clientById(clientId) {
    const c = this.cfg();
    for (const [name, e] of Object.entries(c.clients)) if (e.clientId && eqHash(sha(e.clientId), sha(String(clientId || '')))) return { name, e };
    return null;
  }
  redirectOk(e, uri) {
    let u; try { u = new URL(String(uri)); } catch { return false; }
    if (u.hash) return false;
    if ((e.redirectUris || []).includes(String(uri))) return true;
    if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return (e.redirectUris || []).includes('loopback');
    return !!e.anyHttpsRedirect && u.protocol === 'https:';
  }

  // ── 授權：一定要使用者本人同意 ────────────────────────────────────────
  authorize(req, res, q) {
    const off = this.masterOff();
    const found = this.clientById(q.get('client_id'));
    const ip = clientIp(req).ip;
    if (off) return this.html(res, 503, '暫停中', '<h1>Jarvis 的外部連線目前關閉</h1>');
    if (!found || found.e.enabled === false) { this.fail(found?.name, ip, 'authorize: unknown client', { clientId: String(q.get('client_id') ?? '(none)').replace(/[^\w.:-]/g, '?').slice(0, 64) }); return this.html(res, 400, '無法授權', '<h1>無法授權</h1><p>不認得這個 client_id，或它已經停用。</p>'); }
    const lockUntil = Date.parse(found.e.approvalLockUntil || 0) || 0;
    if (lockUntil > this.now()) { this.fail(found.name, ip, 'authorize: locked'); return this.html(res, 429, '暫時鎖住', `<h1>這個用戶端的授權暫時鎖住</h1><p>同意碼輸錯太多次，${esc(new Date(lockUntil).toLocaleTimeString('zh-TW', { hour12: false }))} 之後才能再試。</p>`); }
    const redirect = q.get('redirect_uri') || '';
    if (!this.redirectOk(found.e, redirect)) { this.fail(found.name, ip, 'authorize: bad redirect_uri'); return this.html(res, 400, '無法授權', '<h1>無法授權</h1><p>redirect_uri 不在這個 client 允許的清單裡。</p>'); }
    const back = (err, desc) => { const u = new URL(redirect); u.searchParams.set('error', err); if (desc) u.searchParams.set('error_description', desc); if (q.get('state')) u.searchParams.set('state', q.get('state')); u.searchParams.set('iss', this.base); res.writeHead(302, { location: u.toString(), 'cache-control': 'no-store' }); res.end(); };
    if (q.get('response_type') !== 'code') return back('unsupported_response_type');
    const challenge = q.get('code_challenge') || '';
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(challenge) || (q.get('code_challenge_method') || '') !== 'S256') return back('invalid_request', 'PKCE S256 is required');
    const resource = q.get('resource');
    if (resource && resource.replace(/\/+$/, '') !== this.resource) return back('invalid_target', 'unknown resource');
    const now = this.now();
    for (const [k, r] of this.pending) if (now - r.at > REQUEST_TTL) { this.pending.delete(k); try { r.close?.('授權請求過期了'); } catch {} }
    if ([...this.pending.values()].filter((r) => r.client === found.name && r.approved == null).length >= MAX_PENDING) return this.html(res, 429, '請稍後', '<h1>等待同意的授權請求太多</h1><p>請先處理手機上的請求，或等十分鐘再試。</p>');
    const rid = crypto.randomBytes(24).toString('base64url');
    const code = String(crypto.randomInt(0, 1e8)).padStart(8, '0');
    let host = ''; try { host = new URL(redirect).host; } catch {}
    const src = clientIp(req);
    const country = src.via === 'cloudflare' ? String(req.headers['cf-ipcountry'] || '').toUpperCase().slice(0, 4) || '??' : '（沒經過 Cloudflare）';
    const anthropic = src.via === 'cloudflare' && ipAllowed(src.ip, ANTHROPIC_EGRESS);
    const r = { rid, client: found.name, label: found.e.label, redirect, state: q.get('state') || '', challenge, resource: resource || this.resource, scope: q.get('scope') || 'jarvis',
      codeHash: sha(code), tries: 0, approved: null, at: now, ip, host, country, anthropic };
    this.pending.set(rid, r);
    this.event({ type: 'authorize-request', client: found.name, ip, host, country, anthropic });
    this.log(`MCP：「${found.e.label}」要求授權（跳回 ${host}），等使用者同意`);
    const ap = this.o.approve?.({ client: found.name, label: found.e.label, redirectHost: host, code, ip, country, anthropic });
    r.close = typeof ap?.close === 'function' ? ap.close : null;
    Promise.resolve(ap?.promise ?? ap)
      .then((yes) => { if (r.approved == null && yes === true) { r.approved = true; r.by = 'phone'; this.event({ type: 'authorize-approved', client: r.client, by: 'phone' }); } })
      .catch(() => {});
    res.writeHead(302, { location: '/oauth/authorize/wait?rid=' + rid, 'cache-control': 'no-store' }); res.end();
  }
  async waitPage(req, res, q) {
    let rid = q.get('rid') || '', form = null;
    if (req.method === 'POST') {
      try { form = new URLSearchParams((await readBody(req, 4096)).toString('utf8')); } catch { form = new URLSearchParams(); }
      rid = form.get('rid') || rid;
    }
    const r = this.pending.get(rid);
    if (!r || this.now() - r.at > REQUEST_TTL) return this.html(res, 400, '請求過期', '<h1>這個授權請求已經過期或不存在</h1><p>請回到原本的 App 重新按「連接」。</p>');
    if (form && r.approved == null) {
      if (form.get('deny')) { r.approved = false; r.by = 'page'; }
      else if (form.get('code')) {
        const typed = String(form.get('code')).replace(/\D/g, '');
        if (eqHash(sha(typed), r.codeHash)) { r.approved = true; r.by = 'code'; this.event({ type: 'authorize-approved', client: r.client, by: 'code' }); }
        else { r.tries++; this.fail(r.client, clientIp(req).ip, 'wrong approval code'); if (r.tries >= CODE_TRIES) { r.approved = false; r.by = 'too-many-tries'; } this.codeFail(r.client, clientIp(req).ip); }
      }
    }
    if (r.approved != null) { try { r.close?.(r.approved ? '已經同意了' : '已經拒絕了'); } catch {} r.close = null; }
    if (r.approved === true) return this.finishAuthorize(res, r);
    if (r.approved === false) {
      this.pending.delete(rid);
      this.event({ type: 'authorize-denied', client: r.client, by: r.by });
      const u = new URL(r.redirect); u.searchParams.set('error', 'access_denied'); if (r.state) u.searchParams.set('state', r.state); u.searchParams.set('iss', this.base);
      res.writeHead(302, { location: u.toString(), 'cache-control': 'no-store' }); return res.end();
    }
    const wrong = form?.get('code') ? `<p><b>同意碼不對</b>（還可以試 ${CODE_TRIES - r.tries} 次）。</p>` : '';
    return this.html(res, 200, '授權 Jarvis', `<h1>「${esc(r.label)}」要連到你的 Jarvis</h1>
<div class="box"><p>授權後它可以交辦工作給 Jarvis、查結果、取消工作。規則：刪除一律拒絕，金鑰類檔案不給碰，付款下單不做；${this.auto() ? '推送和對外發送目前設定為自動放行（config.json 的 agentAutoApprove）' : '推送和對外發送要你在手機上同意'}。</p>
<p class="muted">授權完會回到：${esc(r.host)}</p></div>
<p>已經把<b>一次性同意碼</b>推到你的手機 Jarvis App。在手機上按「可以」，或把同意碼輸入下面：</p>${wrong}
<form method="post" action="/oauth/authorize/wait"><input type="hidden" name="rid" value="${esc(rid)}">
<input name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="8" placeholder="8 位數同意碼"><br>
<button class="ok" type="submit">同意</button><button type="submit" name="deny" value="1">拒絕</button></form>
<form method="get" action="/oauth/authorize/wait"><input type="hidden" name="rid" value="${esc(rid)}"><button type="submit">我已在手機按了同意，繼續</button></form>
<p class="muted">這個頁面 10 分鐘內有效。不是你本人要連的話，按拒絕。</p>`);
  }
  // 同意碼輸錯的總量限制：同一個 client 一小時內累計 CODE_FAIL_MAX 次 → 鎖一小時（存檔），等待中的請求全部作廢，推播通知
  codeFail(client, ip) {
    const now = this.now();
    const list = (this.codeFails.get(client) || []).filter((t) => now - t < CODE_FAIL_WINDOW);
    list.push(now); this.codeFails.set(client, list);
    if (list.length < CODE_FAIL_MAX) return;
    const c = this.cfg(), e = c.clients[client];
    if (!e) return;
    const until = new Date(now + CODE_LOCK).toISOString();
    e.approvalLockUntil = until; this.saveCfg(c);
    this.codeFails.set(client, []);
    for (const [k, r] of this.pending) if (r.client === client) { if (r.approved == null) { r.approved = false; r.by = 'locked'; } try { r.close?.('同意碼輸錯太多次，已鎖住'); } catch {} r.close = null; if (k) this.pending.delete(k); }
    this.event({ type: 'approval-locked', client, ip, until });
    this.alert('codelock:' + client + ':' + until, 'Jarvis 授權同意碼被猜太多次', `「${this.label(client)}」的授權頁一小時內同意碼輸錯 ${CODE_FAIL_MAX} 次（最近一次來自 ${ip}），已經把它的授權鎖一小時（到 ${new Date(now + CODE_LOCK).toLocaleTimeString('zh-TW', { hour12: false })}）。不是你本人在輸入的話，可能有人在猜同意碼。`, 0);
  }
  finishAuthorize(res, r) {
    this.pending.delete(r.rid);
    const code = rand('mcpac', 24);
    this.codes.set(sha(code), { client: r.client, redirect: r.redirect, challenge: r.challenge, resource: r.resource, exp: this.now() + CODE_TTL });
    this.log(`MCP：使用者同意了「${r.label}」的授權（${r.by === 'phone' ? '手機' : '同意碼'}）`);
    const u = new URL(r.redirect); u.searchParams.set('code', code); if (r.state) u.searchParams.set('state', r.state); u.searchParams.set('iss', this.base);
    res.writeHead(302, { location: u.toString(), 'cache-control': 'no-store' }); res.end();
  }

  // ── 換權杖 ───────────────────────────────────────────────────────
  async token(req, res) {
    const ip = clientIp(req).ip;
    const bad = (code, error, desc, client) => { this.fail(client, ip, 'token: ' + error); return this.send(res, code, { error, ...(desc ? { error_description: desc } : {}) }, code === 401 ? { 'www-authenticate': 'Basic realm="jarvis"' } : {}); };
    if (this.masterOff()) return this.send(res, 503, { error: 'temporarily_unavailable' });
    let raw, rawBuf; try { rawBuf = await readBody(req, 16e3); raw = rawBuf.toString('utf8'); } catch { return this.send(res, 400, { error: 'invalid_request' }); }
    let f;
    if (/json/i.test(String(req.headers['content-type'] || ''))) { try { f = new URLSearchParams(Object.entries(JSON.parse(raw || '{}')).map(([k, v]) => [k, String(v)])); } catch { return this.send(res, 400, { error: 'invalid_request' }); } }
    else f = new URLSearchParams(raw);
    let id = f.get('client_id') || '', secret = f.get('client_secret') || '';
    const basic = /^Basic\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
    if (basic) { const d = Buffer.from(basic[1], 'base64').toString('utf8'); const i = d.indexOf(':'); if (i > 0) { id = decodeURIComponent(d.slice(0, i)); secret = decodeURIComponent(d.slice(i + 1)); } }
    const found = this.clientById(id);
    if (found && !this.ipOk(found.name, req, '/oauth/token')) return this.send(res, 403, { error: 'access_denied', error_description: 'source address not allowed' });
    if (!found || found.e.enabled === false || !secret || !eqHash(sha(secret), found.e.secretHash || '')) return bad(401, 'invalid_client', undefined, found?.name);
    const client = found.name, grant = f.get('grant_type');
    const sigBad = this.sigCheck(client, req, rawBuf, '/oauth/token');
    if (sigBad) return this.send(res, 401, { error: 'invalid_client', error_description: 'signature: ' + sigBad });
    if (grant === 'authorization_code') {
      const ch = sha(f.get('code') || '');
      const reused = this.usedCodes.get(ch);
      if (reused) { this.tokens.revoke(reused, '授權碼被重複使用'); this.alert('codereuse:' + reused, 'Jarvis 授權碼被重複使用', `「${found.e.label}」的授權碼被用了第二次，已撤銷那次發出的權杖。`, 0); return bad(400, 'invalid_grant', 'code already used', client); }
      const c = this.codes.get(ch);
      this.codes.delete(ch);
      if (!c || c.exp < this.now() || c.client !== client) return bad(400, 'invalid_grant', 'bad or expired code', client);
      if ((f.get('redirect_uri') || c.redirect) !== c.redirect) return bad(400, 'invalid_grant', 'redirect_uri mismatch', client);
      if (b64sha(f.get('code_verifier') || '') !== c.challenge) return bad(400, 'invalid_grant', 'PKCE verification failed', client);
      const r = f.get('resource'); if (r && r.replace(/\/+$/, '') !== this.resource) return bad(400, 'invalid_target', 'unknown resource', client);
      const t = this.tokens.issue(client);
      this.usedCodes.set(ch, t.famId); if (this.usedCodes.size > 500) this.usedCodes.delete(this.usedCodes.keys().next().value);
      this.event({ type: 'token-issued', client, ip, fam: t.famId });
      this.alert('auth:' + t.famId, 'Jarvis 授權給外部 agent', `「${found.e.label}」拿到新的權杖（你剛才同意的那次授權）。`, 0);
      return this.send(res, 200, { access_token: t.access, token_type: 'Bearer', expires_in: t.expiresIn, refresh_token: t.refresh, scope: 'jarvis' }, { pragma: 'no-cache' });
    }
    if (grant === 'refresh_token') {
      const u = this.tokens.useRefresh(f.get('refresh_token') || '', client);
      if (u.reuse) {
        this.tokens.revoke(u.reuse, 'refresh token 被重複使用');
        this.event({ type: 'refresh-reuse', client, ip, fam: u.reuse });
        this.alert('reuse:' + u.reuse, 'Jarvis 偵測到權杖被重複使用', `「${found.e.label}」一把已經換過的 refresh token 又被拿來用（${ip}），可能外流了。已經把那一整條權杖撤銷，對方要重新授權（要你本人同意）。`, 0);
        return bad(400, 'invalid_grant', 'refresh token reuse detected; grant revoked', client);
      }
      if (!u.ok) return bad(400, 'invalid_grant', 'invalid refresh token', client);
      const t = this.tokens.issue(client, u.famId);
      this.event({ type: 'token-refreshed', client, ip, fam: u.famId });
      return this.send(res, 200, { access_token: t.access, token_type: 'Bearer', expires_in: t.expiresIn, refresh_token: t.refresh, scope: 'jarvis' }, { pragma: 'no-cache' });
    }
    return bad(400, 'unsupported_grant_type', undefined, client);
  }

  // 權杖 → { client, holder }。holder 用來記國家、網路（OAuth 那條、或固定權杖那一把）。
  who(token) {
    if (!token) return null;
    if (token.startsWith('mcpst_')) {
      const h = sha(token), c = this.cfg();
      for (const [name, e] of Object.entries(c.clients)) {
        const st = (e.staticTokens || []).find((s) => !s.revoked && (!s.expiresAt || Date.parse(s.expiresAt) > this.now()) && eqHash(s.hash, h));
        if (st) {
          st.countries ||= []; st.nets ||= [];
          return { client: name, kind: 'static', holder: { key: 'st:' + st.id, get countries() { return st.countries; }, set countries(v) { st.countries = v; }, get nets() { return st.nets; }, set nets(v) { st.nets = v; }, get lastSeenAt() { return st.lastSeenAt; }, set lastSeenAt(v) { st.lastSeenAt = v; }, save: () => this.saveCfg(c) } };
        }
      }
      return null;
    }
    const a = this.tokens.findAccess(token);
    if (!a) return null;
    const f = a.fam; f.countries ||= []; f.nets ||= [];
    return { client: a.client, kind: 'oauth', holder: { key: 'fam:' + a.famId, get countries() { return f.countries; }, set countries(v) { f.countries = v; }, get nets() { return f.nets; }, set nets(v) { f.nets = v; }, get lastSeenAt() { return f.lastSeenAt; }, set lastSeenAt(v) { f.lastSeenAt = v; }, save: () => this.tokens.save() } };
  }

  // 權杖被拒時，說明是哪一種（只記種類、client、權杖編號，不記權杖本身）：
  // 舊的已撤銷固定權杖、過期固定權杖、認不得的固定權杖、已撤銷 OAuth、過期或認不得的 OAuth、格式不對。
  whyBad(token) {
    try {
      if (!token) return { tokenKind: 'none' };
      const h = sha(token);
      if (token.startsWith('mcpst_')) {
        for (const [name, e] of Object.entries(this.cfg().clients)) {
          const st = (e.staticTokens || []).find((s) => eqHash(s.hash, h));
          if (st) return { tokenKind: st.revoked ? 'static-revoked' : 'static-expired', tokenClient: name, tokenId: st.id, ...(st.revokedAt ? { revokedAt: st.revokedAt } : {}) };
        }
        return { tokenKind: 'static-unknown' };
      }
      if (token.startsWith('mcpat_')) {
        this.tokens.fresh();
        for (const [k, f] of Object.entries(this.tokens.d.families)) {
          if ((f.access || []).some((x) => eqHash(x.hash, h))) return { tokenKind: f.revoked ? 'oauth-revoked' : 'oauth-expired', tokenClient: f.client, fam: k };
        }
        return { tokenKind: 'oauth-expired-or-unknown' };
      }
      if (token.startsWith('mcprt_')) return { tokenKind: 'refresh-token-used-as-access' };
      return { tokenKind: 'unknown-format', tokenLen: token.length };
    } catch { return { tokenKind: '?' }; }
  }

  // ── /mcp：Streamable HTTP（只用 POST + JSON 回應，不開 SSE、不用 session）──────────
  async mcp(req, res) {
    const ip = clientIp(req).ip;
    const challenge = (err) => ({ 'www-authenticate': `Bearer resource_metadata="${this.base}/.well-known/oauth-protected-resource/mcp"${err ? `, error="${err}"` : ''}` });
    if (this.masterOff()) return this.send(res, 503, { error: 'All outside agents are switched off.' });
    const m = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || '').trim());
    const w = m ? this.who(m[1]) : null;
    const e = w && this.cfg().clients[w.client];
    if (!w || !e || e.enabled === false) {
      if (m) { const d = w ? { tokenKind: 'client-disabled' } : this.whyBad(m[1]); this.fail(w?.client || d.tokenClient, ip, 'mcp: invalid token', d); }
      return this.send(res, 401, { error: m ? 'invalid_token' : 'unauthorized' }, challenge(m ? 'invalid_token' : ''));
    }
    if (!this.ipOk(w.client, req, '/mcp')) return this.send(res, 403, { error: 'forbidden', error_description: 'source address not allowed' });
    if (req.method !== 'POST') return this.send(res, 405, { error: 'Use POST (this server does not open SSE streams).' }, { allow: 'POST' });
    let raw;
    try { raw = await readBody(req, MAX_BODY); }
    catch (er) { return this.send(res, er.code === 413 ? 413 : 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    const sigBad = this.sigCheck(w.client, req, raw, '/mcp');
    if (sigBad) return this.send(res, 401, { error: 'invalid_signature', error_description: sigBad }, challenge('invalid_token'));
    this.seen(w.client, w.holder, req, ip);
    let msg;
    try { msg = JSON.parse(raw.toString('utf8')); }
    catch { return this.send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
    const inst = this.inst(w.client);
    const list = Array.isArray(msg) ? msg : [msg];
    const out = [];
    for (const x of list) { const r = await this.rpc(x, inst, w); if (r) out.push(r); }
    if (!out.length) return this.send(res, 202, null);
    return this.send(res, 200, Array.isArray(msg) ? out : out[0]);
  }
  async rpc(x, inst, w) {
    if (!x || x.jsonrpc !== '2.0' || typeof x.method !== 'string') return { jsonrpc: '2.0', id: x?.id ?? null, error: { code: -32600, message: 'Invalid Request' } };
    const isNote = x.id === undefined || x.id === null;
    const ok = (result) => (isNote ? null : { jsonrpc: '2.0', id: x.id, result });
    const err = (code, message) => (isNote ? null : { jsonrpc: '2.0', id: x.id, error: { code, message } });
    const P = x.params || {};
    switch (x.method) {
      case 'initialize': {
        const v = PROTOCOL_VERSIONS.includes(P.protocolVersion) ? P.protocolVersion : PROTOCOL_VERSIONS[0];
        this.event({ type: 'initialize', client: w.client, version: P.protocolVersion, agent: String(P.clientInfo?.name || '').slice(0, 60) });
        return ok({ protocolVersion: v, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'jarvis', title: 'Jarvis', version: '1.0.0' },
          instructions: 'Jarvis is a personal assistant on the owner\'s Windows PC. Hand it work with jarvis_message (plain language), then poll jarvis_task_status with the returned id until status is done/failed/cancelled. If status is needs_input, Jarvis is asking you something: read "question" and answer with jarvis_reply (same id); the task then continues from where it stopped. You can also use jarvis_reply to add information to a task that is still running. A task left in needs_input for 15 minutes without a reply is finished as done, with the last message from Jarvis as the result. When the work is complete Jarvis returns done directly, with any follow-up suggestions inside the result. ' + this.rulesText() + ` Limits: 30 new tasks per hour, ${this.runLimit()} running at once.` });
      }
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: TOOLS });
      case 'tools/call': return ok(await this.call(inst, P.name, P.arguments || {}));
      case 'resources/list': return ok({ resources: [] });
      case 'prompts/list': return ok({ prompts: [] });
      default:
        if (x.method.startsWith('notifications/')) return null;
        return err(-32601, 'Method not found');
    }
  }
  async call(inst, name, a) {
    const res = (r) => ({ content: [{ type: 'text', text: JSON.stringify(r.body, null, 1) }], structuredContent: r.body, isError: r.code >= 400 });
    const wait = (v, d) => Math.max(0, Math.min(50, v === undefined ? d : Number(v) || 0));
    switch (name) {
      case 'jarvis_message': return res(await inst.submit({ text: a.text, title: a.title, topic: a.topic, wait: wait(a.wait, 20) }, 20));
      case 'jarvis_task_status': return res(await inst.status(a.id, wait(a.wait, 0)));
      case 'jarvis_cancel_task': return res(await inst.cancelJob(a.id));
      case 'jarvis_reply': return res(await inst.reply(a.id, a.text));
      case 'jarvis_health': return res({ code: 200, body: { ok: true, service: 'Jarvis', client: inst.label, running: inst.running().length, limits: { perHour: 30, concurrent: inst.runLimit(), maxTextChars: 8000 }, autoApprove: this.auto() } });
      default: return { content: [{ type: 'text', text: 'Unknown tool: ' + name }], isError: true };
    }
  }
}

export const TOOLS = [
  { name: 'jarvis_message', title: 'Hand work to Jarvis',
    description: 'Give Jarvis a task or question in plain language (any language). Jarvis starts a background job on the owner\'s PC. Waits up to `wait` seconds (default 20, max 50): if the job finishes in time the reply is returned (status "done"); otherwise status is "running" — keep the `id` and poll jarvis_task_status. Deleting files is always refused; key/secret files and payments are off limits. Whether pushing or sending outside waits for the owner is shown by jarvis_health (autoApprove).',
    inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'What Jarvis should do (max 8000 characters).' }, title: { type: 'string', description: 'Optional short title (shown to the owner).' }, topic: { type: 'string', description: 'Optional project or topic name this work belongs to. Finished work with results is filed under this topic in the owner\'s review list; leave it out if unsure.' }, wait: { type: 'integer', minimum: 0, maximum: 50, description: 'Seconds to wait for the result (default 20).' } }, required: ['text'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
  { name: 'jarvis_task_status', title: 'Check a Jarvis task',
    description: 'Get the status and result of a task started with jarvis_message. status: running | needs_input | done | failed | cancelled | lost (Jarvis restarted before it finished). needs_input means Jarvis paused to ask you something: the question is in "question" — answer it with jarvis_reply and the task continues from where it stopped (no reply within 15 minutes finishes it as done, with the last message as the result). Optional `wait` (0-50 s) long-polls until it finishes or asks a question.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Task id from jarvis_message.' }, wait: { type: 'integer', minimum: 0, maximum: 50 } }, required: ['id'] },
    annotations: { readOnlyHint: true, openWorldHint: false } },
  { name: 'jarvis_reply', title: 'Answer or add to a Jarvis task',
    description: 'Send text to one of your own tasks. If the task is needs_input, this answers its question and the task continues from where it paused (status goes back to running). If the task is still running, the text is added as extra information and the task carries on with it. Only works on tasks you created; finished tasks cannot take replies. Then keep polling jarvis_task_status.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Task id from jarvis_message.' }, text: { type: 'string', description: 'Your answer or the extra information (max 8000 characters).' } }, required: ['id', 'text'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
  { name: 'jarvis_cancel_task', title: 'Cancel a Jarvis task', description: 'Cancel a running task you started.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  { name: 'jarvis_health', title: 'Jarvis health check', description: 'Check that Jarvis is reachable and your connection works. Shows your limits and how many of your tasks are running.',
    inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, openWorldHint: false } },
];
