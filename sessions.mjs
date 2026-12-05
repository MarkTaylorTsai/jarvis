// 讀 Claude 桌面版（Code 分頁）的對話：標題、最後動靜，以及對話紀錄的最後一段。
// 全部是讀檔案，不碰畫面：
//   桌面版每個對話一個 local_*.json（標題、cliSessionId、最後活動時間、桌面版自己寫的「這一輪狀態摘要」）
//   對話內容在 ~/.claude/projects/<資料夾>/<cliSessionId>.jsonl（Claude Code 的紀錄格式）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 桌面版的資料夾：新版在 %LOCALAPPDATA%\Claude-Data\<套件名>\，舊版在 %APPDATA%\Claude\ 或 Store 版的 LocalCache 裡。
export function sessionRoots(env = process.env) {
  const out = [];
  const add = (p) => { try { if (p && fs.statSync(p).isDirectory() && !out.includes(p)) out.push(p); } catch {} };
  const local = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  try { for (const d of fs.readdirSync(path.join(local, 'Claude-Data'))) add(path.join(local, 'Claude-Data', d, 'claude-code-sessions')); } catch {}
  if (env.APPDATA) add(path.join(env.APPDATA, 'Claude', 'claude-code-sessions'));
  try { for (const d of fs.readdirSync(path.join(local, 'Packages'))) if (/^Claude_/i.test(d)) add(path.join(local, 'Packages', d, 'LocalCache', 'Roaming', 'Claude', 'claude-code-sessions')); } catch {}
  return out;
}

// Claude Code 把工作資料夾換成資料夾名稱的方式：英數字以外都換成 -。
export const projectDirName = (cwd) => String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');

function walk(dir, depth, out) {
  let list;
  try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of list) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) walk(p, depth - 1, out);
    else if (e.isFile() && /^local_.*\.json$/.test(e.name)) out.push(p);
  }
}

// 最近有動靜、沒有封存的對話，新的在前面。
export function listSessions({ roots = sessionRoots(), sinceMs = Date.now() - 48 * 3600000, projectsDir = path.join(os.homedir(), '.claude', 'projects') } = {}) {
  const files = [];
  for (const r of roots) walk(r, 3, files);
  const out = [];
  for (const f of files) {
    let j;
    try { j = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
    if (!j || j.isArchived || !j.cliSessionId) continue;
    const at = Number(j.lastActivityAt) || 0;
    if (at < sinceMs) continue;
    out.push({
      id: j.sessionId || path.basename(f, '.json'),
      cli: j.cliSessionId,
      title: String(j.title || '').trim() || '（沒有標題）',
      cwd: j.cwd || '',
      lastActivityAt: at,
      summary: j.postTurnSummary || null,
      summaryFor: j.postTurnSummaryFor || '',
      transcript: findTranscript(projectsDir, j.cwd, j.cliSessionId),
    });
  }
  return out.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
}

export function findTranscript(projectsDir, cwd, cli) {
  const direct = path.join(projectsDir, projectDirName(cwd), cli + '.jsonl');
  if (fs.existsSync(direct)) return direct;
  try {
    for (const d of fs.readdirSync(projectsDir)) {
      const p = path.join(projectsDir, d, cli + '.jsonl');
      if (fs.existsSync(p)) return p;
    }
  } catch {}
  return '';
}

// 讀檔案最後一段（預設 600 KB），丟掉第一行（可能被切一半），回傳解析好的每一行。
export function readTail(file, bytes = 600 * 1024) {
  const st = fs.statSync(file);
  const n = Math.min(st.size, bytes);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(n);
  try { fs.readSync(fd, buf, 0, n, st.size - n); } finally { fs.closeSync(fd); }
  const lines = buf.toString('utf8').split('\n');
  if (n < st.size) lines.shift();
  const out = [];
  for (const l of lines) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
  return { entries: out, mtimeMs: st.mtimeMs, size: st.size };
}

const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
};
const hasToolResult = (content) => Array.isArray(content) && content.some((b) => b && b.type === 'tool_result');
const resultText = (b) => (typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x) => x?.text || '').join('\n') : '');

// 背景跑著、做完會自己把對話叫醒的東西：背景指令、非同步小幫手、Monitor、定時醒來。
// 做完時會進來一則 <task-notification>，裡面有 tool-use-id 和 task-id。
const BG_RESULT = /running in background|launched in background|Async agent launched|agentId:/i;
const WAKING_TOOLS = /^(Monitor|ScheduleWakeup|Workflow)$/;

// 一則使用者訊息是不是「新的一輪」的開頭（使用者打的字或系統的任務通知），而不是工具結果。
function isPrompt(e) {
  if (e.type !== 'user' || e.isMeta || !e.message) return false;
  if (hasToolResult(e.message.content)) return false;
  return !!textOf(e.message.content).trim();
}

const clip = (s, n) => { s = String(s || '').replace(/\s+\n/g, '\n').trim(); return s.length > n ? '…' + s.slice(-n) : s; };

// 看對話紀錄的最後一段，整理出：現在停在哪裡、最後一輪做了什麼、說了什麼。
// phase：'ended'（這一輪做完了）、'midturn'（做到一半：可能正在跑，也可能被中斷）、'error'（API 錯誤、額度用完）、'empty'
export function analyze(entries) {
  const main = entries.filter((e) => !e.isSidechain && ['user', 'assistant', 'system'].includes(e.type));
  if (!main.length) return { phase: 'empty' };
  let start = -1;
  for (let i = main.length - 1; i >= 0; i--) if (isPrompt(main[i])) { start = i; break; }
  const turn = main.slice(start + 1);
  const prompt = start >= 0 ? main[start] : null;
  const tools = [];
  const texts = [];
  let waking = false;
  // 整段紀錄裡丟到背景、還沒有回報的東西（看 tool_use 的 id 有沒有出現在之後的任務通知裡）。
  const bg = new Map();     // tool_use id → 在 main 裡的位置
  main.forEach((e, i) => {
    if (e.type === 'assistant') for (const b of e.message?.content || []) if (b?.type === 'tool_use' && b.input?.run_in_background === true) bg.set(b.id, i);
    if (e.type === 'user' && Array.isArray(e.message?.content)) for (const b of e.message.content) if (b?.type === 'tool_result' && BG_RESULT.test(resultText(b))) bg.set(b.tool_use_id, i);
  });
  const pendingBg = [...bg].filter(([id, i]) => !main.slice(i + 1).some((e) => isPrompt(e) && textOf(e.message.content).includes(id))).map(([id]) => id);
  let lastAssistant = null;
  let apiError = '';
  for (const e of turn) {
    if (e.type === 'assistant' && e.message) {
      if (e.isApiErrorMessage) { apiError = textOf(e.message.content).trim(); continue; }
      lastAssistant = e;
      apiError = '';
      for (const b of e.message.content || []) {
        if (b.type === 'text' && b.text?.trim()) texts.push(b.text.trim());
        if (b.type === 'tool_use') {
          const inp = b.input || {};
          tools.push(b.name + (inp.description ? '：' + String(inp.description).slice(0, 60) : inp.command ? '：' + String(inp.command).slice(0, 60) : ''));
          if (WAKING_TOOLS.test(b.name)) waking = true;
        }
      }
    }
  }
  // 最後一筆有意義的紀錄決定這一輪是不是結束了。
  const last = main[main.length - 1];
  let phase = 'midturn';
  if (last.type === 'system' && /stop_hook_summary|turn_duration/.test(last.subtype || '')) phase = 'ended';
  else if (last.type === 'assistant' && last.isApiErrorMessage) phase = 'error';
  else if (last.type === 'assistant' && /end_turn|stop_sequence|max_tokens|refusal/.test(last.message?.stop_reason || '')) phase = 'ended';
  else if (last.type === 'system' && last.subtype === 'api_error') phase = 'midturn';
  if (phase === 'ended' && apiError) phase = 'error';
  // 背景還有東西沒回來：對話會被它叫醒，算還在跑。
  const promptText = prompt ? textOf(prompt.message.content) : '';
  return {
    phase,
    waiting: phase === 'ended' && (waking || pendingBg.length > 0),
    lastUser: clip(/<task-notification>/.test(promptText) ? '（系統通知：背景工作做完了）' + promptText.slice(0, 400) : promptText, 1500),
    lastText: clip(texts.slice(-3).join('\n\n'), 2500),
    tools: tools.slice(-15),
    toolCount: tools.length,
    apiError: clip(apiError, 300),
    lastAssistantUuid: lastAssistant?.uuid || '',
    lastAt: Date.parse(last.timestamp || '') || 0,
  };
}

// 一個對話現在的情況（不含 LLM 判斷）：running / recent / candidate。
// quietMinutes：做完之後至少安靜這麼久才算「停下來」；staleMinutes：做到一半、這麼久沒動靜就當作被中斷了。
export function classify(info, { now = Date.now(), mtimeMs = 0, quietMinutes = 10, staleMinutes = 30, waitHours = 6 } = {}) {
  const idle = (now - mtimeMs) / 60000;
  if (info.phase === 'empty') return { kind: 'skip', why: '沒有對話內容' };
  if (info.phase === 'midturn') return idle < staleMinutes ? { kind: 'running', why: '正在做事' } : { kind: 'candidate', why: `做到一半已經 ${Math.round(idle)} 分鐘沒有動靜` };
  if (info.waiting && idle < waitHours * 60) return { kind: 'running', why: '在等背景工作跑完，跑完會自己繼續' };
  if (idle < quietMinutes) return { kind: 'recent', why: '剛停下來，下次再看' };
  return { kind: 'candidate', why: info.phase === 'error' ? '因為錯誤停下來' : '這一輪結束了' };
}
