// 背景工作：比較花時間的事交給另一個 Claude Code 工作階段在背後做，Jarvis 可以繼續跟你聊天。
// 做完會發出 'finished'，主程式等 Jarvis 有空時把結果唸出來。
import { EventEmitter } from 'node:events';

export class Tasks extends EventEmitter {
  // makeWorker(task) → 一個像 Brain 的物件：start()、send(text)、interrupt()、stop()，會發出 text／done／error／closed。
  constructor({ makeWorker, max = 3, timeoutMinutes = 30, keep = 20 }) {
    super();
    this.makeWorker = makeWorker;
    this.max = max;
    this.timeout = timeoutMinutes * 60000;
    this.keep = keep;
    this.list = [];       // 由舊到新
    this.nextId = 1;
  }

  running() { return this.list.filter((t) => t.status === 'running'); }

  start(title, instructions) {
    title = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 40) || '背景工作';
    instructions = String(instructions || '').trim();
    if (!instructions) throw new Error('沒有寫要做什麼。');
    if (this.running().length >= this.max) throw new Error(`背景已經有 ${this.max} 件工作在跑，等其中一件做完，或先取消一件。`);
    const task = { id: this.nextId++, title, instructions, status: 'running', started: Date.now(), ended: 0, result: '', error: '' };
    this.list.push(task);
    while (this.list.length > this.keep) {
      const i = this.list.findIndex((t) => t.status !== 'running');
      if (i < 0) break;
      this.list.splice(i, 1);
    }
    let text = '';
    const worker = this.makeWorker(task);
    task.worker = worker;
    const finish = (status, result, error) => {
      if (task.status !== 'running') return;
      clearTimeout(task.timer);
      task.status = status;
      task.result = String(result || '').trim();
      task.error = error ? String(error) : '';
      task.ended = Date.now();
      task.worker = null;
      try { worker.stop(); } catch {}
      this.emit('finished', task);
      this.emit('change', this.running().length);
    };
    worker.on('text', (d) => { text += d; });
    worker.on('done', (r) => finish(r.ok ? 'done' : 'failed', r.result || text, r.ok ? '' : r.error));
    worker.on('error', (e) => finish('failed', text, e.message));
    worker.on('closed', () => finish('failed', text, '背景工作階段意外結束了'));
    task.timer = setTimeout(async () => {
      try { await worker.interrupt(); } catch {}
      finish('failed', text, `超過 ${Math.round(this.timeout / 60000)} 分鐘還沒做完，先停下來了`);
    }, this.timeout);
    worker.start();
    worker.send(instructions);
    this.emit('change', this.running().length);
    return task;
  }

  get(id) { return this.list.find((t) => t.id === id) || null; }

  async cancel(id) {
    const t = this.get(id);
    if (!t || t.status !== 'running') return false;
    const w = t.worker;
    clearTimeout(t.timer);
    t.status = 'cancelled';
    t.ended = Date.now();
    t.worker = null;
    try { await w?.interrupt(); } catch {}
    try { w?.stop(); } catch {}
    this.emit('change', this.running().length);
    return true;
  }

  stopAll() { for (const t of this.running()) this.cancel(t.id); }
}

const STATUS = { running: '進行中', done: '完成', failed: '沒有完成', cancelled: '已取消' };
const ago = (ms) => (ms < 60000 ? Math.round(ms / 1000) + ' 秒' : Math.round(ms / 60000) + ' 分鐘');

export function describeTask(t, now = Date.now()) {
  const time = t.status === 'running' ? '已經做了 ' + ago(now - t.started) : '花了 ' + ago(t.ended - t.started);
  return `#${t.id}「${t.title}」${STATUS[t.status]}，${time}`;
}

export function taskTools({ tool, z, tasks }) {
  const text = (s) => ({ content: [{ type: 'text', text: s }] });
  const fail = (s) => ({ content: [{ type: 'text', text: s }], isError: true });
  const opts = { alwaysLoad: true };
  return [
    tool('start_background_task',
      '把一件比較花時間的工作交給背景去做，你可以馬上回到對話。instructions 要寫完整，背景那邊看不到你們的對話：使用者要什麼、相關的偏好和記憶、要產出什麼、放在哪裡。',
      {
        title: z.string().describe('幾個字的短名稱，回報時會唸出來，例如「整理會議記錄」'),
        instructions: z.string().describe('完整的工作說明'),
      },
      async (a) => {
        try {
          const t = tasks.start(a.title, a.instructions);
          return text(`已在背景開始 #${t.id}「${t.title}」。現在用一句話告訴使用者你在背後處理、好了會主動跟他說，然後就結束這一輪，不要等它。`);
        } catch (e) { return fail(e.message); }
      }, opts),
    tool('list_background_tasks', '列出背景工作和它們的狀態。使用者問「做好了沒」「進度」時使用。', {},
      async () => text(tasks.list.length ? tasks.list.map((t) => describeTask(t)).join('\n') : '目前沒有背景工作。'), opts),
    tool('get_background_result', '讀某一件背景工作的完整結果。', { id: z.number().int() },
      async (a) => {
        const t = tasks.get(a.id);
        if (!t) return fail(`找不到背景工作 #${a.id}。`);
        return text(`${describeTask(t)}\n${t.error ? '原因：' + t.error + '\n' : ''}${t.result || '（還沒有結果）'}`);
      }, opts),
    tool('cancel_background_task', '取消一件還在進行的背景工作。', { id: z.number().int() },
      async (a) => text((await tasks.cancel(a.id)) ? `已取消 #${a.id}。` : `#${a.id} 不在進行中。`), opts),
  ];
}
