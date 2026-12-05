// 「講完了沒」的文字判斷：靜音 2 秒後先辨識一次，句子明顯沒講完就多等一下（web/vad.js 的 Endpointer）。

// 結尾是這些詞：你多半還要接著講（語助詞、連接詞）。簡體也收，遠端辨識偶爾會吐簡體。
const TAIL = [
  '嗯', '恩', '呃', '額', '欸', '誒', 'ㄜ', '唔', '那個', '那个', '然後', '然后', '就是', '因為', '因为', '所以',
  '還有', '还有', '而且', '但是', '可是', '不過', '不过', '如果', '或是', '或者', '還是', '还是', '跟', '和', '以及',
  '的話', '的话', '比如說', '比如说', '比如', '譬如', '像是', '我想', '我覺得', '我觉得', '就', '然後就', '那就是', '接著', '接着',
].sort((a, b) => b.length - a.length);
// 整句只有這些：只是在想要怎麼講
const FILLER = ['嗯', '恩', '呃', '額', '欸', '誒', 'ㄜ', '唔', '啊', '阿', '那個', '那个', '然後', '然后', '就是', '這個', '这个', '呢', '那'];
// 「呢」結尾大多是問句（「你在幹嘛呢」），只有接在語助詞後面（「然後呢，」「那個呢」）才算還沒講完。
const NE_AFTER = ['那個', '那个', '然後', '然后', '就是', '還有', '还有', '所以', '因為', '因为', '嗯', '呃', '那'];

const strip = (s) => s.replace(/[\s，,。.！!？?、…~～；;：:「」『』"'（）()\-—]+$/u, '');

export function looksUnfinished(raw) {
  const text = String(raw || '').trim();
  if (!text) return false;
  const core = strip(text);
  if (!core) return false;
  // 「呢」結尾：辨識出問號就是問句（「還有呢？」）；不然只有接在語助詞後面才算沒講完
  if (/[呢]$/u.test(core)) return !/[?？]$/u.test(text) && (core.length <= 1 || NE_AFTER.some((w) => core.slice(0, -1).endsWith(w)));
  // 整句只有語助詞
  let rest = core.replace(/[\s，,。.！!？?、…~～]/gu, '');
  for (let changed = true; changed && rest;) {
    changed = false;
    for (const f of FILLER) if (rest.startsWith(f)) { rest = rest.slice(f.length); changed = true; break; }
  }
  if (!rest) return true;
  if (/[，,、…；;]$|\.\.\.$/u.test(text)) return true;     // 辨識停在逗號：話還沒完
  // 連接詞結尾：就算辨識器自己補了問號（語調上揚，例如「…，然後?」）也算沒講完
  return TAIL.some((w) => core.endsWith(w));
}

// 設定檔的值換成畫面端要的毫秒數（有範圍限制，避免設成永遠聽不完）
export function endpointOptions(cfg = {}) {
  const num = (v, d, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : d));
  return {
    endSilenceMs: Math.round(num(cfg.endSilenceSeconds, 2, 0.5, 6) * 1000),
    extendMs: Math.round(num(cfg.endExtendSeconds, 1.8, 0.5, 5) * 1000),
    maxExtends: Math.round(num(cfg.endMaxExtends, 3, 0, 6)),
  };
}
