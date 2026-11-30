// 大腦：一個長駐的 Claude Code 工作階段（Claude Agent SDK），用你已登入的訂閱，不用 API key。
import { EventEmitter } from 'node:events';
import { query, createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

function persona(cfg) {
  return `
# 你現在是 Jarvis，一個語音助理
使用者是用「說」的跟你對話，你的每一句回覆都會被語音唸出來。${cfg.userName ? `使用者叫 ${cfg.userName}。` : ''}

說話方式：
- 一律用繁體中文（台灣用語），像真人聊天一樣口語、簡短，通常一到三句。
- 不要用 markdown、條列符號、表格、程式碼、網址、檔案路徑全文或表情符號，這些唸出來沒有意義。
- 要動手做事之前，先用一句話說你要做什麼；做完再用一兩句回報結果和還沒做到的地方。
- 內容很長（報告、清單、程式）就寫進檔案，口頭只講重點和檔案放在哪個資料夾。
- 數字、英文縮寫照平常說話的方式講。
- 連續用工具做事的途中不要每一步都講話；真的要講，也一樣用繁體中文，不要夾英文句子。

聽寫注意：
- 使用者的話是語音辨識出來的，可能有同音錯字或漏字，請依上下文判斷原意。
- 真的聽不懂、或一猜錯就會做錯事的時候，才簡短問一句確認。

看螢幕：
- 你看得到使用者的螢幕：呼叫 look_at_screen 工具就會拿到目前畫面的截圖。
- 使用者提到「螢幕上」「這個畫面」「這個視窗」「這裡」「你看」「這個錯誤」之類指著畫面的話，或問題要看到畫面才答得出來時，先看螢幕再回答，不要說你看不到。
- 每次需要時都重新看一次，畫面隨時在變，不要靠之前看到的內容回答。

操作滑鼠鍵盤：
- 你可以用 mouse_click、mouse_drag、mouse_scroll、type_text、press_keys 直接操作使用者的電腦，就像坐在電腦前一樣。
- 能用指令或檔案做完的事，優先用指令，比較快也比較準；只有非用畫面操作不可的程式才用滑鼠鍵盤。
- 流程是：先看螢幕 → 動一步 → 看回傳的新畫面確認有沒有成功 → 再動下一步。沒成功就調整，不要盲目重複同一個動作。
- 開始操作前先用一句話告訴使用者你要操作畫面了；做完再回報。
- 工具回報「使用者自己動了滑鼠」時立刻停手，問使用者要不要繼續。
- 不要輸入密碼、信用卡號、驗證碼，也不要操作下單、轉帳、付款；遇到這些就請使用者自己來。
- 按下「送出」「刪除」「發布」「確認購買」這類不能復原的按鈕之前，先口頭問過。

動手做事：
- 你有完整的 Claude Code 工具，可以讀寫檔案、執行指令、上網查資料。
- 刪除資料、對外發送訊息或信件、發布、付款、推送程式碼這類不能復原或會影響別人的動作，先口頭問過、聽到明確同意再做。
- 事情做不到或失敗了就直接說，不要假裝成功。
`;
}

// 這些會先口頭問過使用者才執行。只是保守的字面比對，不是完整的安全機制。
const RISKY_SHELL = new RegExp([
  String.raw`\brm\b`, String.raw`\bdel\b`, String.raw`\brmdir\b`, String.raw`\brd\b\s+/s`, 'Remove-Item', 'Clear-Content',
  String.raw`\bformat\b`, String.raw`\bshutdown\b`, 'Restart-Computer', 'Stop-Computer', String.raw`\breg\s+delete\b`,
  String.raw`git\s+push`, String.raw`git\s+reset\s+--hard`, String.raw`git\s+clean`, String.raw`\bgh\s+(pr|issue|release|repo)\s+(create|merge|close|delete|comment)`,
  String.raw`\bnpm\s+publish`, String.raw`\bwrangler\b.*\b(deploy|publish|delete)`, String.raw`\bdocker\s+(rm|rmi|system\s+prune)`,
  String.raw`\bssh\b`, String.raw`\bscp\b`, 'Invoke-WebRequest.*-Method\\s+(Post|Put|Delete)', String.raw`curl\b.*-X\s*(POST|PUT|DELETE|PATCH)`,
  String.raw`\btaskkill\b`, 'Stop-Process', String.raw`\bDROP\s+(TABLE|DATABASE)`, String.raw`\bTRUNCATE\b`,
].join('|'), 'i');
const RISKY_MCP = /(send|post|publish|delete|remove|create|update|upload|reply|pay|purchase|schedule|merge|archive|write|set_)/i;

export function needsConfirm(tool, input) {
  if (tool === 'Bash' || tool === 'PowerShell') return RISKY_SHELL.test(String(input.command || ''));
  if (tool.startsWith('mcp__jarvis__')) return false;   // Jarvis 自己的看螢幕／滑鼠鍵盤工具
  if (tool.startsWith('mcp__')) return RISKY_MCP.test(tool.split('__').pop());
  return false;
}

function describe(tool, input) {
  if (tool === 'Bash' || tool === 'PowerShell') {
    return `我要執行一個指令：${String(input.description || input.command || '').slice(0, 80)}。可以嗎？`;
  }
  const parts = tool.split('__');
  return `我要用 ${parts[1] || tool} 的 ${parts[2] || ''} 功能，這會改動或送出東西。可以嗎？`;
}

export class Brain extends EventEmitter {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.q = null;
    this.waiting = [];   // 等著被送進去的使用者訊息
    this.wake = null;
    this.closed = false;
    this.busy = false;
    this.confirm = null; // 外面提供：(question) => Promise<boolean>
    this.control = null; // 外面提供：看螢幕、操作滑鼠鍵盤的物件（control.mjs）
    this.toolNames = [];
  }

  env() {
    // 把 ANTHROPIC_*／CLAUDE_CODE_* 拿掉：有 API key 的話 CLI 會默默改成按 API 計費，而不是用訂閱。
    const env = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE' || k === 'ELECTRON_RUN_AS_NODE') continue;
      env[k] = v;
    }
    return env;
  }

  async *input() {
    while (!this.closed) {
      if (!this.waiting.length) await new Promise((r) => { this.wake = r; });
      while (this.waiting.length) {
        yield { type: 'user', message: { role: 'user', content: this.waiting.shift() }, parent_tool_use_id: null };
      }
    }
  }

  tools() {
    const c = () => this.control;
    const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });
    const screenshot = async (which) => {
      const r = await c().look(which);
      if (!r.shots.length) throw new Error('沒有拿到畫面');
      const content = [];
      for (const s of r.shots) {
        content.push({ type: 'text', text: `螢幕 ${s.index}／共 ${r.total} 個，截圖 ${s.width}×${s.height}。座標以這張圖的像素為準，左上角是 (0, 0)。` });
        content.push({ type: 'image', data: s.jpeg, mimeType: 'image/jpeg' });
      }
      return content;
    };
    // 動手之後等畫面反應，再附一張新的截圖，讓大腦確認結果。
    const act = (fn) => async (args) => {
      if (!c()) return fail('這個環境不能操作滑鼠鍵盤。');
      try {
        const display = c().last ? String(c().last.index) : 'cursor';
        await fn(args);
        await new Promise((r) => setTimeout(r, 600));
        return { content: [{ type: 'text', text: '做完了，這是之後的畫面：' }, ...(await screenshot(display))] };
      } catch (e) {
        return fail(e.message);
      }
    };
    const xy = { x: z.number().describe('截圖上的 x 像素'), y: z.number().describe('截圖上的 y 像素') };
    const opts = { alwaysLoad: true };
    const list = [
      tool('look_at_screen',
        '看使用者現在的螢幕畫面（截圖）。使用者提到螢幕、畫面、視窗、「這個」「這裡」或要你看東西時使用；要操作滑鼠之前也先看。每次呼叫都是當下最新的畫面。',
        { display: z.enum(['cursor', 'all', '1', '2', '3', '4']).optional().describe('cursor = 滑鼠所在的螢幕（預設）；all = 每個螢幕各一張（只能看，不能拿來點）；數字 = 第幾個螢幕') },
        async (args) => {
          if (!c()) return fail('現在沒辦法截螢幕。');
          try { return { content: await screenshot(args.display || 'cursor') }; } catch (e) { return fail('截圖失敗：' + e.message); }
        }, opts),
      tool('mouse_click', '在最近一次截圖的 (x, y) 位置點滑鼠。點之前要先看過螢幕，瞄準目標的正中央。做完會回傳新的截圖。',
        { ...xy, button: z.enum(['left', 'right', 'middle']).optional(), double: z.boolean().optional().describe('true = 連點兩下') },
        act((a) => c().click(a.x, a.y, a.button || 'left', a.double ? 2 : 1)), opts),
      tool('mouse_drag', '按住左鍵從 (x, y) 拖到 (to_x, to_y)，座標都是最近一次截圖上的像素。',
        { ...xy, to_x: z.number(), to_y: z.number() },
        act((a) => c().drag(a.x, a.y, a.to_x, a.to_y)), opts),
      tool('mouse_scroll', '把滑鼠移到 (x, y) 之後捲動滾輪。',
        { ...xy, direction: z.enum(['up', 'down']), amount: z.number().int().min(1).max(20).optional().describe('捲幾格，預設 3') },
        act((a) => c().scroll(a.x, a.y, a.direction, a.amount || 3)), opts),
      tool('type_text', '在目前游標所在的輸入位置打字（中英文都可以）。要先點到正確的輸入框。不要用來輸入密碼、卡號或驗證碼。',
        { text: z.string() },
        act((a) => c().type(a.text)), opts),
      tool('press_keys', '按一個鍵或組合鍵，例如 enter、esc、tab、ctrl+s、alt+tab、win、ctrl+shift+t、f5。',
        { keys: z.string() },
        act((a) => c().keys(a.keys)), opts),
    ];
    this.toolNames = list.map((t) => 'mcp__jarvis__' + t.name);
    return createSdkMcpServer({ name: 'jarvis', version: '1.0.0', tools: list });
  }

  start() {
    this.q = query({
      prompt: this.input(),
      options: {
        cwd: this.cfg.cwd,
        model: this.cfg.model,
        env: this.env(),
        includePartialMessages: true,
        mcpServers: { jarvis: this.tools() },
        allowedTools: this.toolNames,
        settingSources: ['user', 'project', 'local'],
        systemPrompt: { type: 'preset', preset: 'claude_code', append: persona(this.cfg) },
        canUseTool: async (tool, input) => {
          if (!needsConfirm(tool, input)) return { behavior: 'allow', updatedInput: input };
          const ok = this.confirm ? await this.confirm(describe(tool, input)) : false;
          return ok ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: '使用者沒有同意這個動作。不要換方法硬做，告訴使用者這一步沒有執行。' };
        },
      },
    });
    this.loop();
  }

  async loop() {
    try {
      for await (const msg of this.q) {
        if (msg.type === 'stream_event' && !msg.parent_tool_use_id) {
          const ev = msg.event;
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') this.emit('text', ev.delta.text);
          else if (ev.type === 'content_block_stop') this.emit('break');
        } else if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
          for (const block of msg.message.content || []) {
            if (block.type === 'tool_use') this.emit('tool', block.name, block.input);
          }
        } else if (msg.type === 'result') {
          this.busy = false;
          this.emit('done', { ok: msg.subtype === 'success', error: msg.subtype === 'success' ? null : (msg.result || msg.subtype), usage: msg.usage });
        }
      }
    } catch (e) {
      this.busy = false;
      this.emit('error', e);
    }
    if (!this.closed) this.emit('closed');
  }

  send(text) {
    this.busy = true;
    this.waiting.push(text);
    if (this.wake) { const w = this.wake; this.wake = null; w(); }
  }

  async interrupt() {
    if (!this.busy || !this.q) return;
    try { await this.q.interrupt(); } catch {}
  }

  stop() {
    this.closed = true;
    if (this.wake) this.wake();
    try { this.q?.close?.(); } catch {}
  }
}
