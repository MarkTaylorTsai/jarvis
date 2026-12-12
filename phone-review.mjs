// 手機 App 的「待驗收」：做完、有成果要使用者看的工作，集中在一個地方。
//   來源：這台的背景工作（前台交辦、LINE 交辦、另一台派來的）、外部 agent（Astro、Claude Duet）交辦的工作。
//   只是查狀態、沒有成果的不進來（判斷不了的寧可放進來）。
//   每一件：標題、來源、完成時間、白話摘要、完整結果、產出的檔案（可預覽、下載）、網址、commit、分支。
//   三個狀態：待驗收（pending）、已通過（approved）、要修改（changes）。
//   留言要修改 → 自動開一件新的背景工作接著改（帶上原本的完整結果和留言），改好後同一件多一個版本、回到待驗收。
//
// API（phone.mjs 的 routes，簽章驗過、配對過的手機才會到這裡）：
//   GET  /phone/reviews                      → { now, pending, changes, items }（清單，不含完整結果）
//   GET  /phone/reviews/<id>                 → { now, item }（全部版本、留言、完整結果）
//   POST /phone/reviews/<id>/approve         → { ok, item }
//   POST /phone/reviews/<id>/comment {text}  → { ok, item, message }（自動派工去改）
//   GET  /phone/reviews/<id>/files/<fid>     → 檔案內容（只限這一件登記過的檔案）
//
// 檔案安全：只有「這件工作產出、登記時就檢查過」的檔案拿得到；用編號拿，不收路徑。
// 登記和下載時都再檢查一次：實際路徑（解開捷徑後）要跟登記時一樣、不是密鑰類的檔案、不在 Jarvis 自己的資料夾（工作資料夾除外）。
// 這個檔不引用 Electron，單元測試（test/reviewtest.mjs）可以直接跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const STATUS_TEXT = { pending: '待驗收', approved: '已通過', changes: '要修改' };
const MAX_RESULT = 60000;            // 一個版本的完整結果最多存多少字
const MAX_FILES = 20;                // 一個版本最多附幾個檔案
const MAX_FILE = 200e6;
const KEEP = 200;                    // 最多留幾件
const KEEP_DONE_MS = 30 * 86400e3;   // 通過的留多久
const MAX_COMMENT = 4000;

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n) + '…' : s; };
const one = (s, n) => clip(String(s ?? '').replace(/\s+/g, ' ').trim(), n);
const hex = (n) => crypto.randomBytes(n).toString('hex');

// ── 檔案：哪些可以給手機看 ───────────────────────────────────
const SECRET_DIR = /^\.(ssh|aws|gnupg|secrets|azure|kube|docker|config[\\/]gcloud)$/i;
const SECRET_NAME = /\.(pem|key|p8|p12|pfx|kdbx|ppk|keystore|jks|der|crt|cer)$|^\.env|^id_(rsa|dsa|ecdsa|ed25519)|secret|credential|password|passwd|token|apikey|api[-_]key|private|金鑰|密鑰|密碼|連線資料|憑證/i;
const SKIP_DIR = /[\\/](node_modules|\.git)([\\/]|$)/i;
// Jarvis 自己的資料夾裡，只有這些工作資料夾的檔案可以給手機看
const DATA_OK = ['line-files', path.join('phone', 'files'), 'phone-files', 'astro-work', 'agent-work'];

const inside = (p, dir) => { const r = path.relative(dir, p); return !!r && !r.startsWith('..') && !path.isAbsolute(r); };
const sameOrInside = (p, dir) => path.resolve(p).toLowerCase() === path.resolve(dir).toLowerCase() || inside(p.toLowerCase(), dir.toLowerCase());

// 回傳不能給的原因（空字串 = 可以）。protectDirs：Jarvis 的資料夾（裡面只有 DATA_OK 可以）。
export function fileProblem(abs, { protectDirs = [] } = {}) {
  if (!abs || !path.isAbsolute(abs)) return '不是完整路徑';
  let real, st;
  try { real = fs.realpathSync(abs); st = fs.statSync(real); } catch { return '檔案不在了'; }
  if (!st.isFile()) return '不是檔案';
  if (st.size > MAX_FILE) return '檔案太大';
  const parts = real.split(/[\\/]+/);
  if (parts.some((x) => SECRET_DIR.test(x))) return '在放密鑰的資料夾裡';
  if (SECRET_NAME.test(path.basename(real))) return '看起來是密鑰或帳密檔';
  if (SKIP_DIR.test(real)) return '是程式套件或 git 內部檔案';
  for (const d of protectDirs) {
    if (!d) continue;
    if (sameOrInside(real, d) && !DATA_OK.some((ok) => sameOrInside(real, path.join(d, ok)))) return '是 Jarvis 自己的設定或資料';
  }
  return '';
}

// ── 從工作的結果和步驟裡找成果 ───────────────────────────────
const DELIVER = /\.(docx?|pdf|xlsx?|pptx?|png|jpe?g|gif|webp|heic|svg|md|txt|csv|html?|json|zip|mp4|mov|mp3|m4a|wav|ipa|apk|aab)$/i;
const PATH_RE = /(?:[A-Za-z]:[\\/]|~[\\/]|\/(?:Users|home|mnt|tmp)\/)[^\s"'`<>|*?\r\n，。、；：「」（）()]+?\.[A-Za-z0-9]{1,5}(?=$|[\s"'`<>|，。、；：「」（）()]|[.,;:!?](?:\s|$))/g;
const URL_RE = /https?:\/\/[^\s"'`<>，。、；「」（）()\]]+/g;

export function pathsIn(text, home = os.homedir()) {
  const out = [];
  for (const m of String(text || '').matchAll(PATH_RE)) {
    let p = m[0].replace(/[.,;:!?]+$/, '');
    if (p.startsWith('~')) p = path.join(home, p.slice(2));
    out.push(path.normalize(p));
  }
  return out;
}
export function linksIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(URL_RE)) { const u = m[0].replace(/[.,;:!?)]+$/, ''); if (!out.includes(u)) out.push(u); }
  return out.slice(0, 20);
}
// commit：說到 commit、提交、編號的那一行裡的 7～40 位十六進位（要同時有數字和字母，避免抓到日期或單字）
export function commitsIn(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!/commit|提交|版本編號|commit 編號|推上|pushed|推到/i.test(line)) continue;
    for (const m of line.matchAll(/(?<![\w/.-])([0-9a-f]{7,40})(?![\w/-])/g)) {
      const h = m[1];
      if (/[a-f]/.test(h) && /\d/.test(h) && !out.includes(h)) out.push(h);
    }
  }
  return out.slice(0, 20);
}
export function branchesIn(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/(?:branch|分支)\s*[:：]?\s*[`「"']?([A-Za-z0-9][\w./-]{1,80})/gi)) {
    const b = m[1].replace(/[.,;:]+$/, '');
    if (/^(is|was|to|the|and|of|on|in|已|是)$/i.test(b)) continue;
    if (!out.includes(b)) out.push(b);
  }
  return out.slice(0, 10);
}

// 純查詢、沒有成果的工作：不進清單。判斷不了的回 false（寧可放進來）。
const QUERY = /查(一下|看|詢)?|看(一下|看)|狀態|進度|確認(一下)?(是否|有沒有)?|列出|有沒有|多少|幾(個|件|點)|健康檢查|檢查一下|讀(一下)?|是什麼|在哪/;
const MAKE = /做|寫|改|修|加|建|產生|產出|生成|整理|設計|翻譯|草擬|擬|上傳|發布|發佈|部署|commit|推送|push|製作|畫|剪|報告|文件|簡報|表單|規格|測試|實作|開發|重構|備份|匯出|轉檔|填/i;
export function looksQueryOnly(t, artifacts) {
  if (artifacts.files.length || artifacts.commits.length) return false;
  if ((t.steps || []).some((s) => /^改 /.test(s.label || ''))) return false;
  if ((t.files || []).length) return false;
  const ask = `${t.title || ''}\n${String(t.instructions || '').slice(0, 1500)}`;
  return QUERY.test(ask) && !MAKE.test(ask);
}

// 沒有模型可用時的白話摘要：結果的前幾句，拿掉 markdown 符號
export function plainSummary(text, n = 260) {
  const s = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ').replace(/^#+\s*/gm, '').replace(/\*\*|__|`/g, '').replace(/^\s*[-*]\s+/gm, '')
    .replace(/\s+/g, ' ').trim();
  if (!s) return '做完了，沒有附說明。';
  const parts = s.split(/(?<=[。！？!?])/);
  let out = '';
  for (const p of parts) { if ((out + p).length > n && out) break; out += p; }
  return clip(out.trim(), n);
}

// ── 待驗收清單 ───────────────────────────────────────────────
export class Reviews extends EventEmitter {
  // o：{ dir（資料夾，存在 dir/phone/reviews.json）, protectDirs, now, log,
  //      summarize(task, artifacts) → Promise<{ summary, review }>（可以不給；review=false 表示純查詢不用進清單）,
  //      startFix({ title, instructions }) → task（開一件新的背景工作）, tellFix(taskId, text) → Promise<bool>（修改中途補充）,
  //      push(item)（新的一件或改好了要推播）, home }
  constructor(o) {
    super();
    this.o = o;
    this.now = o.now || Date.now;
    this.log = o.log || (() => {});
    this.file = path.join(o.dir, 'phone', 'reviews.json');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    this.fixing = new Map();           // 背景工作編號 → 驗收項目編號（只在這次執行有效）
    this.items = [];
    this.load();
  }

  load() {
    let d = {};
    try { d = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch {}
    this.items = Array.isArray(d.items) ? d.items : [];
    // 重開之前正在改的：那件背景工作已經不在了
    let n = 0;
    for (const x of this.items) if (x.fixing) {
      x.fixing = null;
      x.comments.push({ at: this.now(), by: 'jarvis', text: 'Jarvis 重新啟動過，這次修改中斷了。要改的話再留一次言。' });
      n++;
    }
    if (n) this.save();
  }
  save() {
    const t = this.now();
    this.items = this.items.filter((x) => x.status !== 'approved' || t - x.updated < KEEP_DONE_MS);
    if (this.items.length > KEEP) {
      const drop = this.items.filter((x) => x.status === 'approved').sort((a, b) => a.updated - b.updated).slice(0, this.items.length - KEEP).map((x) => x.id);
      this.items = this.items.filter((x) => !drop.includes(x.id));
    }
    try {
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ items: this.items }));
      fs.renameSync(tmp, this.file);
    } catch (e) { this.log('待驗收存不進去：' + e.message); }
  }
  changed() { this.save(); this.emit('change', this.counts()); }
  counts() { return { pending: this.items.filter((x) => x.status === 'pending' && !x.fixing).length, changes: this.items.filter((x) => x.status === 'changes' || x.fixing).length }; }

  get(id) { return this.items.find((x) => x.id === id) || null; }

  // 一件背景工作的成果：檔案（工具寫過的 + 結果和指令裡提到、這次工作期間有改過的）、網址、commit、分支
  artifacts(t) {
    const files = [], seen = new Set();
    const add = (p, mustBeNew) => {
      if (files.length >= MAX_FILES) return;
      let real;
      try { real = fs.realpathSync(p); } catch { return; }
      const k = real.toLowerCase();
      if (seen.has(k)) return;
      if (fileProblem(real, { protectDirs: this.o.protectDirs })) return;
      const st = fs.statSync(real);
      if (mustBeNew && st.mtimeMs < (t.started || 0) - 60000) return;     // 只是提到、這次沒動過的舊檔不算成果
      seen.add(k);
      files.push({ fid: hex(6), name: path.basename(real), path: real, size: st.size, mtime: Math.round(st.mtimeMs) });
    };
    const written = (t.files || []).filter((p) => typeof p === 'string');
    // 先放文件、圖片這類成果，再放程式檔
    for (const p of written.filter((p) => DELIVER.test(p))) add(p, false);
    for (const p of pathsIn(t.result, this.o.home)) add(p, true);
    for (const p of (t.commands || []).flatMap((c) => pathsIn(c, this.o.home)).filter((p) => DELIVER.test(p))) add(p, true);
    for (const p of written.filter((p) => !DELIVER.test(p))) add(p, false);
    return { files, links: linksIn(t.result), commits: commitsIn(t.result), branches: branchesIn(t.result) };
  }

  sourceOf(t) {
    if (t.reviewOf) return '修改';
    if (t.astro) return t.client?.label || 'Astro';
    if (t.peer) return `${t.peer.from || '另一台電腦'} 派來的`;
    if (t.lineTo) return 'LINE 交代的背景工作';
    return '背景工作';
  }

  // 背景工作結束時呼叫（main.mjs 接 tasks 的 'finished'）。回傳 Promise（測試用）。
  async onFinished(t) {
    const id = this.fixing.get(t.id);
    if (id) return this.fixDone(t, id);
    if (t.status !== 'done') return null;
    const a = this.artifacts(t);
    let summary = '', review = true;
    try {
      const r = this.o.summarize ? await this.o.summarize(t, a) : null;
      if (r) { summary = one(r.summary, 600); review = r.review !== false; }
    } catch (e) { this.log('待驗收：摘要做不出來，用結果的前幾句：' + e.message); }
    // 有檔案、commit 就一定進來；模型說是純查詢、規則也這樣看，才不進來
    if (!a.files.length && !a.commits.length && !review && looksQueryOnly(t, a)) { this.log(`待驗收：#${t.id}「${t.title}」是純查詢，不放進清單`); return null; }
    if (!summary) summary = plainSummary(t.result);
    const at = this.now();
    const x = {
      id: hex(6), title: one(t.title, 80), source: this.sourceOf(t), status: 'pending', created: at, updated: at, fixing: null,
      instructions: clip(t.instructions, 20000),
      versions: [this.version(1, t, summary, a)], comments: [],
    };
    this.items.push(x);
    this.changed();
    this.log(`待驗收：新增「${x.title}」（${x.source}，檔案 ${a.files.length} 個）`);
    try { this.o.push?.(x, 'new'); } catch {}
    return x;
  }

  version(n, t, summary, a) {
    return { n, taskId: t.id, at: t.ended || this.now(), seconds: Math.max(0, Math.round(((t.ended || this.now()) - t.started) / 1000)),
      summary, result: clip(t.result, MAX_RESULT), files: a.files, links: a.links, commits: a.commits, branches: a.branches };
  }

  // 修改的背景工作做完了：同一件多一個版本，回到待驗收
  async fixDone(t, id) {
    this.fixing.delete(t.id);
    const x = this.get(id);
    if (!x) return null;
    x.fixing = null;
    x.updated = this.now();
    if (t.status !== 'done') {
      x.status = 'changes';
      x.comments.push({ at: this.now(), by: 'jarvis', text: t.status === 'cancelled' ? '這次修改被取消了。要改的話再留一次言。' : `這次修改沒有做完：${one(t.error || '原因不明', 200)}。要再試就再留一次言。` });
      this.changed();
      return x;
    }
    const a = this.artifacts(t);
    // 新版本沒找到檔案時，沿用上一版的檔案（通常是改同一份）
    const prev = x.versions[x.versions.length - 1];
    if (!a.files.length && prev?.files?.length) a.files = prev.files.filter((f) => !fileProblem(f.path, { protectDirs: this.o.protectDirs })).map((f) => ({ ...f }));
    let summary = '';
    try { const r = this.o.summarize ? await this.o.summarize(t, a) : null; if (r) summary = one(r.summary, 600); } catch (e) { this.log('待驗收：摘要做不出來：' + e.message); }
    x.versions.push(this.version(x.versions.length + 1, t, summary || plainSummary(t.result), a));
    x.status = 'pending';
    this.changed();
    this.log(`待驗收：「${x.title}」改好了，第 ${x.versions.length} 版`);
    try { this.o.push?.(x, 'fixed'); } catch {}
    return x;
  }

  approve(id) {
    const x = this.get(id);
    if (!x) return { ok: false, code: 404, error: '找不到這一件，可能太舊被清掉了' };
    if (x.fixing) return { ok: false, code: 409, error: '這件還在照你的留言修改中，改好再驗收' };
    x.status = 'approved';
    x.updated = this.now();
    x.comments.push({ at: x.updated, by: 'me', kind: 'approve', version: x.versions.length, text: '通過' });
    this.changed();
    return { ok: true, item: this.detail(x) };
  }

  // 留言要修改：開一件新的背景工作去改。正在改的話，把新留言補給那件工作。
  async comment(id, text) {
    const x = this.get(id);
    text = String(text || '').trim().slice(0, MAX_COMMENT);
    if (!x) return { ok: false, code: 404, error: '找不到這一件，可能太舊被清掉了' };
    if (!text) return { ok: false, code: 400, error: '留言是空的' };
    const c = { at: this.now(), by: 'me', kind: 'change', version: x.versions.length, text };
    if (x.fixing) {
      const ok = await this.o.tellFix?.(x.fixing, `補充修改意見：\n${text}`).catch(() => false);
      if (ok) {
        x.comments.push(c);
        x.updated = this.now();
        this.changed();
        return { ok: true, item: this.detail(x), message: '已經補給正在修改的那件工作了。' };
      }
      this.fixing.delete(x.fixing);
      x.fixing = null;
    }
    if (!this.o.startFix) return { ok: false, code: 503, error: '這台電腦現在不能派背景工作' };
    let t;
    try { t = this.o.startFix({ title: '修改：' + x.title, instructions: this.fixInstructions(x, text) }); }
    catch (e) { return { ok: false, code: 409, error: '派不出去：' + e.message }; }
    t.reviewOf = x.id;
    this.fixing.set(t.id, x.id);
    x.comments.push({ ...c, taskId: t.id });
    x.fixing = t.id;
    x.status = 'changes';
    x.updated = this.now();
    this.changed();
    this.log(`待驗收：「${x.title}」收到修改意見，開了背景工作 #${t.id}`);
    return { ok: true, item: this.detail(x), message: `收到，已經開始改（背景工作 #${t.id}），改好會回到待驗收。` };
  }

  fixInstructions(x, text) {
    const v = x.versions[x.versions.length - 1];
    const old = x.comments.filter((c) => c.by === 'me' && c.kind === 'change');
    const files = (v.files || []).map((f) => `- ${f.path}`).join('\n');
    return [
      `之前做好的「${x.title}」要照下面的修改意見再改一次。前面已經做好的部分保留，只改意見提到的地方；改好後在原本的檔案或位置更新（要另存新檔的話，回報裡講新檔在哪個資料夾）。`,
      `\n【這次的修改意見】\n${text}`,
      old.length ? `\n【之前留過的修改意見（由舊到新，已經處理過的）】\n${old.map((c) => `- 第 ${c.version} 版：${c.text}`).join('\n')}` : '',
      `\n【原本的工作指示】\n${clip(x.instructions, 12000)}`,
      `\n【上一版（第 ${v.n} 版）的完整結果】\n${clip(v.result, 30000)}`,
      files ? `\n【上一版產出的檔案】\n${files}` : '',
      v.commits?.length ? `\n【上一版的 commit】${v.commits.join('、')}` : '',
      v.branches?.length ? `\n【上一版的分支】${v.branches.join('、')}` : '',
      '\n做完後的回報照平常的格式：白話講改了什麼、現在能不能用、還差什麼；有 commit 的話寫出 commit 編號。',
    ].filter(Boolean).join('\n');
  }

  // ── 給手機的資料 ──
  row(x) {
    const v = x.versions[x.versions.length - 1];
    return { id: x.id, title: x.title, source: x.source, status: x.status, statusText: x.fixing ? '修改中' : STATUS_TEXT[x.status], fixing: !!x.fixing,
      created: x.created, updated: x.updated, finished: v.at, version: v.n, summary: v.summary, files: v.files.length,
      links: v.links.length, commits: v.commits.length, comments: x.comments.filter((c) => c.by === 'me' && c.kind === 'change').length };
  }
  detail(x) {
    const pubFile = (f) => ({ fid: f.fid, name: f.name, size: f.size, mime: mimeOf(f.name), ok: !fileProblem(f.path, { protectDirs: this.o.protectDirs }) });
    return { ...this.row(x), fixingTask: x.fixing || 0,
      versions: x.versions.map((v) => ({ n: v.n, taskId: v.taskId, at: v.at, seconds: v.seconds, summary: v.summary, result: v.result,
        files: v.files.map(pubFile), links: v.links, commits: v.commits, branches: v.branches })),
      comments: x.comments.map((c) => ({ at: c.at, by: c.by, kind: c.kind || 'note', version: c.version || 0, text: c.text, taskId: c.taskId || 0 })) };
  }
  list() {
    const order = { pending: 0, changes: 1, approved: 2 };
    const items = this.items.map((x) => this.row(x)).sort((a, b) => (order[a.status] - order[b.status]) || b.updated - a.updated);
    return { now: this.now(), ...this.counts(), items };
  }

  // 下載檔案：只認這件登記過的檔案編號；實際路徑要跟登記時一樣，而且還是可以給的檔案
  fileOf(id, fid) {
    const x = this.get(id);
    if (!x) return { error: '找不到這一件', code: 404 };
    const f = x.versions.flatMap((v) => v.files).find((f) => f.fid === fid);
    if (!f) return { error: '這件沒有這個檔案', code: 404 };
    let real;
    try { real = fs.realpathSync(f.path); } catch { return { error: '檔案已經不在了', code: 404 }; }
    if (real.toLowerCase() !== f.path.toLowerCase()) return { error: '檔案的位置變了，為了安全不給', code: 403 };
    const why = fileProblem(real, { protectDirs: this.o.protectDirs });
    if (why) return { error: '這個檔案不能給：' + why, code: 403 };
    return { file: { path: real, name: f.name, mime: mimeOf(f.name), size: fs.statSync(real).size } };
  }

  routes() {
    return async (method, p, query, dev, body) => {
      if (!p.startsWith('/phone/reviews')) return null;
      if (method === 'GET' && p === '/phone/reviews') return { code: 200, body: this.list() };
      let m = /^\/phone\/reviews\/([0-9a-f]{12})$/.exec(p);
      if (method === 'GET' && m) { const x = this.get(m[1]); return x ? { code: 200, body: { now: this.now(), item: this.detail(x) } } : { code: 404, body: { error: '找不到這一件' } }; }
      m = /^\/phone\/reviews\/([0-9a-f]{12})\/files\/([0-9a-f]{12})$/.exec(p);
      if (method === 'GET' && m) { const r = this.fileOf(m[1], m[2]); return r.file ? { code: 200, file: r.file } : { code: r.code, body: { error: r.error } }; }
      m = /^\/phone\/reviews\/([0-9a-f]{12})\/(approve|comment)$/.exec(p);
      if (method === 'POST' && m) {
        let b = {};
        try { b = JSON.parse(Buffer.from(body || '').toString('utf8') || '{}'); } catch { return { code: 400, body: { error: '格式不對' } }; }
        const r = m[2] === 'approve' ? this.approve(m[1]) : await this.comment(m[1], b.text);
        return r.ok ? { code: 200, body: { ok: true, item: r.item, message: r.message || '', ...this.counts() } } : { code: r.code || 400, body: { error: r.error } };
      }
      return { code: 404, body: { error: 'not found' } };
    };
  }
}

const MIME = { '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.heic': 'image/heic', '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.json': 'application/json', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation', '.zip': 'application/zip', '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav' };
export const mimeOf = (name) => MIME[path.extname(String(name)).toLowerCase()] || (/\.(mjs|cjs|js|ts|swift|py|ps1|sh|css|yml|yaml|toml|ini|log)$/i.test(name) ? 'text/plain; charset=utf-8' : 'application/octet-stream');

// 有變化就推給手機（{ type: 'reviews', pending, changes }），App 收到就更新數字和清單
export function watchReviews({ reviews, phone }) {
  const fn = (c) => { if (phone.live?.size) phone.broadcast({ type: 'reviews', ...c }); };
  reviews.on('change', fn);
  return () => reviews.off('change', fn);
}

// 給模型做白話摘要的提示（main.mjs 用 Haiku 跑一次，沒有工具）
export function summaryPrompt(t, a) {
  return `下面是一件背景工作的指示和最後的結果。請用繁體中文（台灣用語）、口語白話，寫一段給老闆看的驗收摘要：做了什麼、現在能不能用、還差什麼（沒有就不用講）。兩到四句，不要條列、不要 markdown、不要貼路徑或程式碼。
另外判斷：這件工作是不是「純查詢」──只是查狀態、讀資料、回答問題，沒有做出任何檔案、修改、設定變更或其他成果。判斷不了就當作不是純查詢。
只回一個 JSON：{"queryOnly": true 或 false, "summary": "摘要"}

【標題】${t.title}
【指示】${clip(t.instructions, 3000)}
【產出的檔案】${a.files.map((f) => f.name).join('、') || '（沒找到）'}
【commit】${a.commits.join('、') || '（沒有）'}
【結果】
${clip(t.result, 12000)}`;
}
export function parseSummary(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return null;
  try { const j = JSON.parse(m[0]); return { summary: String(j.summary || ''), review: j.queryOnly !== true }; } catch { return null; }
}
