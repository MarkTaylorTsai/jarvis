// 模型供應商：Jarvis 的大腦可以換成哪幾家、各家的網址、模型、金鑰放哪裡。
// 'claude' 走原本的 Claude Agent SDK（用你登入的 Claude 訂閱，行為完全沒變），是預設。
// 其他家都用「OpenAI 相容」的 /chat/completions 介面，由 api-brain.mjs 自己跑工具呼叫迴圈。
//
// 網址和模型名稱是 2026-12-05 對照各家官方文件填的；模型會一直出新的，
// 用 `npm run providers -- models <家>` 可以直接問那一家現在有哪些模型。
//
// 欄位：
//   baseURL   OpenAI 相容端點（後面接 /chat/completions）
//   models    常用模型，第一個是預設（照官方文件的名稱，大小寫要一樣）
//   keyEnv    也可以從這些環境變數拿金鑰
//   keyUrl    去哪裡拿金鑰
//   tools     支援工具呼叫（function calling）；false = 只能聊天
//   vision    能不能看圖：true / false / 正規表示式（符合的模型才能看）
//   streamTools  false = 有工具的時候不能用串流（改成一次拿完整回覆）
//   keyless   本機伺服器，不需要金鑰

import fs from 'node:fs';
import path from 'node:path';

export const PROVIDERS = {
  claude: {
    name: 'Claude（Claude 訂閱，預設）', country: '美國', kind: 'claude-sdk',
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
    keyUrl: '不用金鑰：在終端機執行 claude auth login 登入訂閱', tools: true, vision: true,
  },
  anthropic: {
    name: 'Anthropic API（用 API 金鑰計費）', country: '美國',
    baseURL: 'https://api.anthropic.com/v1',
    models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5'],
    keyEnv: ['JARVIS_ANTHROPIC_API_KEY'],   // 故意不用 ANTHROPIC_API_KEY：那個會讓 Claude Code 改成按 API 計費
    keyUrl: 'https://console.anthropic.com/settings/keys', tools: true, vision: true,
  },
  openai: {
    name: 'OpenAI（GPT）', country: '美國',
    baseURL: 'https://api.openai.com/v1',
    models: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6-luna'],
    keyEnv: ['OPENAI_API_KEY'], keyUrl: 'https://platform.openai.com/api-keys', tools: true, vision: true,
  },
  gemini: {
    name: 'Google Gemini', country: '美國',
    baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: ['gemini-4-hydrogen', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-3.1-pro-preview', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'],
    keyEnv: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], keyUrl: 'https://aistudio.google.com/apikey', tools: true, vision: true,
    schema: 'gemini',
  },
  xai: {
    name: 'xAI Grok', country: '美國',
    baseURL: 'https://api.x.ai/v1',
    models: ['grok-4.7', 'grok-4.3', 'grok-4.20-0309-non-reasoning'],
    keyEnv: ['XAI_API_KEY'], keyUrl: 'https://console.x.ai', tools: true, vision: /^grok-4\.[5-9]/,
  },
  groq: {
    name: 'Groq（Meta Llama 等開源模型，很快）', country: '美國',
    baseURL: 'https://api.groq.com/openai/v1',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-120b', 'qwen/qwen3.8-27b'],
    keyEnv: ['GROQ_API_KEY'], keyUrl: 'https://console.groq.com/keys', tools: true, vision: /qwen3\.8|muse-spark/,
  },
  together: {
    name: 'Together AI（Meta Muse／Llama 系列等開源模型）', country: '美國',
    baseURL: 'https://api.together.ai/v1',
    models: ['meta-models/Muse-Glimmer-30B', 'meta-models/Muse-Spark-Open-816B-A42B', 'Qwen/Qwen3.6-Plus', 'deepseek-ai/DeepSeek-V4-Pro-0813'],
    keyEnv: ['TOGETHER_API_KEY'], keyUrl: 'https://www.together.ai（登入後 Settings → API Keys）', tools: true, vision: /Qwen3\.5-9B|Muse/i,
  },
  mistral: {
    name: 'Mistral', country: '法國',
    baseURL: 'https://api.mistral.ai/v1',
    models: ['mistral-large-latest', 'mistral-small-latest'],
    keyEnv: ['MISTRAL_API_KEY'], keyUrl: 'https://console.mistral.ai/api-keys', tools: true, vision: true,
  },
  deepseek: {
    name: 'DeepSeek 深度求索', country: '中國大陸',
    baseURL: 'https://api.deepseek.com/v1',
    models: ['deepseek-v4-pro', 'deepseek-flash'],
    keyEnv: ['DEEPSEEK_API_KEY'], keyUrl: 'https://platform.deepseek.com/api_keys', tools: true, vision: /^deepseek-flash/,
  },
  qwen: {
    name: '阿里 通義千問 Qwen（百煉，中國大陸區）', country: '中國大陸',
    baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    models: ['qwen3.7-plus', 'qwen4-max', 'qwen3.8-flash'],
    keyEnv: ['DASHSCOPE_API_KEY'], keyUrl: 'https://bailian.console.aliyun.com/cn-beijing/settings/api-key', tools: true,
    vision: /qwen4-max|qwen3\.7-plus|omni|vl/i, streamTools: false,
  },
  'qwen-intl': {
    name: '阿里 Qwen（Model Studio 國際區，新加坡）', country: '中國大陸',
    baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    models: ['qwen3.7-plus', 'qwen4-max', 'qwen3.8-flash'],
    keyEnv: ['DASHSCOPE_INTL_API_KEY'], keyUrl: 'https://modelstudio.console.alibabacloud.com/ap-southeast-1/model/settings/api-key', tools: true,
    vision: /qwen4-max|qwen3\.7-plus|omni|vl/i, streamTools: false,
  },
  kimi: {
    name: '月之暗面 Kimi（中國大陸區）', country: '中國大陸',
    baseURL: 'https://api.moonshot.cn/v1',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'],
    keyEnv: ['MOONSHOT_API_KEY'], keyUrl: 'https://platform.kimi.com/console/api-keys', tools: true, vision: true,
  },
  'kimi-intl': {
    name: '月之暗面 Kimi（國際區）', country: '中國大陸',
    baseURL: 'https://api.moonshot.ai/v1',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'],
    keyEnv: ['MOONSHOT_INTL_API_KEY'], keyUrl: 'https://platform.kimi.ai/console/api-keys', tools: true, vision: true,
  },
  glm: {
    name: '智譜 GLM（bigmodel.cn，中國大陸）', country: '中國大陸',
    baseURL: 'https://open.bigmodel.cn/api/paas/v4',
    models: ['glm-5.4', 'glm-5.3-flash'],
    keyEnv: ['ZHIPUAI_API_KEY'], keyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys', tools: true, vision: /glm-5\.3-flash|\dv/i,
  },
  zai: {
    name: '智譜 GLM（Z.ai 國際區）', country: '中國大陸',
    baseURL: 'https://api.z.ai/api/paas/v4',
    models: ['glm-5.4', 'glm-5.3-flash'],
    keyEnv: ['ZAI_API_KEY'], keyUrl: 'https://z.ai/manage-apikey/apikey-list', tools: true, vision: /glm-5\.3-flash|\dv/i,
  },
  minimax: {
    name: 'MiniMax（中國大陸區）', country: '中國大陸',
    baseURL: 'https://api.minimax.cn/v1',
    models: ['MiniMax-M4', 'MiniMax-M3', 'MiniMax-M3.1-Flash'],
    keyEnv: ['MINIMAX_API_KEY'], keyUrl: 'https://platform.minimax.cn（帳戶管理 → API Keys）', tools: true, vision: true,
  },
  'minimax-intl': {
    name: 'MiniMax（國際區）', country: '中國大陸',
    baseURL: 'https://api.minimax.io/v1',
    models: ['MiniMax-M4', 'MiniMax-M3', 'MiniMax-M3.1-Flash'],
    keyEnv: ['MINIMAX_INTL_API_KEY'], keyUrl: 'https://platform.minimax.io（Account → API Keys）', tools: true, vision: true,
  },
  doubao: {
    name: '字節 豆包（火山方舟）', country: '中國大陸',
    baseURL: 'https://ark.cn-beijing.volces.com/api/v3',
    models: ['doubao-seed-2-1-pro-260915'],   // 也可以填自己在方舟主控台建的推理接入點 ID（ep-開頭）
    keyEnv: ['ARK_API_KEY'], keyUrl: 'https://console.volcengine.com/ark（API Key 管理）', tools: true, vision: /seed|vision/i,
  },
  qianfan: {
    name: '百度 文心 ERNIE（千帆 v2）', country: '中國大陸',
    baseURL: 'https://qianfan.baidubce.com/v2',
    models: ['ernie-5.1', 'ernie-5.5-flash-preview'],
    keyEnv: ['QIANFAN_API_KEY'], keyUrl: 'https://console.bce.baidu.com/qianfan/（API Key 管理）', tools: true, vision: false,
  },
  openrouter: {
    name: 'OpenRouter（一個金鑰接很多家）', country: '多家',
    baseURL: 'https://openrouter.ai/api/v1',
    models: ['~openai/gpt-sol-latest', '~anthropic/claude-sonnet-latest'],   // 其他模型用 npm run providers -- models openrouter 查，填進 providers.openrouter.models
    keyEnv: ['OPENROUTER_API_KEY'], keyUrl: 'https://openrouter.ai/keys', tools: true, vision: true,
    headers: { 'HTTP-Referer': 'https://github.com/MarkTaylorTsai/jarvis', 'X-OpenRouter-Title': 'Jarvis' },
  },
  ollama: {
    name: 'Ollama（這台電腦上跑的模型）', country: '本機',
    baseURL: 'http://localhost:11434/v1', models: ['qwen3-vl:8b'], keyless: true,
    keyUrl: '不用金鑰：安裝 Ollama 後 ollama pull 一個模型', tools: true, vision: /vl|vision|llava|gemma3|qwen2\.5vl/i,
  },
  lmstudio: {
    name: 'LM Studio（這台電腦上跑的模型）', country: '本機',
    baseURL: 'http://localhost:1234/v1', models: [], keyless: true,
    keyUrl: '不用金鑰：在 LM Studio 載入模型並開 Local Server', tools: true, vision: /vl|vision|llava|gemma/i,
  },
  custom: {
    name: '自訂（任何 OpenAI 相容端點）', country: '自訂',
    baseURL: '', models: [], keyEnv: ['JARVIS_CUSTOM_API_KEY'],
    keyUrl: '在 config.json 的 providers.custom.baseURL 填網址', tools: true, vision: false,
  },
};

export const KEYS_FILE = 'keys.json';

// 金鑰：依序看 keys.json（跟 config.json 同一個資料夾，不在程式資料夾裡）、config.json 的 providers.<家>.apiKey、環境變數。
export function loadKeys(dataDir) {
  try { return JSON.parse(fs.readFileSync(path.join(dataDir, KEYS_FILE), 'utf8')) || {}; } catch { return {}; }
}

// 第一次打開金鑰檔時建一個範本（每家一行空字串），使用者照著填。
export function keysTemplate(dataDir) {
  const file = path.join(dataDir, KEYS_FILE);
  if (!fs.existsSync(file)) {
    const t = {};
    for (const [id, p] of Object.entries(PROVIDERS)) if (p.kind !== 'claude-sdk' && !p.keyless) t[id] = '';
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(t, null, 2));
  }
  return file;
}

export function keyFor(id, { cfg = {}, keys = {}, env = process.env } = {}) {
  const p = PROVIDERS[id];
  if (!p) return '';
  const own = cfg.providers?.[id]?.apiKey;
  if (keys[id]) return String(keys[id]).trim();
  if (own) return String(own).trim();
  for (const k of p.keyEnv || []) if (env[k]) return String(env[k]).trim();
  return '';
}

function modelMatches(rule, model) {
  if (rule instanceof RegExp) return rule.test(model);
  return !!rule;
}

// 把設定變成一個可以直接呼叫的目標：哪一家、哪個模型、網址、金鑰、能不能用工具和看圖。
export function resolveTarget(spec, ctx = {}) {
  const cfg = ctx.cfg || {};
  const id = String(spec?.provider || 'claude');
  const base = PROVIDERS[id];
  if (!base) return { provider: id, ok: false, why: `不認識的供應商「${id}」` };
  const over = cfg.providers?.[id] || {};
  const p = { ...base, ...over, headers: { ...(base.headers || {}), ...(over.headers || {}) } };
  const models = Array.isArray(over.models) && over.models.length ? over.models : base.models;
  const model = String(spec?.model || over.model || (id === 'claude' ? cfg.model : '') || models[0] || '');
  if (base.kind === 'claude-sdk') return { provider: id, name: p.name, model: model || 'claude-opus-5-5', kind: 'claude-sdk', ok: true, tools: true, vision: true };
  const apiKey = keyFor(id, ctx);
  const baseURL = String(p.baseURL || '').trim();
  const t = {
    provider: id, name: p.name, kind: 'openai', model, baseURL, apiKey, headers: p.headers,
    tools: over.tools ?? base.tools !== false,
    vision: over.vision !== undefined ? !!over.vision : modelMatches(base.vision, model),
    streamTools: p.streamTools !== false, schema: p.schema || 'plain', ok: true,
  };
  if (!baseURL) { t.ok = false; t.why = `${p.name} 沒有設定網址（providers.${id}.baseURL）`; }
  else if (!model) { t.ok = false; t.why = `${p.name} 沒有設定模型（providerModel 或 providers.${id}.model）`; }
  else if (!apiKey && !p.keyless) { t.ok = false; t.why = `${p.name} 沒有金鑰（填在 ${KEYS_FILE} 的 "${id}"）`; }
  return t;
}

// 主要模型 + 備援模型，照順序。沒有金鑰的備援先跳過（記在 skipped 裡）；主要的沒金鑰就整個退回 Claude。
export function brainChain(cfg = {}, ctx = {}) {
  const c = { cfg, ...ctx };
  const specs = [{ provider: cfg.provider || 'claude', model: cfg.providerModel || '' }, ...(Array.isArray(cfg.fallbacks) ? cfg.fallbacks : [])];
  const chain = [], skipped = [];
  const seen = new Set();
  for (const s of specs) {
    const t = resolveTarget(typeof s === 'string' ? { provider: s } : s, c);
    const key = t.provider + '|' + t.model;
    if (seen.has(key)) continue;
    seen.add(key);
    if (t.ok) chain.push(t); else skipped.push(t);
  }
  if (!chain.length) chain.push(resolveTarget({ provider: 'claude' }, c));
  return { chain, skipped };
}

// 系統匣、HUD 用的簡短名稱。
export function targetLabel(t) {
  if (!t) return '';
  if (t.kind === 'claude-sdk') return t.model.replace(/^claude-/, '').replace('-', ' ').replace(/-/g, '.').toUpperCase();
  return String(t.model).split('/').pop().toUpperCase();
}
