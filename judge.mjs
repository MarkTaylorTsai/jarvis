// 插話判斷：Jarvis 正在做事或說話時聽到有人說話，交給一個又小又快的模型判斷要怎麼處理。
// 一個長駐的工作階段，沒有任何工具，只回一個詞。走你的 Claude 訂閱，不用 API key。
import { query } from '@anthropic-ai/claude-agent-sdk';
import { isLoginError } from './login.mjs';

export const ACTIONS = ['STOP', 'CUT_IN', 'LATER', 'IGNORE', 'SAY'];

const SYSTEM = `你是語音助理 Jarvis 的「插話判斷員」。Jarvis 正在處理事情或正在說話時，麥克風聽到了一句話（已經轉成文字，可能有錯字）。
你要判斷這句話該怎麼處理，只能回覆下面其中一個詞，不要寫任何其他字（只有 SAY 後面要接回答）：

STOP：使用者要 Jarvis 停下來、別說了、安靜、算了、不用了。
CUT_IN：使用者在對 Jarvis 說話，而且要他立刻改變正在做的事：糾正他（「不對」「不是那個」「我是說…」）、改需求、補上會讓目前這件事做法不同的資訊、或是很急的新要求。
LATER：使用者在對 Jarvis 說話，但不需要打斷目前的事：另一個獨立的要求或問題、「順便也幫我…」、閒聊。等 Jarvis 這一輪做完再處理。
IGNORE：不是對 Jarvis 說的或沒有意義：旁人聊天、講電話、電視或影片的聲音、Jarvis 自己聲音的回音（內容跟 Jarvis 正在說的話很像）、只有「嗯」「喔」「對對」之類的附和、不完整的片段。

SAY：<回答>：只有題目附了「目前的狀態」時才能用。使用者在問 Jarvis 的進度、現在在做什麼、做到哪裡、做好了沒，或是在確認他聽不聽得到、還在不在。只根據題目給的狀態，用一兩句口語的台灣繁體中文直接回答，寫在「SAY：」後面，不要條列、不要符號。Jarvis 手上的事不會停。狀態裡沒有的事不要編；要查東西、要動手才答得出來的，選 LATER。

判斷原則：
- 使用者有叫「Jarvis」或內容明顯在回應 Jarvis 正在說的話，就是在對他說。對 Jarvis 剛說的內容有反應（評論、驚訝、懷疑、抱怨、罵他笨、反問他）也是在對他說：要他改做法選 CUT_IN，其他選 LATER，不要選 IGNORE。
- CUT_IN 只用在「跟 Jarvis 正在做的這件事直接相關」的糾正或改變。跟目前工作無關的話，就算句子裡有「你」、是問句，也不是 CUT_IN：有叫 Jarvis 或明顯在交代 Jarvis 做事的選 LATER，其他（例如問「你晚餐要吃什麼」「你明天有空嗎」這種人跟人之間的話）選 IGNORE。
- Jarvis 正在說話時，使用者要他別講這個、換個講法、講短一點、改講別的（「不用介紹了，講重點就好」）→ CUT_IN，不要自己用 SAY 回答。SAY 只用來回答進度和「還在不在」。
- 打斷的代價很高（正在做的事會停掉），寧可選 LATER，Jarvis 做完還是會看到這句話。
- 拿不準是不是對 Jarvis 說的，選 IGNORE。拿不準要不要打斷，選 LATER。

例子（Jarvis 正在整理會議記錄）：
「不對，是上週的」→ CUT_IN；「報告改存成 Word」→ CUT_IN；「停，不用了」→ STOP；
「對了，順便提醒我五點開會」→ LATER；「Jarvis 等一下幫我查天氣」→ LATER；
「欸你晚餐要吃什麼？」→ IGNORE；「喂，我晚點回你電話」→ IGNORE；「嗯嗯」→ IGNORE。
（Jarvis 正在說明管理員和業務的權限）「好像都是全能的耶」→ LATER；「你不是很笨嗎？」→ LATER；「不是這個頁面啦」→ CUT_IN。
- 題目寫了「聲紋確認是使用者本人」時：除非明顯是在跟別人講話或講電話，不然就是對 Jarvis 說的，不要選 IGNORE。
- 每一題都是獨立的，只看這一題給的資料。`;

export function parseAction(text) {
  const m = String(text || '').toUpperCase().match(/STOP|CUT_IN|CUT IN|LATER|IGNORE/);
  return m ? m[0].replace(' ', '_') : 'IGNORE';
}

// 判斷員的回覆 → { action, say }。SAY 要有內容才算。
export function parseReply(text) {
  const m = String(text || '').match(/^\s*SAY\s*[：:]\s*([\s\S]+)/i);
  const say = m ? m[1].replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  return say ? { action: 'SAY', say } : { action: parseAction(text), say: '' };
}

export class Judge {
  constructor(cfg, env, log = () => {}) {
    this.cfg = cfg;
    this.env = env;
    this.log = log;
    this.s = null;           // 目前的工作階段：{ q, waiting, wake, closed }
    this.pending = null;     // 正在等答案的那一題：{ resolve, timer }
    this.used = 0;
    this.chain = Promise.resolve();
  }

  start() {
    const s = { q: null, waiting: [], wake: null, closed: false };
    async function* input() {
      while (!s.closed) {
        if (!s.waiting.length) await new Promise((r) => { s.wake = r; });
        while (!s.closed && s.waiting.length) yield { type: 'user', message: { role: 'user', content: s.waiting.shift() }, parent_tool_use_id: null };
      }
    }
    s.q = query({
      prompt: input(),
      options: {
        model: this.cfg.judgeModel,
        env: this.env,
        tools: [],
        settingSources: [],
        persistSession: false,
        thinking: { type: 'disabled' },
        systemPrompt: SYSTEM,
        canUseTool: async () => ({ behavior: 'deny', message: '不能用工具' }),
      },
    });
    this.s = s;
    this.used = 0;
    (async () => {
      let text = '';
      try {
        for await (const msg of s.q) {
          if (msg.type === 'assistant' && isLoginError(msg.error)) { this.onLogin?.(); continue; }
          if (msg.type === 'assistant') for (const b of msg.message.content || []) if (b.type === 'text') text += b.text;
          if (msg.type === 'result') { if (this.s === s) this.settle(text || (msg.is_error ? '' : msg.result) || ''); text = ''; }
        }
      } catch (e) { if (!s.closed) this.log('插話判斷出錯：' + e.message); }
      if (this.s === s) { this.s = null; this.settle(''); }
    })();
  }

  settle(text) {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    p.resolve(parseReply(text));
  }

  stop() {
    const s = this.s;
    this.s = null;
    if (!s) return;
    s.closed = true;
    if (s.wake) { const w = s.wake; s.wake = null; w(); }
    try { s.q?.close?.(); } catch {}
  }

  // ctx = { doing, saying, lastUser, heard } → 'STOP' | 'CUT_IN' | 'LATER' | 'IGNORE'
  decide(ctx) { return this.decideFull(ctx).then((r) => (r.action === 'SAY' ? 'LATER' : r.action)); }

  // 有附 status（目前的狀態）時，判斷員可以直接回答進度：→ { action, say }
  decideFull(ctx) {
    const job = this.chain.then(() => this.ask(ctx)).then((r) => {
      const b = checkStop(r.action, ctx.heard);
      if (b !== r.action) this.log(r.action === 'SAY' ? `插話判斷想直接回答，但「${ctx.heard}」是要他改做法，改成打斷` : `插話判斷說要停，但「${ctx.heard}」裡沒有要他停的字，改成等一下再看`);
      return { ...r, action: b };
    });
    this.chain = job.catch(() => {});
    return job;
  }

  ask({ doing = '', saying = '', lastUser = '', heard = '', earlier = [], status = '', mine = false, viaLine = false }) {
    // 工作階段的內容會越積越多，問了一陣子就換一個新的，保持快。
    if (!this.s || this.used >= 30) { this.stop(); this.start(); }
    this.used++;
    const prompt = `Jarvis 現在的狀態：${doing || '處理中'}
使用者上一句交代 Jarvis 的話：${lastUser || '（沒有）'}
Jarvis 最近說出口的話：${saying || '（還沒開口）'}
${earlier.length ? '在這之前聽到、還沒處理的話：' + earlier.map((h) => '「' + h.text + '」').join('') + '\n' : ''}剛才聽到的話：「${heard}」
${status ? '目前的狀態：\n' + status + '\n' : ''}${mine ? '聲紋確認是使用者本人說的。\n' : ''}${viaLine ? '這句話不是麥克風聽到的，是使用者本人用手機 LINE 傳給 Jarvis 的訊息，一定是對 Jarvis 說的，不要選 IGNORE。新的要求或另一件事選 LATER；只有要 Jarvis 停下或更改「他自己手上這件事」才選 STOP 或 CUT_IN，要更改背景工作的內容選 LATER。SAY 的回答會變成 LINE 文字訊息。\n' : ''}回覆 STOP、CUT_IN、LATER${status ? '、IGNORE，或「SAY：」加上回答' : ' 或 IGNORE'}。`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { if (this.pending?.resolve === resolve) { this.pending = null; this.log('插話判斷逾時，當作略過'); resolve({ action: 'IGNORE', say: '' }); this.stop(); } }, 15000);
      this.pending = { resolve, timer };
      const cur = this.s;
      cur.waiting.push(prompt);
      if (cur.wake) { const w = cur.wake; cur.wake = null; w(); }
    });
  }
}

// 停下來會把正在做的事丟掉，代價最高。小模型偶爾會把旁人的話判成要停，所以句子裡完全沒有
// 要他停、安靜、算了這類字眼時，改成 LATER：不打斷，做完之後大腦還是會看到這句話。
const STOP_WORDS = /停|別[說講吵唸念做了]|不[用要必]了?|安靜|閉嘴|算了|夠了|好了|先這樣|取消|暫停|噓|stop|shut|quiet|cancel|enough/i;
const CHANGE_WORDS = /(不用|不要|別)再?(講|說|介紹|唸|念|解釋)|換個|[講說]短|[講說]重點|改[成講說用]/;
// SAY 只用來回答進度和「還在不在」。附了目前狀態時，判斷員偶爾會把旁人聊天（「晚餐要吃什麼」）也直接回答，
// 句子裡沒有問進度／在不在的字眼就不讓它開口：有叫 Jarvis 的等一下再處理，其他不理。
const PROGRESS_WORDS = /進度|做到|做好|做完|好了[沒嗎嘛]|完成|在做|在幹|在忙|做什麼|弄好|弄完|多久|還要|還在|在嗎|在不在|聽得到|聽到|聽見|狀況|狀態|怎麼樣了|怎樣了|結果|哪裡了|幾件|幾個/;
const NAMED_WORDS = /jarvis|jervis|賈維斯|佳維斯|加維斯|嘉維斯|家維斯|甲維斯|查維斯|價維斯/i;
export function checkStop(action, heard) {
  if (action === 'SAY' && CHANGE_WORDS.test(String(heard || ''))) return 'CUT_IN';   // 「不用介紹了，改…」：不是問進度，是要他改做法
  if (action === 'SAY' && !PROGRESS_WORDS.test(String(heard || ''))) return NAMED_WORDS.test(String(heard || '').replace(/\s+/g, '')) ? 'LATER' : 'IGNORE';
  return action === 'STOP' && !STOP_WORDS.test(String(heard || '')) ? 'LATER' : action;
}

// 他忙完之後，把忙的時候聽到的話交給大腦（附上判斷員的看法）。
const VERDICT = { LATER: '判斷員覺得是對你說的，等你做完再處理', IGNORE: '判斷員覺得不是對你說的', CUT_IN: '判斷員覺得是對你說的', STOP: '判斷員覺得是叫你停' };
export const verdictText = (v) => VERDICT[v] || '還沒判斷';
export function overheardPrompt(items) {
  return `你剛才忙的時候，麥克風還聽到下面這些話（語音辨識的結果，旁邊是插話判斷員的看法，判斷員可能判斷錯）：
${items.map((h, i) => `${i + 1}.「${h.text}」（${h.saying ? `聽到時你正在說「${h.saying.slice(0, 60)}」；` : h.doing ? `聽到時你正在${h.doing.replace(/^正在/, '')}；` : ''}${verdictText(h.verdict)}）`).join('\n')}
這些話是你在回應使用者的時候聽到的，使用者多半就在旁邊聽你講話，所以預設是他對你說的（插嘴、評論、抱怨、罵你、反問、補充都算），要回應；聽不太懂的話就簡短問他剛才說什麼。只有明顯是旁人或別的聲音（講電話、跟別人聊跟你無關的事、電視影片）才不算。全部都不是對你說的，整個回覆只寫「〔略過〕」。`;
}

// 聽到的是不是 Jarvis 自己的聲音（喇叭的回音）：跟他最近說的話逐字比對，大部分的兩字組都出現過就算。
export function isEcho(heard, spoken) {
  const norm = (s) => String(s || '').replace(/[^\p{L}\p{N}]/gu, '').toLowerCase();
  const h = norm(heard), s = norm(spoken);
  if (!h || !s) return false;
  if (h.length <= 3) return s.includes(h);
  let hit = 0, n = 0;
  for (let i = 0; i < h.length - 1; i++) { n++; if (s.includes(h.slice(i, i + 2))) hit++; }
  return hit / n >= 0.6;
}
