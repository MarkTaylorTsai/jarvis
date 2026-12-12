// HTTP 訊息簽章（RFC 9421）+ Content-Digest（RFC 9530）驗證，只支援 Ed25519。給外部 agent（目前是 Astro）用，規格見 docs/mcp-signature.md。
//
// 規則（跟給對方的規格說明一致）：
// - Signature-Input 只能有一個簽章（標籤自訂，建議 sig1），Signature 要有同一個標籤。
// - 一定要簽的元件：@method；@target-uri（或 @authority + @path，有查詢字串時再加 @query）；
//   有內容的請求（POST/PUT/PATCH）要簽 content-digest；請求有 Authorization 標頭就要簽 authorization。
// - 只准簽下面 ALLOWED 這幾個元件。Cloudflare 會加、會改的標頭（cf-*、x-forwarded-*、cdn-loop、accept-encoding、
//   content-length、connection、host、user-agent…）一律不收，簽了也算錯。
// - 參數：created（整數秒）、keyid、alg="ed25519"、nonce 都要有；expires 可有可無（有的話不能已過）。
// - 時間窗：created 跟伺服器時間差不能超過 ±300 秒。
// - 防重放：同一把鑰匙的 nonce 在時間窗內只能用一次（存檔，重開後也記得）。只有驗過簽章的 nonce 才記，外人沒辦法先佔用。
// - @target-uri / @authority 用伺服器自己的公開網址（https://jarvis.marktsai.uk），不看進來的 Host 標頭。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const WINDOW_S = 300;
export const ALLOWED = ['@method', '@target-uri', '@authority', '@scheme', '@path', '@query', 'content-digest', 'authorization', 'content-type', 'mcp-protocol-version'];
const NONCE_RE = /^[A-Za-z0-9._~+/=-]{16,128}$/;
const KEYID_RE = /^[A-Za-z0-9._:-]{1,64}$/;

// ── RFC 8941 結構化欄位（只做這裡用得到的部分）────────────────────────────
// 字典：在最外層的逗號切開（引號、括號、冒號包起來的不切），回傳 [{ key, raw }]，raw = 等號後面原封不動的字串。
export function splitDict(s) {
  const out = []; let cur = '', q = false, depth = 0, colon = false;
  const push = () => { const t = cur.trim(); cur = ''; if (!t) return; const i = t.indexOf('='); if (i <= 0) out.push({ key: t, raw: '' }); else out.push({ key: t.slice(0, i).trim(), raw: t.slice(i + 1).trim() }); };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { cur += ch; if (ch === '\\') { cur += s[++i] ?? ''; } else if (ch === '"') q = false; continue; }
    if (ch === '"') q = true; else if (ch === '(') depth++; else if (ch === ')') depth--; else if (ch === ':' && depth === 0) colon = !colon;
    if (ch === ',' && depth === 0 && !colon) { push(); continue; }
    cur += ch;
  }
  push();
  return out;
}
function readString(s, i) {             // s[i] === '"'
  let v = ''; i++;
  for (; i < s.length; i++) { const ch = s[i]; if (ch === '\\') { v += s[++i]; continue; } if (ch === '"') return [v, i + 1]; v += ch; }
  throw new Error('字串沒有結尾');
}
function readParams(s, i) {
  const p = {};
  while (s[i] === ';') {
    i++; while (s[i] === ' ') i++;
    const m = /^[a-z*][a-z0-9_.*-]*/.exec(s.slice(i)); if (!m) throw new Error('參數名稱不對');
    const k = m[0]; i += k.length;
    if (s[i] !== '=') { p[k] = true; continue; }
    i++;
    if (s[i] === '"') { const [v, j] = readString(s, i); p[k] = v; i = j; }
    else { const n = /^-?\d{1,15}(\.\d+)?|^[A-Za-z*][A-Za-z0-9:/!#$%&'*+.^_`|~-]*|^\?[01]/.exec(s.slice(i)); if (!n) throw new Error('參數值不對'); i += n[0].length; p[k] = /^-?\d/.test(n[0]) ? Number(n[0]) : n[0] === '?1' ? true : n[0] === '?0' ? false : n[0]; }
    if (Object.keys(p).length > 20) throw new Error('參數太多');
  }
  return [p, i];
}
// inner list + 參數：("@method" "@target-uri");created=1;keyid="x" → { items: ['@method', …], params: {…} }
export function parseInnerList(raw) {
  const s = String(raw).trim(); let i = 0;
  if (s[i] !== '(') throw new Error('Signature-Input 要用括號列出簽了哪些元件');
  i++; const items = [];
  for (;;) {
    while (s[i] === ' ') i++;
    if (s[i] === ')') { i++; break; }
    if (s[i] !== '"') throw new Error('元件名稱要用雙引號');
    const [v, j] = readString(s, i); i = j;
    if (s[i] === ';') throw new Error('元件不支援參數（;sf、;key、;bs、;req 都不收）');
    items.push(v);
    if (items.length > 20) throw new Error('元件太多');
    if (s[i] !== ' ' && s[i] !== ')') throw new Error('元件之間用一個空白隔開');
  }
  const [params, k] = readParams(s, i);
  if (k !== s.length) throw new Error('Signature-Input 結尾有多的東西');
  return { items, params };
}
const byteSeq = (raw) => { const m = /^:([A-Za-z0-9+/]*={0,2}):$/.exec(String(raw).trim()); return m ? Buffer.from(m[1], 'base64') : null; };

// ── Content-Digest（RFC 9530）─────────────────────────────────────────
export const contentDigest = (body) => 'sha-256=:' + crypto.createHash('sha256').update(body || Buffer.alloc(0)).digest('base64') + ':';
export function digestOk(header, body) {
  const m = splitDict(String(header || '')).find((x) => x.key.toLowerCase() === 'sha-256');
  const got = m && byteSeq(m.raw);
  if (!got || got.length !== 32) return false;
  return crypto.timingSafeEqual(got, crypto.createHash('sha256').update(body || Buffer.alloc(0)).digest());
}

// ── 簽章字串（RFC 9421 §2.5）──────────────────────────────────────────
// req：{ method, url（路徑 + 查詢字串）, headers（名稱小寫）}；base：伺服器公開網址 https://host
export function componentValue(name, req, base) {
  const u = new URL(String(req.url || '/'), base);
  const b = new URL(base);
  switch (name) {
    case '@method': return String(req.method || 'GET').toUpperCase();
    case '@target-uri': return b.protocol + '//' + b.host + u.pathname + u.search;
    case '@authority': return b.host.toLowerCase();
    case '@scheme': return b.protocol.replace(':', '');
    case '@path': return u.pathname;
    case '@query': return u.search || '?';
    default: {
      const v = req.headers?.[name];
      if (v === undefined) return undefined;
      return (Array.isArray(v) ? v.join(', ') : String(v)).trim();
    }
  }
}
export function signatureBase(items, paramsRaw, req, base) {
  const lines = [];
  for (const it of items) {
    const v = componentValue(it, req, base);
    if (v === undefined) throw new Error(`簽了 ${it}，可是請求裡沒有這個標頭`);
    if (/[\r\n]/.test(v)) throw new Error('標頭內容不能有換行');
    lines.push(`"${it}": ${v}`);
  }
  lines.push(`"@signature-params": ${paramsRaw}`);
  return lines.join('\n');
}

// ── nonce 紀錄（防重放）──────────────────────────────────────────────
export class NonceStore {
  constructor(file, now = Date.now) { this.file = file; this.now = now; this.m = new Map(); this.load(); }
  load() { try { const d = JSON.parse(fs.readFileSync(this.file, 'utf8')); for (const [k, v] of Object.entries(d || {})) if (v > this.now()) this.m.set(k, v); } catch {} }
  save() {
    if (!this.file) return;
    try { fs.mkdirSync(path.dirname(this.file), { recursive: true }); const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.m)), { mode: 0o600 }); fs.renameSync(tmp, this.file); } catch {}
  }
  prune() { const now = this.now(); for (const [k, v] of this.m) if (v <= now) this.m.delete(k); }
  // 用掉一個 nonce：沒用過回 true 並記下來（保留到 created + 時間窗之後），用過回 false
  use(keyid, nonce, createdS) {
    this.prune();
    const k = crypto.createHash('sha256').update(keyid + '\n' + nonce).digest('base64url');
    if (this.m.has(k)) return false;
    if (this.m.size > 50000) return false;      // 異常大量：寧可拒絕
    this.m.set(k, Math.max(createdS * 1000, this.now()) + (WINDOW_S + 60) * 1000);
    this.save();
    return true;
  }
}

// ── 驗證 ─────────────────────────────────────────────────────────────
// keys：[{ keyid, publicKey（PEM）}]；回傳 { absent: true } / { ok: true, keyid, label, created } / { ok: false, why }
export function verifyRequest(req, body, { keys = [], base, nonces, now = Date.now } = {}) {
  const h = req.headers || {};
  const si = h['signature-input'], sg = h['signature'];
  if (si === undefined && sg === undefined) return { absent: true };
  const no = (why) => ({ ok: false, why });
  try {
    if (!si || !sg) return no('Signature 和 Signature-Input 要一起帶');
    const ins = splitDict(String(si)), sigs = splitDict(String(sg));
    if (ins.length !== 1) return no('Signature-Input 只能有一個簽章');
    const { key: label, raw } = ins[0];
    if (!/^[a-z*][a-z0-9_.*-]{0,31}$/.test(label)) return no('簽章標籤不對');
    const sm = sigs.find((x) => x.key === label);
    const sig = sm && byteSeq(sm.raw);
    if (!sig) return no('Signature 裡找不到標籤 ' + label);
    if (sig.length !== 64) return no('Ed25519 簽章應該是 64 位元組');
    const { items, params } = parseInnerList(raw);
    // 參數
    if (params.alg !== 'ed25519') return no('alg 要是 "ed25519"');
    if (typeof params.keyid !== 'string' || !KEYID_RE.test(params.keyid)) return no('缺少 keyid');
    if (typeof params.nonce !== 'string' || !NONCE_RE.test(params.nonce)) return no('nonce 要是 16 到 128 字元的字串');
    if (!Number.isInteger(params.created)) return no('缺少 created');
    const nowS = Math.floor(now() / 1000);
    if (Math.abs(nowS - params.created) > WINDOW_S) return no(`簽章時間超出 ±${WINDOW_S} 秒（created ${params.created}，伺服器 ${nowS}）`);
    if (params.expires !== undefined && (!Number.isInteger(params.expires) || params.expires < nowS)) return no('簽章已過期（expires）');
    // 元件
    if (new Set(items).size !== items.length) return no('元件重複');
    const bad = items.find((x) => !ALLOWED.includes(x));
    if (bad) return no(`不接受簽 ${bad}（只接受 ${ALLOWED.join(' ')}）`);
    if (!items.includes('@method')) return no('要簽 @method');
    const hasQuery = String(req.url || '').includes('?');
    if (!items.includes('@target-uri') && !(items.includes('@authority') && items.includes('@path') && (!hasQuery || items.includes('@query')))) return no('要簽 @target-uri（或 @authority + @path，有查詢字串時加 @query）');
    const hasBody = /^(POST|PUT|PATCH)$/i.test(String(req.method || ''));
    if (hasBody && !items.includes('content-digest')) return no('有內容的請求要簽 content-digest');
    if (h.authorization !== undefined && !items.includes('authorization')) return no('有 Authorization 標頭就要簽 authorization');
    if (items.includes('content-digest') && !digestOk(h['content-digest'], body)) return no('Content-Digest 跟內容對不起來（要用 sha-256）');
    // 鑰匙
    const k = keys.find((x) => x.keyid === params.keyid && !x.revoked);
    if (!k) return no('不認得這把鑰匙：' + params.keyid);
    const pub = crypto.createPublicKey(k.publicKey);
    if (pub.asymmetricKeyType !== 'ed25519') return no('登記的鑰匙不是 Ed25519');
    const sb = signatureBase(items, raw, req, base);
    if (!crypto.verify(null, Buffer.from(sb, 'utf8'), pub, sig)) return no('簽章驗不過');
    if (nonces && !nonces.use(params.keyid, params.nonce, params.created)) return no('nonce 用過了（重放）');
    return { ok: true, keyid: params.keyid, label, created: params.created };
  } catch (e) { return no(String(e.message || e).slice(0, 200)); }
}

// 簽一個請求（測試和本機工具用；對方的參考實作見 docs/mcp-signature.md）
export function signRequest({ method, url, headers = {}, body }, { privateKey, keyid, base, created = Math.floor(Date.now() / 1000), nonce = crypto.randomBytes(18).toString('base64url'), label = 'sig1', components } = {}) {
  const h = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const hasBody = /^(POST|PUT|PATCH)$/i.test(method);
  if (hasBody) h['content-digest'] = contentDigest(body);
  const items = components || ['@method', '@target-uri', ...(hasBody ? ['content-digest'] : []), ...(h.authorization ? ['authorization'] : [])];
  const paramsRaw = `(${items.map((x) => `"${x}"`).join(' ')});created=${created};keyid="${keyid}";alg="ed25519";nonce="${nonce}"`;
  const sb = signatureBase(items, paramsRaw, { method, url, headers: h }, base);
  const sig = crypto.sign(null, Buffer.from(sb, 'utf8'), privateKey).toString('base64');
  return { ...h, 'signature-input': `${label}=${paramsRaw}`, signature: `${label}=:${sig}:` };
}
