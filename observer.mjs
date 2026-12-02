// 觀察：定時醒來看一眼螢幕，記下你在做什麼（只記一句話，截圖不留），慢慢整理出你的工作習慣；
// 看到好時機時想一個小驚喜，交給 Jarvis 決定要不要開口。預設關閉，在設定檔打開（"observe": true）。
import fs from 'node:fs';
import { isLoginError } from './login.mjs';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';

const LOOK = `你是語音助理 Jarvis 的「觀察員」。下面是使用者電腦螢幕的截圖。用一句話記下使用者現在在做什麼，讓 Jarvis 慢慢了解他的工作習慣；如果看到一個好時機，再想一個 Jarvis 可以給他的小驚喜。

規則：
- 你是使用者的私人助理，工作和私人生活都要了解：私人聊天、購物、理財、健康、家人朋友的事都照實記，這些正是讓你更懂他、給他貼心驚喜的線索。
- 記「在做什麼、跟誰、關於什麼」就好（例如「在 VS Code 改 Jarvis 的插話功能」「在 LINE 跟媽媽約週末回家吃飯」「在比較兩台筆電的價格」），一兩句話，不要整段抄訊息或文件。
- 唯一不記的：密碼、驗證碼、完整的卡號和帳號這類一被看到就能被盜用的東西。
- surprise：只有真的想到一個貼心、有創意、跟他現在在做的事有關、而且 Jarvis 做得到的小驚喜才寫（例如：他一直在查某個錯誤 → 主動幫他查到可能的解法；他在規劃旅行 → 分享當地一個冷門好玩的點；他已經連續工作很久 → 提醒休息並講個笑話；他在寫報告 → 幫他想個好標題；他在跟家人約吃飯 → 幫他找附近評價好的餐廳）。不能是花錢、對外發送、改動他檔案的事。想不到就留空，不要硬想。
- okToSpeak：他看起來正在開會、視訊、講電話、看影片、或打字很專心時填 false；其他時候 true。

只回覆一行 JSON，不要寫其他字：
{"app": "程式名稱", "activity": "一句話", "category": "寫程式|文件|溝通|開會|瀏覽|娛樂|設計|其他", "surprise": "", "okToSpeak": true}`;

const REFLECT = `你是語音助理 Jarvis，使用者的私人助理。下面是你這幾天定時看使用者螢幕時記下的觀察（時間：在做什麼）。
請整理出使用者的工作習慣，讓你之後更懂他、給他他會喜歡的驚喜。只根據觀察寫，不要猜測沒看到的事。

只回覆一個 JSON，不要寫任何其他字（不要寫你的思考過程），內容全部用繁體中文：
{"summary": "一句話的總結，會放進你的記憶目錄，要寫到光看這句就知道重點", "habits": ["最多八條，每條一個具體的習慣或傾向：常用的程式、主要在忙的專案、一天裡什麼時段做什麼、休息的節奏、感興趣的主題、可能會喜歡的驚喜方向"]}
工作和生活的習慣都可以寫；不要寫密碼、驗證碼、完整卡號帳號。`;

export function parseReflect(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    const summary = String(o.summary || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!summary) return null;
    const habits = (Array.isArray(o.habits) ? o.habits : []).map((h) => String(h).replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 8);
    return { summary, habits };
  } catch { return null; }
}

const pad = (n) => String(n).padStart(2, '0');
const day = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (t) => { const d = new Date(t); return `${day(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };

// 一次性的問答：送一則訊息（可以帶圖），拿回文字。
async function oneShot({ model, env, cwd, content }) {
  async function* input() { yield { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null }; }
  let text = '';
  const q = query({
    prompt: input(),
    options: { model, env, cwd, tools: [], settingSources: [], persistSession: false, thinking: { type: 'disabled' },
      canUseTool: async () => ({ behavior: 'deny', message: '不能用工具' }) },
  });
  for await (const msg of q) {
    if (msg.type === 'assistant' && isLoginError(msg.error)) { try { q.close?.(); } catch {} throw Object.assign(new Error('Claude 登入過期了'), { login: true }); }
    if (msg.type === 'assistant') for (const b of msg.message.content || []) if (b.type === 'text') text += b.text;
    if (msg.type === 'result') break;
  }
  try { q.close?.(); } catch {}
  return text.trim();
}

export function parseLook(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
    const activity = clip(o.activity, 120);
    if (!activity) return null;
    return { app: clip(o.app, 40), activity, category: clip(o.category, 10), surprise: clip(o.surprise, 200), okToSpeak: o.okToSpeak !== false };
  } catch { return null; }
}

export class Observer {
  // host = { capture, isFree, userActive, onSurprise(obs), onLearned(summary) }
  constructor({ cfg, env, dir, memory, host, log = () => {}, ask = oneShot }) {
    this.cfg = cfg;
    this.env = env;
    this.dir = dir;
    this.memory = memory;
    this.host = host;
    this.log = log;
    this.ask = ask;
    this.timer = null;
    this.busy = false;
    this.next = Date.now() + 3 * 60000;          // 開機後先等三分鐘
    this.lastSurprise = Date.now();               // 剛開機不要馬上給驚喜
    this.last = null;                             // 最近一次觀察
    fs.mkdirSync(dir, { recursive: true });
    this.prune(30);
  }

  prune(days) {
    const cut = day(new Date(Date.now() - days * 86400000));
    for (const f of fs.readdirSync(this.dir)) if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cut) { try { fs.unlinkSync(path.join(this.dir, f)); } catch {} }
  }

  start() { this.timer = setInterval(() => this.tick().catch((e) => { this.log('觀察失敗：' + e.message); if (e.login) this.host.onLogin?.(); }), 60000); }
  stop() { clearInterval(this.timer); this.timer = null; }

  recent(days = 7) {
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const f = path.join(this.dir, day(new Date(Date.now() - i * 86400000)) + '.jsonl');
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) { try { if (line) out.push(JSON.parse(line)); } catch {} }
    }
    return out;
  }

  async tick(now = Date.now()) {
    if (this.busy || now < this.next) return false;
    if (!this.host.isFree() || !this.host.userActive()) return false;   // 他在忙、你不在電腦前或鎖定了：下次再看
    this.busy = true;
    this.next = now + Math.max(5, this.cfg.observeMinutes || 20) * 60000;
    try { return await this.observe(); } finally { this.busy = false; }
  }

  async observe() {
    const shot = await this.host.capture();
    if (!shot) return false;
    const text = await this.ask({ model: this.cfg.observeModel, env: this.env, cwd: this.cfg.cwd, content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: shot } },
      { type: 'text', text: LOOK + `\n\n現在時間：${hm(Date.now())}。` },
    ] });
    const obs = parseLook(text);
    if (!obs) { this.log('觀察：看不懂回覆，略過'); return false; }
    obs.at = Date.now();
    this.last = obs;
    fs.appendFileSync(path.join(this.dir, day() + '.jsonl'), JSON.stringify({ at: obs.at, app: obs.app, activity: obs.activity, category: obs.category }) + '\n');
    this.log(`觀察：${obs.activity}${obs.surprise ? '｜驚喜點子：' + obs.surprise : ''}`);
    const gap = Math.max(15, this.cfg.surpriseMinutes || 120) * 60000;
    if (obs.surprise && obs.okToSpeak && Date.now() - this.lastSurprise >= gap && this.host.isFree()) {
      this.lastSurprise = Date.now();
      this.host.onSurprise(obs);
    }
    await this.maybeReflect();
    return obs;
  }

  // 大約每六小時、而且有新的觀察時，整理一次工作習慣存進長期記憶。
  async maybeReflect(force = false) {
    if (!this.memory) return null;
    const stateFile = path.join(this.dir, 'reflect.json');
    let st = {};
    try { st = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
    const rows = this.recent(7);
    const fresh = rows.filter((r) => r.at > (st.at || 0)).length;
    if (!force && (Date.now() - (st.at || 0) < 6 * 3600000 || fresh < 6)) return null;
    if (rows.length < 4) return null;
    const list = rows.slice(-200).map((r) => `${hm(r.at)}：${r.activity}`).join('\n');
    const text = await this.ask({ model: this.cfg.model, env: this.env, cwd: this.cfg.cwd, content: REFLECT + '\n\n# 觀察\n' + list });
    const r = parseReflect(text);
    if (!r) { this.log('觀察：整理工作習慣時看不懂回覆，下次再試'); return null; }
    const summary = r.summary;
    this.memory.save({ name: '工作習慣（觀察）', type: 'fact', summary, body: r.habits.map((h) => '- ' + h).join('\n') +`\n\n（${hm(Date.now())} 根據 ${rows.length} 筆螢幕觀察整理）` });
    fs.writeFileSync(stateFile, JSON.stringify({ at: Date.now() }));
    this.log('觀察：已更新工作習慣：' + summary);
    this.host.onLearned?.(summary);
    return summary;
  }
}
