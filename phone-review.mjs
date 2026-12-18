// 手機 App 的「待驗收」：做完、有成果要使用者看的工作，集中在一個地方。
//   來源：這台的背景工作（前台交辦、LINE 交辦、另一台派來的）、外部 agent（Astro、Claude Duet）交辦的工作。
//   只是查狀態、沒有成果的不進來（判斷不了的寧可放進來）。
//   每一件：標題、來源、完成時間、白話摘要、完整結果、產出的檔案（可預覽、下載）、網址、commit、分支。
//   狀態：待驗收（pending）、已通過（approved）、要修改（changes）、已結案（closed：被取代或不是真正的成果，不刪、只是不佔待驗收）。
//   種類：review（做完的成果，要你驗收）、decision（要你決定的事，標題以「要你決定：」開頭；留言就是你的決定，Jarvis 開工作照做）。
//   沒有實際成果的背景工作（純查詢、整理清單、查進度、轉交傳話）不進來；一件工作做完好幾件不同的事，拆成好幾件。
//   留言要修改 → 自動開一件新的背景工作接著改（帶上原本的完整結果和留言），改好後同一件多一個版本、回到待驗收。
//
// API（phone.mjs 的 routes，簽章驗過、配對過的手機才會到這裡）：
//   GET  /phone/reviews                      → { now, pending, changes, items, groups }（清單，不含完整結果；
//                                                每件多一個 group = 主題，groups 是主題資料夾的統計。舊版 App 不看 groups，照樣當平鋪清單）
//   GET  /phone/reviews/<id>                 → { now, item }（全部版本、留言、完整結果）
//                                              每個版本的網址：links = [String]（只有網址）、linkItems = [{url, label}]（見 normLink 上面的說明）
//   POST /phone/reviews/<id>/approve         → { ok, item }
//   POST /phone/reviews/approve {ids:[…]} 或 {group:"主題"} → { ok, approved:[id], skipped:[{id,title,why}], pending, changes }
//                                              （批次通過：只通過待驗收、沒在修改中的成果；「要你決定」的事一律跳過，要單獨處理）
//   POST /phone/reviews/<id>/comment {text}  → { ok, item, message }（自動派工去改）
//   GET  /phone/reviews/<id>/files/<fid>     → 檔案內容（只限這一件登記過的檔案）
//
// 本機新增（不走網路，手機和外面都碰不到）：把 JSON 放進 <dataDir>/phone/reviews-inbox/，伺服器幾秒內讀進來，
//   處理完的請求檔搬到 reviews-inbox/done/（同名加 .result.json 寫結果），不刪。伺服器沒開時，下次啟動會先讀。
//   格式：{ group: 預設主題, add: [ {key, title, group, kind, source, summary, result, instructions, files:[完整路徑], links:[網址 或 {url, label}], commits, branches} ],
//           close: [ {id 或 title, why, by} ], move: [ {id 或 title, group} ], approve: { ids:[…] } 或 { group } }
//   approve 跟手機的一次通過同一套規則（只過待驗收的成果，要你決定的跳過）。
//   group（主題）沒寫就照標題、key、來源的關鍵字自動歸類（guessGroup）；move 是把已經有的項目改放到別的主題。
//   用 scripts/review-add.mjs 放檔案並等結果。key（或去掉【…】的標題）一樣的已經有了就不重複加。
//
// 檔案安全：只有「這件工作產出、登記時就檢查過」的檔案拿得到；用編號拿，不收路徑。
// 登記和下載時都再檢查一次：實際路徑（解開捷徑後）要跟登記時一樣、不是密鑰類的檔案、不在 Jarvis 自己的資料夾（工作資料夾除外）。
// 這個檔不引用 Electron，單元測試（test/reviewtest.mjs）可以直接跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export const STATUS_TEXT = { pending: '待驗收', approved: '已通過', changes: '要修改', closed: '已結案' };
export const DECISION_PREFIX = '要你決定：';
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
// ── 網址的格式 ──
// 存檔（reviews.json 的 versions[].links）一律是 [{ url, label }]：url 是 http(s) 網址，label 是說明（沒有就空字串）。
// 給手機（GET /phone/reviews/<id>）每個版本兩個欄位：
//   links:     [String]            只有網址（舊版 App 照樣能解）
//   linkItems: [{ url, label }]    網址加說明；App 顯示 label（空的就顯示網址），點了開 url
// 收進來的可以是字串，或 { url | href | link, label | title | name | text } 物件；不是 http(s) 網址的（含以前存壞的 "[object Object]"）丟掉。
const HTTP = /^https?:\/\/\S+$/i;
export function normLink(v) {
  let url = '', label = '';
  if (typeof v === 'string') url = v;
  else if (v && typeof v === 'object') { url = v.url ?? v.href ?? v.link ?? ''; label = v.label ?? v.title ?? v.name ?? v.text ?? ''; }
  url = String(url ?? '').trim();
  if (!HTTP.test(url) || url.length > 2000) return null;
  label = one(typeof label === 'string' ? label : '', 80);
  return { url, label: label === url ? '' : label };
}
export function normLinks(list, n = 20) {
  const out = [];
  for (const v of Array.isArray(list) ? list : []) {
    const l = normLink(v);
    if (!l) continue;
    const had = out.find((x) => x.url === l.url);
    if (had) { if (!had.label && l.label) had.label = l.label; continue; }
    out.push(l);
    if (out.length >= n) break;
  }
  return out;
}
// 給手機的兩個欄位（見上面的格式說明）。讀的時候再正規化一次，舊資料怎麼存的都不會漏出物件或 "[object Object]"。
export function linkFields(list) {
  const items = normLinks(list);
  return { links: items.map((l) => l.url), linkItems: items };
}
const BAD_LINK = (v) => typeof v === 'string' && /^\[object \w+\]$/.test(v);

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

// 整理清單、查進度、轉交傳話這類工作：本身沒有成果（真正的成果在別的工作裡）。看標題就好，指示裡常會提到別的工作。
const META = /待驗收|待決定|驗收清單|決定清單整理|整理.{0,6}(清單|進度|狀況|待辦)|(清單|進度).{0,4}整理|查.{0,6}進度|進度(回報|查詢|追蹤|更新)?$|追進度|盯進度|轉交|轉達|轉告|轉給|轉傳|傳話|傳給|派工|派給|交代給|催(一下)?/;
export function looksMetaOnly(t) { return META.test(String(t.title || '')); }
const bareTitle = (s) => String(s || '').replace(/^【[^】]*】\s*/, '').replace(DECISION_PREFIX, '').replace(/[\s，。、：:（）()「」]/g, '').toLowerCase();
export const sameTitle = (a, b) => !!bareTitle(a) && bareTitle(a) === bareTitle(b);

// ── 主題（資料夾）───────────────────────────────────────────
// 每件各自一個驗收項目，主題只是把同一個專案、同一件事的項目放進同一個資料夾，手機上先看資料夾再點進去。
// 照順序比對，第一個對到的就是；比對前先拿掉「Astro：」「Claude Duet：」這類來源前綴和【…】。
export const GROUP_RULES = [
  ['宇祥水產', /宇祥|宇鮮|鈺翔|心延|yuxiang|yspfood|(^|[|\s])yx-/i],
  ['星燈紀行', /星燈|starlamp|篝|角色怪物|招式|資產包/i],
  ['口譯筆記（即時翻譯）', /口譯|即時翻譯|livetrans|翻譯引擎/i],
  ['司法徵信（台銀）', /台銀|司法徵信/],
  ['台電法律案', /台電|lawdesk|lawai|法律|法規/i],
  ['社群經營', /youtube|頻道|影片|旁白|shorts|marky|linkedin|社群|postiz|夜班|縮圖/i],
  ['Jarvis 系統', /jarvis|iphone|手機 ?app|待驗收|muse|刪檔|\bmcp\b/i],
  ['公司文件與稽核', /遠端連線|申請表|isms|稽核|資安|27001|週報|簽核/i],
  ['電腦整理與備份', /遊戲|解除安裝|釋放.{0,4}空間|備份|本機副本|local cop|downloads|下載資料夾|\.gitignore|wsl|docker|[cd] ?槽/i],
];
export const OTHER_GROUP = '其他';
const SOURCE_PREFIX = /^(?:【[^】]*】\s*|要你決定：|(?:Astro|Claude Duet|[\w .-]{1,24})：)+/i;
export function cleanGroup(g) { return one(String(g ?? '').replace(/[\r\n\t]/g, ' '), 30); }
// 從標題（和 key、摘要、來源）猜主題。標題最準，先看標題；對不到再看其他。都對不到：外部 agent 交辦的放「<來源> 交辦」，其他放「其他」。
export function guessGroup({ title = '', key = '', summary = '', source = '' } = {}) {
  const t = String(title);
  const bare = t.replace(SOURCE_PREFIX, '');
  for (const text of [bare, t, `${key} ${source}`, String(summary).slice(0, 400)]) {
    for (const [name, re] of GROUP_RULES) if (re.test(text)) return name;
  }
  if (/^(astro|claude duet)$/i.test(String(source).trim())) return `${source.trim()} 交辦`;
  return OTHER_GROUP;
}
// 模型或外部給的主題：跟已經有的資料夾名稱差不多就併進那一個，免得同一件事開兩個資料夾
export function matchGroup(g, existing = []) {
  g = cleanGroup(g);
  if (!g) return '';
  const norm = (s) => String(s).replace(/[\s（）()「」【】·・,，、:：-]/g, '').toLowerCase();
  const n = norm(g);
  for (const e of existing) { const m = norm(e); if (m && (m === n || (Math.min(m.length, n.length) >= 2 && (m.includes(n) || n.includes(m))))) return e; }
  for (const [name, re] of GROUP_RULES) if (re.test(g)) return name;
  return g;
}

// ── 摘要排版：手機上要好讀 ───────────────────────────────────
// 保留原本的換行；一長段裡夾著「1. 2. 3.」編號，就在每個編號前換行；「一、二、」大標前空一行；
// 一行裡好幾個「→」步驟又很長，就一步一行；一段超過四句的長文拆成三句一段。不用 markdown 符號。
// 只動空白和換行（外加拿掉 markdown 符號），文字內容不改。重複跑結果一樣。
export const MAX_SUMMARY = 1500;
const CN_NUM = '一二三四五六七八九十';
// 一行裡的編號：前面是開頭、空白或標點（不是數字、小數點、千分位、字母），後面不是數字（避開 11.17、5,000、v1.2）
const NUM_RE = /(?<=^|[\s。！？!?；;：:，,）)」』】])(\d{1,2})([.．、)）])(?![\d.．])/g;
const CNNUM_RE = new RegExp(`(?<=^|[\\s。！？!?；;：:，,）)」』】])([${CN_NUM}])、`, 'g');

// 找出一行裡從 1 開始、連續遞增的編號位置（至少兩個才算清單）
function numberedAt(line, re, val) {
  const hits = [...line.matchAll(re)].map((m) => ({ i: m.index, v: val(m[1]) }));
  const out = [];
  let want = 1;
  for (const h of hits) if (h.v === want) { out.push(h.i); want++; }
  return out.length >= 2 ? out : [];
}
function breakAt(line, idx, sep) {
  if (!idx.length) return [line];
  const out = [];
  let from = 0;
  for (const i of idx) { if (i > from) out.push(line.slice(from, i)); from = i; }
  out.push(line.slice(from));
  return out.map((s) => s.trim()).filter(Boolean).flatMap((s, k) => (k && sep != null ? [sep, s] : [s]));
}
const sentences = (s) => s.split(/(?<=[。！？!?])(?![」』）)])/).map((x) => x.trim()).filter(Boolean);

export function formatSummary(text, n = MAX_SUMMARY) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\t 　]/g, ' ')
    .replace(/```[a-z]*\n?/gi, '').replace(/\*\*|__|`/g, '').replace(/^ *#+ +/gm, '').replace(/^ *[-*•] +/gm, '・');
  let lines = s.split('\n').map((l) => l.replace(/ {2,}/g, ' ').trim());
  // 「一、二、」大標：前面空一行
  lines = lines.flatMap((l) => {
    const idx = numberedAt(l, CNNUM_RE, (c) => CN_NUM.indexOf(c) + 1);
    return idx.length ? breakAt(l, idx, '') : [l];
  });
  // 「1. 2. 3.」：每個編號一行（第一個前面的引言自己一行）
  lines = lines.flatMap((l) => breakAt(l, numberedAt(l, NUM_RE, Number), null));
  // 很長、又有好幾個「→」步驟的一行（不是編號項目）：一步一行
  lines = lines.flatMap((l) => {
    if (l.length < 60 || /^\d{1,2}[.．、)）]/.test(l) || (l.match(/→/g) || []).length < 2) return [l];
    const [head, ...steps] = l.split(/\s*→\s*/);
    return [head, ...steps.map((x) => '→ ' + x)];
  });
  // 一段超過四句：三句一段，段落之間空一行
  lines = lines.flatMap((l) => {
    if (/^(\d{1,2}[.．、)）]|・|→)/.test(l)) return [l];
    const ss = sentences(l);
    if (ss.length <= 4) return [l];
    const out = [];
    for (let i = 0; i < ss.length; i += 3) { if (i) out.push(''); out.push(ss.slice(i, i + 3).join('')); }
    return out;
  });
  s = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (s.length > n) {
    // 切在換行或句尾，不要切在句子中間
    const cut = s.slice(0, n);
    const at = Math.max(cut.lastIndexOf('\n'), ...[...'。！？!?'].map((c) => cut.lastIndexOf(c) + 1));
    s = (at > n * 0.6 ? cut.slice(0, at) : cut).trimEnd() + '…';
  }
  return s;
}

// 舊資料：摘要被壓成一行，但完整結果是同一段文字而且有換行 → 照結果的換行還原。對不上就回 null。
export function restoreBreaks(summary, result) {
  const a = String(summary || ''), b = String(result || '');
  if (!/\n/.test(b) || /\n/.test(a)) return null;
  let i = 0, j = 0, out = '';
  const ws = /\s/;
  while (i < a.length) {
    let sa = '', sb = '';
    while (i < a.length && ws.test(a[i])) sa += a[i++];
    while (j < b.length && ws.test(b[j])) sb += b[j++];
    if (sa || sb) out += sb.includes('\n') ? (sb.match(/\n/g).length >= 2 ? '\n\n' : '\n') : (sa ? ' ' : '');
    if (i >= a.length) break;
    if (a[i] === '…' && i === a.length - 1) { out += '…'; break; }
    if (j >= b.length || a[i] !== b[j]) return null;
    out += a[i]; i++; j++;
  }
  return out.trim();
}

// 沒有模型可用時的白話摘要：結果的前幾句（保留換行），拿掉 markdown 符號
export function plainSummary(text, n = 400) {
  const s = formatSummary(String(text || '').replace(/```[\s\S]*?```/g, ' '), 100000);
  if (!s) return '做完了，沒有附說明。';
  if (s.length <= n) return s;
  return formatSummary(s, n);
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
    // 舊資料沒有主題：照標題歸類一次（只補沒有的，不改已經有的）
    let n = 0;
    for (const x of this.items) if (!x.group) { x.group = guessGroup({ title: x.title, key: x.key, source: x.source, summary: x.versions?.at(-1)?.summary }); n++; }
    if (n) this.log(`待驗收：${n} 件舊項目補上主題`);
    // 舊摘要被壓成一行：還沒驗收、還沒結案的重新分段（只動換行和空白，內容不改）。重跑結果一樣，所以每次啟動都看一次。
    const f = this.reformat();
    if (f) { this.log(`待驗收：${f} 件舊項目的摘要重新分段`); n += f; }
    // 網址統一成 [{url,label}]；以前存壞成 "[object Object]" 的，從 reviews-inbox/done 的原始請求檔救回來，救不回就拿掉
    const L = this.repairLinks();
    if (L.changed) { this.log(`待驗收：網址整理 ${L.changed} 件（救回 ${L.recovered} 個、拿掉 ${L.dropped} 個救不回的）`); n += L.changed; }
    // 重開之前正在改的：那件背景工作已經不在了
    for (const x of this.items) if (x.fixing) {
      x.fixing = null;
      x.comments.push({ at: this.now(), by: 'jarvis', text: 'Jarvis 重新啟動過，這次修改中斷了。要改的話再留一次言。' });
      n++;
    }
    if (n) this.save();
  }
  // 回傳改了幾件。每個版本的摘要：能照完整結果的換行還原就還原，再套用分段規則。
  reformat() {
    let n = 0;
    for (const x of this.items) {
      if (x.status === 'approved' || x.status === 'closed') continue;
      let changed = false;
      for (const v of x.versions || []) {
        const old = String(v.summary ?? '');
        const next = formatSummary(restoreBreaks(old, v.result) ?? old, Math.max(MAX_SUMMARY, old.length + 50));
        if (next !== old) { v.summary = next; changed = true; }
      }
      if (changed) n++;
    }
    return n;
  }
  // 回傳 { changed: 改了幾件, recovered, dropped }。重跑結果一樣（已經是正確格式的不動）。
  repairLinks() {
    const r = { changed: 0, recovered: 0, dropped: 0 };
    let originals = null;    // 原始請求檔裡的 add（只有真的有壞資料才去讀）
    const fromInbox = (x, vi) => {
      if (!originals) {
        originals = [];
        const done = path.join(path.dirname(this.file), 'reviews-inbox', 'done');
        let names = [];
        try { names = fs.readdirSync(done).filter((n) => n.endsWith('.json') && !n.endsWith('.result.json')).sort(); } catch {}
        for (const n of names) {
          try { const q = JSON.parse(fs.readFileSync(path.join(done, n), 'utf8')); for (const a of Array.isArray(q.add) ? q.add : []) if (a && Array.isArray(a.links) && a.links.length) originals.push(a); } catch {}
        }
      }
      // 只有第一版是從請求檔來的；用 key 或標題對
      if (vi !== 0) return null;
      const hit = originals.find((a) => (x.key && a.key && String(a.key) === x.key)) || originals.find((a) => sameTitle(a.title, x.title));
      return hit ? normLinks(hit.links) : null;
    };
    for (const x of this.items) {
      let changed = false;
      (x.versions || []).forEach((v, vi) => {
        const old = Array.isArray(v.links) ? v.links : [];
        let next = normLinks(old);
        const bad = old.filter(BAD_LINK).length;
        if (bad) {
          const got = fromInbox(x, vi);
          if (got?.length) { for (const l of got) if (!next.some((y) => y.url === l.url)) next.push(l); r.recovered += got.length; }
          else r.dropped += bad;
        }
        if (JSON.stringify(next) !== JSON.stringify(old)) { v.links = next; changed = true; }
      });
      if (changed) r.changed++;
    }
    return r;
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
  groupNames() { return [...new Set(this.items.filter((x) => x.status !== 'closed').map((x) => x.group).filter(Boolean))]; }
  // 一件背景工作的主題：交辦時指定的 > 標題對得到規則 > 模型判斷（併進現有資料夾）> 來源
  groupOfTask(t, modelTopic, title = t.title) {
    if (t.topic) return matchGroup(t.topic, this.groupNames());
    const fromTitle = guessGroup({ title });
    if (fromTitle !== OTHER_GROUP) return fromTitle;
    const m = matchGroup(modelTopic, this.groupNames());
    if (m) return m;
    return guessGroup({ title, source: t.astro ? (t.client?.label || 'Astro') : '' });
  }

  // 一件背景工作的成果：檔案（工具寫過的 + 結果和指令裡提到、這次工作期間有改過的）、網址、commit、分支
  // 一個檔案能不能附上：可以就回 { file }，不行回 { why }
  fileEntry(p) {
    let real;
    try { real = fs.realpathSync(p); } catch { return { why: '檔案不在了' }; }
    const why = fileProblem(real, { protectDirs: this.o.protectDirs });
    if (why) return { why };
    const st = fs.statSync(real);
    return { file: { fid: hex(6), name: path.basename(real), path: real, size: st.size, mtime: Math.round(st.mtimeMs) } };
  }

  artifacts(t) {
    const files = [], seen = new Set();
    const add = (p, mustBeNew) => {
      if (files.length >= MAX_FILES) return;
      const { file } = this.fileEntry(p);
      if (!file) return;
      const k = file.path.toLowerCase();
      if (seen.has(k)) return;
      if (mustBeNew && file.mtime < (t.started || 0) - 60000) return;     // 只是提到、這次沒動過的舊檔不算成果
      seen.add(k);
      files.push(file);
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
    let summary = '', review = true, meta = false, parts = [], topic = '';
    try {
      const r = this.o.summarize ? await this.o.summarize(t, a, this.groupNames()) : null;
      if (r) { summary = formatSummary(r.summary); review = r.review !== false; meta = r.meta === true; parts = Array.isArray(r.parts) ? r.parts : []; topic = r.topic || ''; }
    } catch (e) { this.log('待驗收：摘要做不出來，用結果的前幾句：' + e.message); }
    // 有檔案、commit 就一定進來。
    // 整理清單、查進度、轉交傳話這類沒有成果的工作（模型或標題看得出來）不進來；純查詢要模型和規則都這樣看才不進來。
    if (!a.files.length && !a.commits.length) {
      if (meta || looksMetaOnly(t)) { this.log(`待驗收：#${t.id}「${t.title}」只是整理、查進度或轉交，沒有成果，不放進清單`); return null; }
      if (!review && looksQueryOnly(t, a)) { this.log(`待驗收：#${t.id}「${t.title}」是純查詢，不放進清單`); return null; }
    }
    if (!summary) summary = plainSummary(t.result);
    const at = this.now();
    // 一件工作做完好幾件不同的事：拆成好幾件，各自驗收。檔案照模型說的分；都沒分就每件都附。
    const split = parts.filter((p) => p && one(p.title, 80)).slice(0, 12);
    const groups = split.length >= 2
      ? split.map((p) => {
        const names = (Array.isArray(p.files) ? p.files : []).map((n) => String(n).toLowerCase());
        return { title: one(p.title, 80), summary: formatSummary(p.summary) || summary, kind: p.decision ? 'decision' : 'review', names, topic: p.topic || topic };
      })
      : [{ title: one(t.title, 80), summary, kind: 'review', names: null, topic }];
    const anyNamed = groups.some((g) => g.names?.length);
    const out = [];
    groups.forEach((g, i) => {
      const files = g.names && anyNamed ? a.files.filter((f) => g.names.includes(f.name.toLowerCase())) : a.files;
      const title = g.kind === 'decision' && !g.title.startsWith(DECISION_PREFIX) ? one(DECISION_PREFIX + g.title, 80) : g.title;
      const x = {
        id: hex(6), key: groups.length > 1 ? `task|${t.id}|${t.started || 0}|${i + 1}` : '', kind: g.kind, title, group: this.groupOfTask(t, g.topic, title), source: this.sourceOf(t),
        status: 'pending', created: at, updated: at, fixing: null, instructions: clip(t.instructions, 20000),
        versions: [this.version(1, t, g.summary, { ...a, files: files.map((f) => ({ ...f, fid: hex(6) })) })], comments: [],
      };
      this.items.push(x);
      out.push(x);
    });
    this.changed();
    for (const x of out) {
      this.log(`待驗收：新增「${x.title}」（${x.group}／${x.source}，檔案 ${x.versions[0].files.length} 個${out.length > 1 ? `，同一件工作拆成 ${out.length} 件` : ''}）`);
      try { this.o.push?.(x, 'new'); } catch {}
    }
    return out.length > 1 ? out : out[0];
  }

  // ── 本機直接新增（管理腳本、匯入）────────────────────────────
  // 回傳 { item, added, missing:[{path, why}] }。key 一樣、或標題一樣（去掉【…】、「要你決定：」）的已經有了 → 不加，回傳那一件。
  add(spec = {}, defGroup = '') {
    const kind = spec.kind === 'decision' ? 'decision' : 'review';
    let title = one(spec.title, 80);
    if (!title) throw new Error('沒有標題');
    if (kind === 'decision' && !title.startsWith(DECISION_PREFIX)) title = one(DECISION_PREFIX + title, 80);
    const key = spec.key ? one(spec.key, 160) : '';
    const dup = this.items.find((x) => (key && x.key === key) || sameTitle(x.title, title));
    if (dup) return { item: dup, added: false, missing: [] };
    const files = [], missing = [], seen = new Set();
    for (const p of (Array.isArray(spec.files) ? spec.files : []).slice(0, MAX_FILES * 2)) {
      if (files.length >= MAX_FILES) { missing.push({ path: String(p), why: '附太多檔案了' }); continue; }
      const abs = typeof p === 'string' && p.startsWith('~') ? path.join(this.o.home || os.homedir(), p.slice(2)) : String(p);
      const r = path.isAbsolute(abs) ? this.fileEntry(abs) : { why: '不是完整路徑' };
      if (!r.file) { missing.push({ path: abs, why: r.why }); continue; }
      if (seen.has(r.file.path.toLowerCase())) continue;
      seen.add(r.file.path.toLowerCase());
      files.push(r.file);
    }
    const list = (v, n) => (Array.isArray(v) ? v : []).map((s) => one(s, 300)).filter(Boolean).slice(0, n);
    const at = this.now();
    const finished = Number(spec.finished) || at;
    const result = clip(spec.result || spec.summary || '', MAX_RESULT);
    const x = {
      id: hex(6), key, kind, title, group: '', source: one(spec.source || '背景工作', 40), status: 'pending', created: at, updated: at, fixing: null,
      instructions: clip(spec.instructions || '', 20000),
      versions: [{ n: 1, taskId: Number(spec.taskId) || 0, at: finished, seconds: 0, summary: formatSummary(spec.summary) || plainSummary(result),
        result, files, links: normLinks(spec.links, 20), commits: list(spec.commits, 20), branches: list(spec.branches, 10) }],
      comments: [],
    };
    if (spec.note) x.comments.push({ at, by: 'jarvis', text: one(spec.note, 600) });
    const given = spec.group || spec.topic || defGroup;
    x.group = given ? matchGroup(given, this.groupNames()) : guessGroup({ title, key, source: x.source, summary: x.versions[0].summary });
    this.items.push(x);
    this.changed();
    this.log(`待驗收：本機新增「${x.title}」（${x.group}，檔案 ${files.length} 個${missing.length ? `，${missing.length} 個附不上` : ''}）`);
    if (spec.push) try { this.o.push?.(x, 'new'); } catch {}
    return { item: x, added: true, missing };
  }

  // 結案：不是真正的成果、或被拆開的新項目取代了。不刪，只是不再佔待驗收。
  close(idOrTitle, why = '', by = []) {
    const x = this.get(idOrTitle) || this.items.find((i) => i.title === idOrTitle) || null;
    if (!x) return { ok: false, code: 404, error: '找不到這一件' };
    if (x.fixing) return { ok: false, code: 409, error: '這件還在修改中，先不要結案' };
    if (x.status === 'closed') return { ok: true, item: x, already: true };
    x.status = 'closed';
    x.updated = this.now();
    x.closedWhy = one(why || '已結案', 300);
    if (by.length) x.replacedBy = by.slice(0, 50);
    x.comments.push({ at: x.updated, by: 'jarvis', kind: 'close', text: '已結案：' + x.closedWhy });
    this.changed();
    this.log(`待驗收：「${x.title}」結案（${x.closedWhy}）`);
    return { ok: true, item: x };
  }

  // 改放到別的主題（資料夾）。不動狀態、不動內容。
  move(idOrTitle, group) {
    const x = this.get(idOrTitle) || this.items.find((i) => i.title === idOrTitle) || null;
    if (!x) return { ok: false, code: 404, error: '找不到這一件' };
    const g = cleanGroup(group);
    if (!g) return { ok: false, code: 400, error: '沒有寫主題' };
    if (x.group === g) return { ok: true, item: x, already: true };
    const from = x.group;
    x.group = g;
    this.changed();
    this.log(`待驗收：「${x.title}」從「${from || '（沒有）'}」改放到「${g}」`);
    return { ok: true, item: x };
  }

  // 讀 reviews-inbox/ 裡的請求檔（本機的腳本放進來的）。處理完搬到 done/，結果寫在旁邊。回傳處理了幾個檔。
  importInbox() {
    const dir = path.join(path.dirname(this.file), 'reviews-inbox');
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.endsWith('.tmp')).sort(); } catch { return 0; }
    if (!names.length) return 0;
    const done = path.join(dir, 'done');
    fs.mkdirSync(done, { recursive: true });
    for (const n of names) {
      const src = path.join(dir, n);
      const res = { at: this.now(), added: [], skipped: [], closed: [], moved: [], errors: [] };
      try {
        const req = JSON.parse(fs.readFileSync(src, 'utf8'));
        const ids = [];
        for (const spec of Array.isArray(req.add) ? req.add : []) {
          try {
            const r = this.add(spec, typeof req.group === 'string' ? req.group : '');
            ids.push(r.item.id);
            (r.added ? res.added : res.skipped).push({ id: r.item.id, title: r.item.title, group: r.item.group, status: r.item.status, files: r.item.versions.at(-1).files.length, missing: r.missing });
          } catch (e) { res.errors.push(`${one(spec?.title, 40)}：${e.message}`); }
        }
        for (const c of Array.isArray(req.close) ? req.close : []) {
          const r = this.close(c.id || c.title, c.why, Array.isArray(c.by) ? c.by : c.by === 'added' ? ids : []);
          if (r.ok) res.closed.push({ id: r.item.id, title: r.item.title, already: !!r.already });
          else res.errors.push(`結案 ${c.id || c.title}：${r.error}`);
        }
        for (const mv of Array.isArray(req.move) ? req.move : []) {
          const r = this.move(mv?.id || mv?.title, mv?.group);
          if (r.ok) res.moved.push({ id: r.item.id, title: r.item.title, group: r.item.group, already: !!r.already });
          else res.errors.push(`改主題 ${mv?.id || mv?.title}：${r.error}`);
        }
        // 一次通過（跟手機的 POST /phone/reviews/approve 同一套規則）：{ ids:[…] } 或 { group }
        if (req.approve && typeof req.approve === 'object' && !Array.isArray(req.approve)) {
          const r = this.approveMany({ ids: req.approve.ids, group: req.approve.group });
          if (r.ok) { res.approved = r.approved; res.approveSkipped = r.skipped; }
          else res.errors.push('一次通過：' + r.error);
        }
      } catch (e) { res.errors.push('請求檔讀不懂：' + e.message); }
      const stamp = new Date(this.now()).toISOString().replace(/[-:]/g, '').slice(0, 15);
      const base = path.join(done, `${stamp}-${n.replace(/\.json$/, '')}`);
      try { fs.writeFileSync(base + '.result.json', JSON.stringify(res, null, 1)); } catch {}
      try { fs.renameSync(src, base + '.json'); } catch (e) { this.log('待驗收：請求檔搬不走：' + e.message); }
      this.log(`待驗收：讀進 ${n}：新增 ${res.added.length}、已經有了 ${res.skipped.length}、結案 ${res.closed.length}、改主題 ${res.moved.length}${res.approved ? '、通過 ' + res.approved.length : ''}${res.errors.length ? '、問題 ' + res.errors.length : ''}`);
    }
    return names.length;
  }
  // 開始盯 reviews-inbox/（先讀一次，之後每 ms 毫秒看一次）。回傳停止的函式。
  watchInbox(ms = 2000) {
    const tick = () => { try { this.importInbox(); } catch (e) { this.log('待驗收：讀請求檔出錯：' + e.message); } };
    tick();
    const h = setInterval(tick, ms);
    h.unref?.();
    return () => clearInterval(h);
  }

  version(n, t, summary, a) {
    return { n, taskId: t.id, at: t.ended || this.now(), seconds: Math.max(0, Math.round(((t.ended || this.now()) - t.started) / 1000)),
      summary, result: clip(t.result, MAX_RESULT), files: a.files, links: normLinks(a.links), commits: a.commits, branches: a.branches };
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
    try { const r = this.o.summarize ? await this.o.summarize(t, a) : null; if (r) summary = formatSummary(r.summary); } catch (e) { this.log('待驗收：摘要做不出來：' + e.message); }
    x.versions.push(this.version(x.versions.length + 1, t, summary || plainSummary(t.result), a));
    x.status = 'pending';
    this.changed();
    this.log(`待驗收：「${x.title}」改好了，第 ${x.versions.length} 版`);
    try { this.o.push?.(x, 'fixed'); } catch {}
    return x;
  }

  approve(id) {
    const x = this.get(id);
    const why = this.cantApprove(x);
    if (why) return { ok: false, code: x ? 409 : 404, error: why };
    this.markApproved(x);
    this.changed();
    return { ok: true, item: this.detail(x) };
  }
  cantApprove(x) {
    if (!x) return '找不到這一件，可能太舊被清掉了';
    if (x.fixing) return '這件還在照你的留言修改中，改好再驗收';
    if (x.status === 'closed') return '這件已經結案了：' + (x.closedWhy || '');
    return '';
  }
  markApproved(x, batch = 0) {
    x.status = 'approved';
    x.updated = this.now();
    x.comments.push({ at: x.updated, by: 'me', kind: 'approve', version: x.versions.length, text: batch > 1 ? `通過（一次通過 ${batch} 件）` : '通過' });
  }
  // 批次通過：{ ids } 勾選的幾件，或 { group } 整個資料夾。只通過「待驗收、沒在修改中」的成果，
  // 要你決定的事、已經通過或結案的、修改中的都跳過（各自寫原因）。每件還是各自記一筆通過，只存一次檔、只推一次。
  approveMany({ ids, group } = {}) {
    let list;
    if (Array.isArray(ids)) {
      const want = [...new Set(ids.map(String))].slice(0, 300);
      list = want.map((id) => this.get(id) || { id, missing: true });
    } else if (typeof group === 'string' && group.trim()) {
      const g = group.trim();
      list = this.items.filter((x) => x.group === g && x.status === 'pending' && !x.fixing);
      if (!list.length && !this.items.some((x) => x.group === g)) return { ok: false, code: 404, error: '找不到這個資料夾' };
    } else return { ok: false, code: 400, error: '要給 ids（勾選的項目）或 group（資料夾名稱）' };
    const approved = [], skipped = [];
    const ok = list.filter((x) => !x.missing && !this.cantApprove(x) && x.status === 'pending' && (x.kind || 'review') !== 'decision');
    for (const x of list) {
      if (ok.includes(x)) continue;
      const why = x.missing ? '找不到這一件' : this.cantApprove(x) || ((x.kind || 'review') === 'decision' ? '要你決定的事，請單獨處理' : x.status === 'approved' ? '之前就通過了' : '不是待驗收');
      skipped.push({ id: x.id, title: x.title || '', why });
    }
    for (const x of ok) { this.markApproved(x, ok.length); approved.push(x.id); }
    if (approved.length) {
      this.changed();
      this.log(`待驗收：一次通過 ${approved.length} 件${group ? `（資料夾「${group}」）` : ''}${skipped.length ? `，跳過 ${skipped.length} 件` : ''}`);
    }
    return { ok: true, approved, skipped };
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
    try { t = this.o.startFix({ title: (x.kind === 'decision' ? '照決定處理：' + x.title.replace(DECISION_PREFIX, '') : '修改：' + x.title), instructions: this.fixInstructions(x, text) }); }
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
    if (x.kind === 'decision') return [
      `「${x.title.replace(DECISION_PREFIX, '')}」這件事的決定如下，照這個決定接著處理。DGX 和資訊電腦稽核期間不碰、刪除一律不做、付款不做這些規矩照舊；碰到這些或做不到的部分，照實回報，不要硬做。`,
      `\n【決定】\n${text}`,
      `\n【這件事的背景】\n${v.summary}`,
      `\n【詳細內容】\n${clip(v.result, 30000)}`,
      (v.files || []).length ? `\n【相關檔案】\n${v.files.map((f) => `- ${f.path}`).join('\n')}` : '',
      x.instructions ? `\n【原本的工作指示】\n${clip(x.instructions, 8000)}` : '',
      '\n做完後的回報：白話講照決定做了什麼、還差什麼；有 commit 的話寫出 commit 編號。',
    ].filter(Boolean).join('\n');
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
    return { id: x.id, kind: x.kind || 'review', group: x.group || OTHER_GROUP, title: x.title, source: x.source, status: x.status, statusText: x.fixing ? '修改中' : STATUS_TEXT[x.status], fixing: !!x.fixing,
      created: x.created, updated: x.updated, finished: v.at, version: v.n, summary: v.summary, files: v.files.length,
      links: (v.links || []).length, commits: (v.commits || []).length, comments: x.comments.filter((c) => c.by === 'me' && c.kind === 'change').length };
  }
  detail(x) {
    const pubFile = (f) => ({ fid: f.fid, name: f.name, size: f.size, mime: mimeOf(f.name), ok: !fileProblem(f.path, { protectDirs: this.o.protectDirs }) });
    return { ...this.row(x), fixingTask: x.fixing || 0, closedWhy: x.closedWhy || '',
      versions: x.versions.map((v) => ({ n: v.n, taskId: v.taskId, at: v.at, seconds: v.seconds, summary: v.summary, result: v.result,
        files: v.files.map(pubFile), ...linkFields(v.links), commits: v.commits, branches: v.branches })),
      comments: x.comments.map((c) => ({ at: c.at, by: c.by, kind: c.kind || 'note', version: c.version || 0, text: c.text, taskId: c.taskId || 0 })) };
  }
  list() {
    const order = { pending: 0, changes: 1, approved: 2, closed: 3 };
    const items = this.items.map((x) => this.row(x)).sort((a, b) => ((order[a.status] ?? 4) - (order[b.status] ?? 4)) || b.updated - a.updated);
    return { now: this.now(), ...this.counts(), items, groups: this.groups(items) };
  }
  // 主題資料夾：每個資料夾裡待驗收、要修改、要你決定、已通過各幾件；有待驗收的排前面，再照最近更新。結案的不算。
  groups(rows = this.items.map((x) => this.row(x))) {
    const m = new Map();
    for (const r of rows) {
      if (r.status === 'closed') continue;
      const g = m.get(r.group) || { name: r.group, total: 0, pending: 0, changes: 0, decisions: 0, approved: 0, updated: 0 };
      g.total++;
      if (r.status === 'pending' && !r.fixing) { g.pending++; if (r.kind === 'decision') g.decisions++; }
      else if (r.status === 'changes' || r.fixing) g.changes++;
      else if (r.status === 'approved') g.approved++;
      g.updated = Math.max(g.updated, r.updated || 0);
      m.set(r.group, g);
    }
    return [...m.values()].sort((a, b) => ((b.pending + b.changes > 0) - (a.pending + a.changes > 0)) || b.updated - a.updated);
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
      if (method === 'POST' && p === '/phone/reviews/approve') {
        let b = {};
        try { b = JSON.parse(Buffer.from(body || '').toString('utf8') || '{}'); } catch { return { code: 400, body: { error: '格式不對' } }; }
        if (!b || typeof b !== 'object' || Array.isArray(b)) return { code: 400, body: { error: '格式不對' } };
        const r = this.approveMany({ ids: b.ids, group: b.group });
        return r.ok ? { code: 200, body: { ok: true, approved: r.approved, skipped: r.skipped, ...this.counts() } } : { code: r.code, body: { error: r.error } };
      }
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
export function summaryPrompt(t, a, groups = []) {
  return `下面是一件背景工作的指示和最後的結果。請用繁體中文（台灣用語）、口語白話，寫給老闆看的驗收摘要：做了什麼、現在能不能用、還差什麼（沒有就不用講）。不要貼路徑或程式碼。
摘要要分段，手機上好讀（JSON 字串裡用 \\n 換行）：
- 一段不超過三、四句；不同主題之間空一行（\\n\\n）。
- 有好幾個步驟或好幾點時，用「1. 」「2. 」「3. 」一點一行，每個編號前都換行，不要寫在同一行裡。
- 不要用 markdown 符號（星號、井號、反引號、表格、「- 」開頭的清單）。
另外判斷三件事：
1. queryOnly：是不是「純查詢」──只是查狀態、讀資料、回答問題，沒有做出任何檔案、修改、設定變更或其他成果。判斷不了就當作不是。
2. noOutcome：是不是只是整理清單、查進度、轉交傳話、派工給別人這類本身沒有成果的工作（真正的成果在別的工作裡）。判斷不了就當作不是。
3. parts：這件工作是不是同時完成了好幾件「不同」的事（不同的專案或不同的成果，不是同一件事的幾個步驟）。是的話每一件列一項：title 寫那件事本身（例如「遠端連線申請表 12/9–12/10 補簽核欄」）、summary 用同樣的口氣和分段規則寫、files 列屬於它的檔名（從上面的產出檔案裡挑）、decision 表示這件是要老闆決定的事（true/false）、topic 是它屬於哪個主題（規則同下）。只有一件事就給空陣列。
4. topic：這件工作屬於哪個主題（專案名或同一件事的名稱，十個字以內）。現有的主題：${groups.length ? groups.join('、') : '（還沒有）'}。屬於其中一個就照抄那個名稱；都不是才取一個新的簡短名稱。
只回一個 JSON：{"queryOnly": false, "noOutcome": false, "summary": "摘要", "topic": "主題", "parts": []}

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
  try {
    const j = JSON.parse(m[0]);
    const parts = (Array.isArray(j.parts) ? j.parts : []).filter((p) => p && typeof p === 'object' && p.title)
      .map((p) => ({ title: String(p.title), summary: String(p.summary || ''), files: Array.isArray(p.files) ? p.files.map(String) : [], decision: p.decision === true, topic: cleanGroup(p.topic) }));
    return { summary: String(j.summary || ''), review: j.queryOnly !== true, meta: j.noOutcome === true, parts, topic: cleanGroup(j.topic) };
  } catch { return null; }
}
