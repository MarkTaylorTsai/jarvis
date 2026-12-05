// 給其他家模型用的基本工具：執行指令、讀檔、寫檔、改檔、讀網頁。
// Claude 那條路有 Claude Code 自己的工具，不用這些。名稱刻意跟 Claude Code 一樣（PowerShell、Read、Write、Edit、WebFetch），
// 所以危險動作的判斷（needsConfirm）、背景工作的步驟說明（stepLabel）都直接沿用。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const MAX_OUT = 30000;
const cut = (s, n = MAX_OUT) => (s.length > n ? s.slice(0, n) + `\n…（太長，後面 ${s.length - n} 個字省略）` : s);
const ok = (text) => ({ content: [{ type: 'text', text }] });
const fail = (text) => ({ content: [{ type: 'text', text }], isError: true });

export function runShell(command, { cwd, timeoutSec = 120, shell = process.platform === 'win32' ? 'PowerShell' : 'Bash', signal } = {}) {
  return new Promise((resolve) => {
    const [exe, args] = shell === 'PowerShell'
      ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; ' + command]]
      : ['bash', ['-lc', command]];
    let out = '', killed = false;
    let p;
    try { p = spawn(exe, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { resolve({ code: -1, out: '啟動不了：' + e.message }); return; }
    const add = (d) => { if (out.length < MAX_OUT * 2) out += d.toString('utf8'); };
    p.stdout.on('data', add); p.stderr.on('data', add);
    const kill = () => { killed = true; try { process.platform === 'win32' ? spawn('taskkill', ['/pid', String(p.pid), '/t', '/f'], { windowsHide: true }) : p.kill('SIGKILL'); } catch {} };
    const timer = setTimeout(kill, Math.max(1, timeoutSec) * 1000);
    signal?.addEventListener?.('abort', kill, { once: true });
    p.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out: '啟動不了：' + e.message }); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out: out + (killed ? `\n（超過 ${timeoutSec} 秒或被中斷，已經停掉）` : '') }); });
  });
}

function htmlToText(html) {
  return String(html)
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();
}

// make：跟 Agent SDK 的 tool() 一樣的格式 (name, description, zod 形狀, handler)。
// getCwd()：Jarvis 做事的資料夾；signal()：這一輪的中斷訊號。
export function builtinTools({ make, getCwd, signal = () => undefined, shellSeconds = 120 }) {
  const abs = (p) => path.resolve(getCwd(), String(p || ''));
  const shellName = process.platform === 'win32' ? 'PowerShell' : 'Bash';
  return [
    make(shellName, `在這台電腦執行一個 ${shellName} 指令，回傳輸出。工作資料夾是 Jarvis 的工作資料夾。不要用來跑不會自己結束的程式（伺服器、互動式程式）。`,
      { command: z.string().describe('要執行的指令'), description: z.string().optional().describe('用幾個字說明這個指令要做什麼'), timeout_seconds: z.number().int().min(1).max(600).optional().describe(`最多跑幾秒，預設 ${shellSeconds}`) },
      async (a) => {
        const r = await runShell(a.command, { cwd: getCwd(), timeoutSec: a.timeout_seconds || shellSeconds, shell: shellName, signal: signal() });
        const text = cut(r.out.trim() || '（沒有輸出）') + (r.code ? `\n（結束代碼 ${r.code}）` : '');
        return r.code ? fail(text) : ok(text);
      }),
    make('Read', '讀一個文字檔，回傳內容（每行前面有行號）。',
      { file_path: z.string().describe('檔案路徑（完整路徑，或相對於工作資料夾）'), offset: z.number().int().min(1).optional().describe('從第幾行開始'), limit: z.number().int().min(1).max(5000).optional().describe('讀幾行，預設 2000') },
      async (a) => {
        try {
          const lines = fs.readFileSync(abs(a.file_path), 'utf8').split(/\r?\n/);
          const from = (a.offset || 1) - 1, n = a.limit || 2000;
          const body = lines.slice(from, from + n).map((l, i) => `${from + i + 1}\t${l}`).join('\n');
          return ok(cut(body || '（空檔案）') + (lines.length > from + n ? `\n…（共 ${lines.length} 行，還有後面）` : ''));
        } catch (e) { return fail('讀不到：' + e.message); }
      }),
    make('Write', '寫一個文字檔（整個覆蓋；資料夾不存在會自動建立）。',
      { file_path: z.string(), content: z.string() },
      async (a) => {
        try { const f = abs(a.file_path); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, a.content); return ok(`寫好了：${f}（${a.content.length} 字）`); }
        catch (e) { return fail('寫不進去：' + e.message); }
      }),
    make('Edit', '把檔案裡的一段文字換成另一段。old_string 要跟檔案內容一字不差，而且只能出現一次（或設 replace_all）。',
      { file_path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() },
      async (a) => {
        try {
          const f = abs(a.file_path);
          const s = fs.readFileSync(f, 'utf8');
          const n = s.split(a.old_string).length - 1;
          if (!a.old_string || n === 0) return fail('檔案裡找不到 old_string');
          if (n > 1 && !a.replace_all) return fail(`old_string 出現了 ${n} 次，請多帶一點前後文，或設 replace_all`);
          fs.writeFileSync(f, a.replace_all ? s.split(a.old_string).join(a.new_string) : s.replace(a.old_string, () => a.new_string));
          return ok(`改好了：${f}`);
        } catch (e) { return fail('改不了：' + e.message); }
      }),
    make('WebFetch', '讀一個網頁（http／https），回傳去掉標籤的文字。',
      { url: z.string().describe('完整網址') },
      async (a) => {
        if (!/^https?:\/\//i.test(a.url)) return fail('只能讀 http 或 https 網址');
        try {
          const res = await fetch(a.url, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'Mozilla/5.0 (Jarvis)' } });
          const type = res.headers.get('content-type') || '';
          const raw = await res.text();
          const text = /html/i.test(type) ? htmlToText(raw) : raw;
          return (res.ok ? ok : fail)(`HTTP ${res.status}\n` + cut(text, 20000));
        } catch (e) { return fail('讀不到：' + e.message); }
      }),
  ];
}
