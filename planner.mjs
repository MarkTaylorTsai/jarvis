// 提醒與待辦。提醒到時間會由 Jarvis 主動開口；待辦是一張可以勾掉的清單。都存在使用者自己的資料夾。
import fs from 'node:fs';
import path from 'node:path';

const REPEATS = ['none', 'daily', 'weekdays', 'weekly'];

// 提醒和待辦的文字之後會被唸出來、也會放進大腦的背景資料，所以壓成一行、限制長度。
const tidy = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);

function nextTime(at, repeat) {
  const d = new Date(at);
  do {
    d.setDate(d.getDate() + (repeat === 'weekly' ? 7 : 1));
  } while (repeat === 'weekdays' && (d.getDay() === 0 || d.getDay() === 6));
  return d.getTime();
}

// 接受 "2026-12-01 15:30"、"15:30"（今天，已過就算明天）、ISO 字串。回傳毫秒，讀不懂回傳 NaN。
export function parseWhen(text, now = Date.now()) {
  const s = String(text || '').trim();
  let m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m) {
    const d = new Date(now);
    d.setHours(Number(m[1]), Number(m[2]), 0, 0);
    if (d.getTime() <= now) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0)).getTime();
  return new Date(s).getTime();
}

export class Planner {
  constructor(dir, onDue) {
    this.file = path.join(dir, 'planner.json');
    fs.mkdirSync(dir, { recursive: true });
    this.onDue = onDue;
    this.timer = null;
    this.data = { nextId: 1, reminders: [], pending: [], todos: [] };
    try { this.data = { ...this.data, ...JSON.parse(fs.readFileSync(this.file, 'utf8')) }; } catch {}
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  // ── 提醒 ──
  addReminder({ text, at, repeat = 'none' }) {
    if (!tidy(text)) throw new Error('提醒要有內容');
    if (!Number.isFinite(at)) throw new Error('看不懂提醒的時間');
    if (!REPEATS.includes(repeat)) repeat = 'none';
    if (repeat === 'none' && at < Date.now() - 60000) throw new Error('這個時間已經過了');
    const r = { id: this.data.nextId++, text: tidy(text), at, repeat };
    this.data.reminders.push(r);
    this.save();
    return r;
  }

  reminders() { return [...this.data.reminders].sort((a, b) => a.at - b.at); }

  cancelReminder(id) {
    const n = this.data.reminders.length;
    this.data.reminders = this.data.reminders.filter((r) => r.id !== Number(id));
    this.save();
    return this.data.reminders.length < n;
  }

  // 把到期的提醒交出去：一次性的移出排程，重複的排到下一次。
  // 交出去的先記在 pending（存檔），等外面呼叫 ack(id) 表示真的唸過了才劃掉；
  // 還沒唸就當機或關掉的話，下次啟動會補唸。
  tick(now = Date.now()) {
    const due = this.data.reminders.filter((r) => r.at <= now);
    if (!due.length) return [];
    for (const r of due) {
      if (r.repeat === 'none') this.data.reminders = this.data.reminders.filter((x) => x.id !== r.id);
      else { let t = r.at; while (t <= now) t = nextTime(t, r.repeat); this.data.reminders.find((x) => x.id === r.id).at = t; }
      if (!this.data.pending.some((x) => x.id === r.id)) this.data.pending.push({ id: r.id, text: r.text, at: r.at });
    }
    this.save();
    for (const r of due) { try { this.onDue?.({ ...r, late: now - r.at > 120000 }); } catch {} }
    return due;
  }

  ack(id) {
    const n = this.data.pending.length;
    this.data.pending = this.data.pending.filter((x) => x.id !== Number(id));
    if (this.data.pending.length < n) this.save();
  }

  start() {
    // 上次交出去但沒唸完的，先補唸
    for (const r of this.data.pending) { try { this.onDue?.({ ...r, repeat: 'none', late: true }); } catch {} }
    this.tick();
    this.timer = setInterval(() => this.tick(), 10000);
  }

  stop() { clearInterval(this.timer); }

  // ── 待辦 ──
  // 一項待辦：{ id, text, added, done, source（從哪裡交代的：voice／phone／line／…）, notes: [{ at, by, text }],
  //   task: { id, started, title }（派去做的背景工作；背景工作編號重開會重算，所以連開始時間一起記）, doneWhy }
  addTodo(text, o = {}) {
    if (!tidy(text)) throw new Error('待辦要有內容');
    const t = { id: this.data.nextId++, text: tidy(text), added: Date.now(), done: null };
    if (o.source) t.source = tidy(o.source).slice(0, 20);
    this.data.todos.push(t);
    this.save();
    return t;
  }

  todos(includeDone = false) { return this.data.todos.filter((t) => includeDone || !t.done); }
  todo(id) { return this.data.todos.find((x) => x.id === Number(id)) || null; }

  completeTodo(id, why = '') {
    const t = this.data.todos.find((x) => x.id === Number(id) && !x.done);
    if (!t) return null;
    t.done = Date.now();
    if (why) t.doneWhy = tidy(why);
    // 完成超過 30 天的清掉
    this.data.todos = this.data.todos.filter((x) => !x.done || Date.now() - x.done < 30 * 86400000);
    this.save();
    return t;
  }

  reopenTodo(id) {
    const t = this.todo(id);
    if (!t || !t.done) return null;
    t.done = null;
    delete t.doneWhy;
    this.save();
    return t;
  }

  // 改內容、加一句進度備註、連上派去做的背景工作。沒有這一項回傳 null。
  updateTodo(id, { text, note, by = 'jarvis', task } = {}) {
    const t = this.todo(id);
    if (!t) return null;
    if (text !== undefined) {
      if (!tidy(text)) throw new Error('待辦要有內容');
      if (tidy(text) !== t.text) { (t.notes ||= []).push({ at: Date.now(), by: 'jarvis', text: '內容改過，原本是：' + t.text }); t.text = tidy(text); }
    }
    if (note && tidy(note)) (t.notes ||= []).push({ at: Date.now(), by, text: String(note).replace(/\s+/g, ' ').trim().slice(0, 500) });
    if (task) t.task = { id: task.id, started: task.started || 0, title: tidy(task.title).slice(0, 40) };
    if (t.notes?.length > 30) t.notes = t.notes.slice(-30);
    this.save();
    return t;
  }

  // 每日待辦追蹤最近一次的編號對照（「第 2 項」是哪一項），由 todo-followup.mjs 寫進來。
  setFollowup(f) { this.data.followup = f; this.save(); }
  followup() { return this.data.followup || null; }
}

export function formatWhen(ms) {
  const d = new Date(ms);
  const week = '日一二三四五六'[d.getDay()];
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}（週${week}）${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
