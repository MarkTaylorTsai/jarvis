// 手機 App 的「背景工作」畫面：列出這台電腦的背景工作者在做什麼，以及派給另一台電腦（peer）的工作。
//   GET /phone/tasks          → 清單（進行中的排前面，附最近幾步）
//   GET /phone/tasks/<key>    → 單一件的完整步驟和結果（key：這台的是 t12，派給另一台的是 p3）
// 驗證沿用 phone.mjs：這裡只會在簽章驗過之後被呼叫。
// 有變化時用即時連線推 { type: 'tasks', ... } 給手機（最多兩秒一次），App 收到就更新。
import { WAITING_TEXT } from './reconnect.mjs';
import { phoneStep } from './tasks.mjs';

const STATUS_TEXT = { running: '進行中', done: '完成', failed: '沒有完成', cancelled: '已取消' };
const MAX_RESULT = 60000;
export const REPLY_TEXT = '等回覆';

const clip = (s, n) => { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; };

function localItem(t, now, full) {
  // 給手機的步驟一律簡短中文（phoneStep），不把工具的英文說明、指令直接丟出去
  const steps = (t.steps || []).map((s) => ({ at: s.at, label: phoneStep(s) }));
  const item = {
    key: 't' + t.id, id: t.id, where: 'here', title: t.title, status: t.status, statusText: STATUS_TEXT[t.status] || t.status,
    started: t.started, ended: t.ended || 0, seconds: Math.max(0, Math.round(((t.ended || now) - t.started) / 1000)),
    steps: full ? steps : steps.slice(-3), latest: clip(String(t.latest || '').replace(/\s+/g, ' ').trim().slice(-160), 200),
    changes: t.changes || 0, from: t.peer?.from || '',
  };
  // 斷線自動重連：在等網路，不是失敗。App 看 waiting 顯示「等網路重連中」。
  if (t.status === 'running' && t.net) { item.waiting = WAITING_TEXT; item.statusText = WAITING_TEXT; item.waitingSince = t.net.since; }
  // 外部 agent 交辦的工作停下來等對方回覆：status 照舊是 running（舊版 App 才不會亂掉），另給 state 分開；
  // 新版 App 看 state 顯示「等回覆」。不用 waiting 欄位，那個在 App 裡是「等網路重連中」。
  item.state = t.status === 'running' && t.waiting ? 'needs_input' : t.status;
  if (item.state === 'needs_input') { item.statusText = REPLY_TEXT; item.question = clip(t.waiting.question, full ? 4000 : 200); item.waitingSince = t.waiting.since; }
  if (full) Object.assign(item, { instructions: clip(t.instructions, 8000), result: clip(t.result, MAX_RESULT), error: t.error || '' });
  return item;
}

function peerItem(t, peerName, now, full, online = true) {
  const item = {
    key: 'p' + t.n, id: t.n, where: 'peer', peer: peerName, title: t.title, status: t.status, state: t.status, statusText: STATUS_TEXT[t.status] || t.status,
    started: t.started, ended: t.ended || 0, seconds: Math.max(0, Math.round(((t.ended || now) - t.started) / 1000)), steps: [], latest: '', changes: 0, from: '',
  };
  if (full) Object.assign(item, { instructions: '', result: clip(t.result, MAX_RESULT), error: t.error || '' });
  // 跟那台的連線斷了：工作照樣在那台跑，連線會自己接回來，結果之後補送。
  if (t.status === 'running' && !online) { item.waiting = WAITING_TEXT; item.statusText = WAITING_TEXT; }
  return item;
}

// 進行中的在最上面；同一組裡新的在前。
const order = (a, b) => (a.status === 'running') !== (b.status === 'running') ? (a.status === 'running' ? -1 : 1) : b.started - a.started;

export function taskBoard({ tasks, peer = () => null, now = Date.now, name = '' }) {
  const list = () => {
    const at = now();
    const p = peer();
    const items = tasks.list.map((t) => localItem(t, at, false));
    if (p) for (const t of p.state.sent.slice(-10)) items.push(peerItem(t, p.o.peerName, at, false, p.online()));
    items.sort(order);
    return { computer: name, now: at, running: items.filter((x) => x.status === 'running').length, peer: p ? { name: p.o.peerName, online: p.online() } : null, tasks: items };
  };
  const detail = (key) => {
    const at = now();
    const m = /^([tp])(\d{1,9})$/.exec(String(key || ''));
    if (!m) return null;
    if (m[1] === 't') { const t = tasks.get(Number(m[2])); return t ? localItem(t, at, true) : null; }
    const p = peer();
    const t = p?.sentTask(Number(m[2]));
    return t ? peerItem(t, p.o.peerName, at, true, p.online()) : null;
  };
  // 給 phone.mjs 的 routes 用：回傳 { code, body }，不是這裡的路徑就回 null。
  const routes = (method, p) => {
    if (method !== 'GET') return null;
    if (p === '/phone/tasks') return { code: 200, body: list() };
    if (p.startsWith('/phone/tasks/')) {
      const d = detail(decodeURIComponent(p.slice(13)));
      return d ? { code: 200, body: { computer: name, now: now(), task: d } } : { code: 404, body: { error: '找不到這件工作，可能已經太舊被清掉了' } };
    }
    return null;
  };
  return { list, detail, routes };
}

// 有變化就推給手機：工作開始、結束、取消、多做了一步、另一台回報結果。兩秒內的變化合成一次。
export function watchTasks({ board, phone, tasks, peer = () => null, wait = 2000 }) {
  let timer = null, last = '';
  const push = () => {
    timer = null;
    if (!phone.live?.size) return;
    const l = board.list();
    const sig = JSON.stringify(l.tasks.map((x) => [x.key, x.status, x.state || '', x.waiting || '', x.steps.length && x.steps[x.steps.length - 1].at]).concat([l.peer?.online]));
    if (sig === last) return;
    last = sig;
    phone.broadcast({ type: 'tasks', ...l });
  };
  const soon = () => { if (!timer) { timer = setTimeout(push, wait); timer.unref?.(); } };
  tasks.on('change', soon);
  tasks.on('finished', soon);
  tasks.on('step', soon);
  const p = peer();
  p?.on?.('result', soon);
  // 手機剛連上時 last 可能已經是最新的，App 連上後自己會 GET 一次，不靠這裡。
  return { soon, stop: () => clearTimeout(timer) };
}
