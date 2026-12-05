// 通用的 OpenAI 相容客戶端：送 /chat/completions，串流或一次拿完，把文字、思考內容、工具呼叫整理好回傳。
// 不用任何套件（Node 內建 fetch），各家差異（Gemini 的 schema 限制、思考內容要原樣送回去）都在這裡處理。
import { z } from 'zod';

export class ApiError extends Error {
  constructor(status, body, provider = '') {
    let msg = String(body || '').slice(0, 600);
    try { const j = JSON.parse(body); msg = j.error?.message || j.message || j.msg || (Array.isArray(j) && j[0]?.error?.message) || msg; } catch {}
    super(`${provider ? provider + ' ' : ''}HTTP ${status}：${String(msg).slice(0, 300)}`);
    this.status = status;
    this.body = String(body || '');
  }
  get retryable() { return this.status === 408 || this.status === 409 || this.status === 429 || this.status >= 500; }
  get auth() { return this.status === 401 || this.status === 403; }
  // 400 的原因：哪一個功能這個模型不支援（之後降級重試用）
  get unsupported() {
    if (this.status !== 400 && this.status !== 404 && this.status !== 422) return '';
    const b = this.body.toLowerCase();
    if (/image|vision|multimodal|image_url|content.*type/.test(b)) return 'vision';
    if (/tool|function/.test(b)) return 'tools';
    if (/reasoning_content|reasoning/.test(b)) return 'reasoning';
    if (/stream/.test(b)) return 'stream';
    return '';
  }
}

export const joinUrl = (base, p) => String(base).replace(/\/+$/, '') + '/' + p.replace(/^\/+/, '');

// zod 的參數形狀 → JSON Schema（OpenAI 的 function parameters）。
// flavor 'gemini'：Gemini 的 OpenAI 相容端點只吃 OpenAPI 子集，拿掉它不認得的欄位。
export function toJsonSchema(shape, flavor = 'plain') {
  let s;
  try { s = z.toJSONSchema(z.object(shape || {}), { io: 'input', unrepresentable: 'any' }); }
  catch { s = { type: 'object', properties: {} }; }
  return clean(s, flavor);
}

const DROP_ALWAYS = new Set(['$schema', '$id', '$defs', 'definitions']);
const DROP_GEMINI = new Set(['additionalProperties', 'exclusiveMinimum', 'exclusiveMaximum', 'const', 'default', 'examples', 'pattern', 'format', 'title', 'propertyNames']);

function clean(node, flavor) {
  if (Array.isArray(node)) return node.map((n) => clean(n, flavor));
  if (!node || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (DROP_ALWAYS.has(k)) continue;
    if (flavor === 'gemini' && DROP_GEMINI.has(k)) continue;
    if (k === 'properties') { out.properties = Object.fromEntries(Object.entries(v || {}).map(([pk, pv]) => [pk, clean(pv, flavor)])); continue; }
    out[k] = clean(v, flavor);
  }
  if (out.type === 'object' && !out.properties) out.properties = {};
  if (Array.isArray(out.required) && !out.required.length) delete out.required;
  // 整數範圍：Gemini 不認 exclusiveMinimum，但認 minimum／maximum，保留即可。
  return out;
}

// 一次呼叫。回傳 { content, reasoning, toolCalls, usage, finish }。
// onText(delta)：串流時每來一段文字就叫一次。
export async function chatCompletion({ target, messages, tools, stream = true, signal, onText, fetchImpl = fetch, extra = {} }) {
  const body = { model: target.model, messages, ...extra };
  if (tools?.length) body.tools = tools;
  if (stream) body.stream = true;
  const headers = { 'Content-Type': 'application/json', ...(target.headers || {}) };
  if (target.apiKey) headers.Authorization = 'Bearer ' + target.apiKey;
  const res = await fetchImpl(joinUrl(target.baseURL, 'chat/completions'), { method: 'POST', headers, body: JSON.stringify(body), signal });
  if (!res.ok) throw new ApiError(res.status, await res.text().catch(() => ''), target.provider);
  const type = res.headers.get('content-type') || '';
  if (!stream || !/event-stream/.test(type)) {
    const j = await res.json();
    if (j.error) throw new ApiError(400, JSON.stringify(j), target.provider);
    const m = j.choices?.[0]?.message || {};
    const content = textOf(m.content);
    if (content && onText) onText(content);
    return { content, reasoning: m.reasoning_content || '', toolCalls: (m.tool_calls || []).map(normCall), usage: j.usage, finish: j.choices?.[0]?.finish_reason };
  }
  return readStream(res, onText, target.provider);
}

function textOf(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
  return '';
}

function normCall(c, i) {
  const out = { ...c, id: c.id || `call_${Date.now()}_${i}`, type: 'function', function: { name: c.function?.name || '', arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments || {}) } };
  delete out.index;
  return out;
}

// 讀 SSE 串流：data: {...} 一行一個，最後 data: [DONE]。工具呼叫的參數會分好幾段送來，用 index 拼回去。
export async function readStream(res, onText, provider = '') {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', content = '', reasoning = '', usage = null, finish = null;
  const calls = [];
  const take = (line) => {
    line = line.trim();
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let j;
    try { j = JSON.parse(data); } catch { return; }
    if (j.error) throw new ApiError(j.error.code && Number(j.error.code) >= 400 ? Number(j.error.code) : 400, JSON.stringify(j), provider);
    if (j.usage) usage = j.usage;
    const ch = j.choices?.[0];
    if (!ch) return;
    if (ch.finish_reason) finish = ch.finish_reason;
    const d = ch.delta || ch.message || {};
    const t = textOf(d.content);
    if (t) { content += t; onText?.(t); }
    if (d.reasoning_content) reasoning += d.reasoning_content;
    for (const tc of d.tool_calls || []) {
      let slot = Number.isInteger(tc.index) ? calls[tc.index] : (tc.id ? calls.find((c) => c.id === tc.id) : calls[calls.length - 1]);
      if (!slot || (tc.id && slot.id && tc.id !== slot.id && !Number.isInteger(tc.index))) {
        slot = { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (Number.isInteger(tc.index)) calls[tc.index] = slot; else calls.push(slot);
      }
      if (tc.id) slot.id = tc.id;
      if (tc.function?.name) slot.function.name += tc.function.name;
      if (tc.function?.arguments !== undefined) slot.function.arguments += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
      // Gemini 的 thought_signature 之類的額外欄位：原樣留著，下一輪送回去
      for (const [k, v] of Object.entries(tc)) if (!['index', 'id', 'type', 'function'].includes(k)) slot[k] = v;
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  if (buf) take(buf);
  return { content, reasoning, toolCalls: calls.filter(Boolean).map(normCall), usage, finish };
}

// 解析模型給的工具參數（有些模型會包在 ```json 裡，或給空字串）。
export function parseArgs(s) {
  if (s && typeof s === 'object') return s;
  const t = String(s || '').trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  if (!t) return {};
  try { const v = JSON.parse(t); return v && typeof v === 'object' ? v : {}; } catch { return null; }
}
