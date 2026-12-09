// 文字訊息自動分段：LINE、手機 Jarvis App 文字、系統通知、背景工作結果送出前的保底。
// 手機和 LINE 不支援 markdown，只能靠換行和空行分段。模型忘了分段時，這裡幫它補上；
// 已經分好段的不動。語音朗讀的路徑不要用這個（唸出來不需要換行）。
//
// 規則：
// - 已經有合理換行的不動：只處理單一行超過 LONG 字的段落（列舉例外，見下）。
// - 同一行裡出現「1. …2. …」（從 1 開始連號、至少兩點）就一點一行列出，不管長短。
// - 太長的一行：在。！？（和後面接空白的 . ! ?）後面斷句，大約每兩到三句空一行；
//   句首是「另外」「還有」「此外」「最後」「其次」這類轉折，或「第一，」「第二，」這類列舉時，從那裡另起一段。
// - 網址、email、檔案路徑、`程式碼`、``` 程式碼區塊 ``` 整段保護起來不切；小數點、版本號、縮寫（e.g.、Mr.）不算句尾。
// - 結果再跑一次不會變（idempotent），所以多層呼叫也沒關係。

export const LONG = 120;          // 一行超過這麼多字才自己斷段
const PARA_MIN = 60;              // 一段至少兩句而且超過這麼多字就收段
const PARA_MAX_SENTENCES = 3;     // 一段最多幾句

const A = '\uE000', B = '\uE001';   // 保護區的佔位符（私用區字元，不會出現在正常文字裡）
const PROTECT = new RegExp([
  String.raw`https?:\/\/[^\s<>"'「」『』（）【】，。！？、；]+`,              // 網址（? ! . 都在裡面也不切）
  String.raw`www\.[^\s<>"'「」『』（）【】，。！？、；]+`,
  String.raw`[\w.+-]+@[\w-]+(?:\.[\w-]+)+`,                                // email
  String.raw`\x60[^\x60\n]+\x60`,                                          // `行內程式碼`
  String.raw`[A-Za-z]:\\[^\s「」『』（）【】，。！？、；]+`,                    // C:\Users\...
  String.raw`(?:~|\.{1,2})?\/[^\s\/，。！？、；：「」『』（）【】]+(?:\/[^\s\/，。！？、；：「」『』（）【】]*)+`,   // /Users/apple/報告/x.txt、~/a/b
  String.raw`[\w-]+(?:\.[\w-]+)+\.[A-Za-z0-9]{1,8}\b`,                      // report.v2.final.pdf
].join('|'), 'g');

const ABBR = /(?:^|[^A-Za-z])(?:e\.g|i\.e|etc|vs|Mr|Mrs|Ms|Dr|St|No|Inc|Ltd|Co|Jr|Sr|U\.S|a\.m|p\.m|approx|[A-Za-z])$/;
const TRANSITION = /^(?:另外|還有|此外|最後|其次|再來|接下來|總之|補充)/;
const ORDINAL = /^第[一二三四五六七八九十][，,、：:\s]/;
// 列舉記號：行首或前面是標點、空白；數字後面是 . 或 、 或 ），而且後面不是數字（1.5 不算）。
const NUM_MARK = /(^|[\s。！？!?；;：:，,）)])(\d{1,2})(?:[.．](?!\d)|、|[)）])\s*(?=\S)/g;

function protect(text) {
  const saved = [];
  const masked = text.replace(PROTECT, (m) => {
    // 網址尾巴的英文句點、逗號不算網址的一部分
    const tail = /^(?:https?:|www\.)/.test(m) ? (m.match(/[.,!?:;)]+$/) || [''])[0] : '';
    const core = tail ? m.slice(0, -tail.length) : m;
    saved.push(core);
    return A + String.fromCharCode(0xE100 + saved.length - 1) + B + tail;
  });
  return { masked, restore: (s) => s.replace(new RegExp(A + '([\\uE100-\\uF8FF])' + B, 'g'), (_, k) => saved[k.charCodeAt(0) - 0xE100]) };
}

// 把一行切成句子：句尾標點（含後面的收尾引號、括號）留在句子裡。
export function sentences(line) {
  const out = [];
  let cur = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    cur += ch;
    let end = false;
    if ('。！？'.includes(ch)) end = true;
    else if ('.!?'.includes(ch)) {
      const next = line[i + 1];
      const before = cur.slice(0, -1);
      // 英文句尾：後面是空白或行尾，而且前面不是數字（列舉、1. 開頭）或縮寫
      end = (next === undefined || /\s/.test(next)) && (ch !== '.' || (!/\d$/.test(before) && !ABBR.test(before) && !/\.\.$/.test(before)));
    }
    if (!end) continue;
    while (i + 1 < line.length && /[」』）)"'”’】]/.test(line[i + 1])) cur += line[++i];
    while (i + 1 < line.length && /[。！？!?]/.test(line[i + 1])) cur += line[++i];
    out.push(cur.trim());
    cur = '';
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter(Boolean);
}

// 同一行裡的「1. … 2. … 3. …」：從 1 開始連號、至少兩點才算，回傳切開的位置。
function listCuts(line) {
  const marks = [];
  for (const m of line.matchAll(NUM_MARK)) marks.push({ at: m.index + m[1].length, n: Number(m[2]) });
  let best = [];
  for (let s = 0; s < marks.length; s++) {
    if (marks[s].n !== 1) continue;
    const seq = [marks[s]];
    for (let k = s + 1; k < marks.length; k++) if (marks[k].n === seq[seq.length - 1].n + 1) seq.push(marks[k]);
    if (seq.length > best.length) best = seq;
  }
  return best.length >= 2 ? best.map((m) => m.at) : [];
}

// 長段落：照句子分組，轉折、列舉的句子另起一段。
function splitLong(line) {
  const ss = sentences(line);
  if (ss.length < 2) return line;
  const paras = [];
  let cur = [];
  const flush = () => { if (cur.length) paras.push(cur.join('')); cur = []; };
  for (const s of ss) {
    if (cur.length && (TRANSITION.test(s) || ORDINAL.test(s))) flush();
    cur.push(s);
    const len = cur.join('').length;
    if (cur.length >= PARA_MAX_SENTENCES || (cur.length >= 2 && len >= PARA_MIN)) flush();
  }
  flush();
  return paras.join('\n\n');
}

function formatLine(line) {
  if (/^\s*\d{1,2}(?:[.．、)）])\s*\S/.test(line) && listCuts(line).length < 2) return line;  // 已經是一點一行的列舉，不動
  const cuts = listCuts(line);
  if (cuts.length) {
    const head = line.slice(0, cuts[0]).trim();
    const items = cuts.map((c, i) => line.slice(c, cuts[i + 1] ?? line.length).trim());
    // 最後一點後面常接著別的話（「3. 推上去。明天再處理推播。」）：最後一點只留第一句，其他的另起一段。
    const last = sentences(items[items.length - 1]);
    let tail = '';
    if (last.length > 1) { items[items.length - 1] = last[0]; tail = last.slice(1).join(''); }
    const intro = head ? (head.length > LONG ? splitLong(head) : head) : '';
    return (intro ? intro + '\n' : '') + items.join('\n') + (tail ? '\n\n' + formatLine(tail) : '');
  }
  // 「第一，…第二，…」：至少兩點就算列舉，不管長短都分開
  const ords = sentences(line).filter((x) => ORDINAL.test(x)).length;
  if (line.length <= LONG && ords < 2) return line;
  return splitLong(line);
}

export function paragraphize(text) {
  if (text == null) return '';
  const src = String(text).replace(/\r\n?/g, '\n');
  if (!src.trim()) return src.trim();
  // ``` 程式碼區塊 ``` 整塊不動
  const blocks = src.split(/(```[\s\S]*?```)/);
  const out = blocks.map((blk) => {
    if (blk.startsWith('```')) return blk;
    const { masked, restore } = protect(blk);
    const lines = masked.split('\n').map((l) => {
      if (!l.trim() || /^(?:\t| {4})/.test(l)) return l;   // 空行、縮排的（像程式碼）不動
      return formatLine(l.trim());
    });
    return restore(lines.join('\n'));
  });
  return out.join('').replace(/\n{3,}/g, '\n\n').trim();
}
