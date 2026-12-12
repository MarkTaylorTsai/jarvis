// 依設定開出大腦：預設是原本的 Claude（Brain，完全照舊）；換成其他家就用 ApiBrain；
// 有設備援模型時用 FallbackBrain 包起來：主要的這一輪什麼都還沒說就失敗（斷線、額度用完、金鑰失效、登入過期），自動換下一個重做同一句。
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { Brain, claudeEnv, addNote } from './brain.mjs';
import { ApiBrain } from './api-brain.mjs';
import { brainChain, loadKeys } from './providers.mjs';

export function chainFor(cfg, extra = {}) {
  const keys = extra.keys || (cfg.file ? loadKeys(path.dirname(cfg.file)) : {});
  return brainChain(cfg, { keys, env: extra.env || process.env });
}

export function makeOne(target, cfg, assist, opts) {
  if (target.kind === 'claude-sdk') return new Brain(target.model === cfg.model ? cfg : { ...cfg, model: target.model }, assist, opts);
  return new ApiBrain(cfg, assist, { ...opts, target });
}

// 主程式和背景工作都從這裡拿大腦。opts 跟 Brain 一樣（role、tasks、peer），另外可以給 chain（測試用）、fetch。
export function createBrain(cfg, assist = null, opts = {}) {
  const { chain, skipped } = opts.chain ? { chain: opts.chain, skipped: [] } : chainFor(cfg);
  opts.log?.(`大腦：${chain.map((t) => `${t.provider}/${t.model}`).join(' → ')}${skipped.length ? `（略過：${skipped.map((t) => t.why).join('；')}）` : ''}`);
  // 只有 Claude、沒有備援：跟原本一模一樣
  if (chain.length === 1 && chain[0].kind === 'claude-sdk' && chain[0].model === cfg.model) return new Brain(cfg, assist, opts);
  if (chain.length === 1) return makeOne(chain[0], cfg, assist, opts);
  return new FallbackBrain(chain, cfg, assist, opts);
}

// 這些屬性外面會直接設在大腦上（main.mjs、tasks 的 makeWorker），要轉給每一個成員。
const PASS = ['control', 'confirm', 'peerMeta', 'fromPeer', 'fromLine', 'fromAstro', 'astroWorkDir', 'astroPolicy', 'astroAudit', 'astroAuto', 'astroCtx'];

export class FallbackBrain extends EventEmitter {
  constructor(chain, cfg, assist, opts = {}) {
    super();
    this.chain = chain;
    this.cfg = cfg;
    this.assist = assist;
    this.opts = opts;
    this.members = [];       // 依 chain 的順序，用到才開
    this.notes = [];
    this.queue = [];
    this.cur = null;         // 這一輪：{ item, idx, said }
    this.closed = false;
    this.vals = {};
    for (const k of PASS) {
      Object.defineProperty(this, k, {
        get: () => this.vals[k],
        set: (v) => { this.vals[k] = v; for (const m of this.members) if (m) m[k] = v; },
      });
    }
  }

  env() { return claudeEnv(); }
  get busy() { return !!this.cur || this.queue.length > 0; }
  get target() { return this.chain[this.cur?.idx ?? 0]; }
  get via() { return this.target?.provider; }
  get netWait() { return this.cur ? this.members[this.cur.idx]?.netWait || null : null; }

  member(i) {
    if (this.members[i]) return this.members[i];
    const m = makeOne(this.chain[i], this.cfg, this.assist, this.opts);
    // 斷線時原地等網路回來（reconnect.mjs）只給最後一個：前面的模型快速失敗，讓備援接手。
    m.longRetry = i === this.chain.length - 1;
    for (const k of PASS) if (this.vals[k] !== undefined) m[k] = this.vals[k];
    const mine = () => this.cur && this.cur.idx === i && this.members[i] === m;
    m.on('text', (t) => { if (mine()) { this.cur.said = true; this.emit('text', t); } });
    m.on('break', () => { if (mine()) this.emit('break'); });
    m.on('tool', (n, a) => { if (mine()) { this.cur.said = true; this.emit('tool', n, a); } });
    m.on('standby', () => this.emit('standby'));
    m.on('notice', (s) => this.emit('notice', s));
    m.on('reconnecting', (w) => { if (mine()) this.emit('reconnecting', w); });
    m.on('reconnected', (w) => { if (mine()) this.emit('reconnected', w); });
    m.on('done', (r) => { if (mine()) this.finished(i, r); });
    m.on('error', (e) => { if (mine()) this.finished(i, { ok: false, login: !!e.login, error: e.message, crashed: true }); });
    m.on('closed', () => { if (this.members[i] === m) this.members[i] = null; if (mine()) this.finished(i, { ok: false, error: '大腦工作階段結束了', crashed: true }); });
    m.start();
    this.members[i] = m;
    return m;
  }

  start() { this.member(0); }

  note(text, tag) { addNote(this.notes, text, tag); }

  send(text, opts = {}) {
    this.queue.push({ text, opts, notes: this.notes.splice(0) });
    if (!this.cur) this.next();
  }

  next() {
    const item = this.queue.shift();
    if (!item || this.closed) return;
    this.interrupted = false;
    this.dispatch(item, 0);
  }

  dispatch(item, idx, why = '') {
    this.cur = { item, idx, said: false };
    let m;
    try { m = this.member(idx); }
    catch (e) { this.finished(idx, { ok: false, error: e.message, crashed: true }); return; }
    for (const n of item.notes) m.note(n?.text ?? n, n?.tag);
    if (why) m.note(why);
    m.send(item.text, item.opts);
  }

  finished(idx, r) {
    const cur = this.cur;
    if (!cur) return;
    if (r.login || (r.crashed && this.chain[idx].kind === 'claude-sdk')) this.emit('degraded', { provider: this.chain[idx].provider, login: !!r.login, error: r.error });
    const t = this.chain[idx];
    if (!r.ok && !cur.said && !this.interrupted && idx + 1 < this.chain.length) {
      const n = this.chain[idx + 1];
      this.emit('notice', `${t.provider}/${t.model} 失敗（${String(r.error || '').slice(0, 100)}），改用備援 ${n.provider}/${n.model}`);
      if (r.crashed && this.members[idx]) { try { this.members[idx].stop(); } catch {} this.members[idx] = null; }
      this.dispatch(cur.item, idx + 1, `主要模型 ${t.model} 剛才沒回應，這一句改由你（備援模型 ${n.model}）回答，你看不到之前的對話內容`);
      return;
    }
    this.cur = null;
    this.emit('done', { ...r, via: t.provider });
    if (this.queue.length) setImmediate(() => this.next());
  }

  async interrupt() {
    if (!this.cur) return;
    this.interrupted = true;
    try { await this.members[this.cur.idx]?.interrupt(); } catch {}
  }

  stop() {
    this.closed = true;
    this.queue = [];
    for (const m of this.members) { try { m?.stop(); } catch {} }
  }
}
