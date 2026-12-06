// 使用者從 LINE 傳來的檔案（PDF、Word、Excel、文字檔…）：存到本機，整理成大腦看得懂的樣子。
// PDF 小的直接當成「文件」附在訊息裡（Claude 原生讀 PDF，看得到文字也看得到圖表）；
// 太大或頁數太多就只附本機路徑和抽得出來的一點文字，請大腦自己用 Read 工具分段讀。
// 其他文件抽出文字附上（太長只附開頭），同時附上路徑。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const MAX_FILE_BYTES = 30e6;     // LINE 傳來的檔案最大收多少
export const INLINE_PDF_BYTES = 8e6;    // PDF 小於這個大小、頁數也不多，才直接附在訊息裡
export const INLINE_PDF_PAGES = 80;     // （Claude 一次最多看 100 頁，留一點空間）
export const INLINE_TEXT = 30000;       // 文字檔、Word、Excel 最多附多少字，其他的請大腦自己讀檔
export const SUMMARY_TEXT = 3000;       // 大 PDF 附的文字摘錄最多多少字

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.tsv', '.json', '.log', '.xml', '.html', '.htm', '.yml', '.yaml', '.ini', '.srt', '.vtt']);
const KNOWN = new Set([...TEXT_EXT, '.pdf', '.docx', '.xlsx', '.pptx']);

export function fileKind(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'docx';
  if (ext === '.xlsx') return 'xlsx';
  if (ext === '.pptx') return 'pptx';
  if (TEXT_EXT.has(ext)) return 'text';
  return 'other';
}
export const isKnownFile = (name) => KNOWN.has(path.extname(String(name || '')).toLowerCase());

// 檔名：保留原檔名，前面加上收到的時間，不會蓋掉之前的。去掉 Windows 不能用的字元和路徑。
export function safeName(name, now = new Date()) {
  let base = path.basename(String(name || 'file').replace(/\\/g, '/')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+/, '').trim() || 'file';
  if (base.length > 120) { const ext = path.extname(base).slice(0, 12); base = base.slice(0, 120 - ext.length) + ext; }
  const p = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  return `${stamp}_${base}`;
}

export function saveFile(dir, name, buf, now = new Date()) {
  fs.mkdirSync(dir, { recursive: true });
  const base = safeName(name, now), ext = path.extname(base), stem = ext ? base.slice(0, -ext.length) : base;
  let file = path.join(dir, base);
  for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${stem}-${i}${ext}`);
  fs.writeFileSync(file, buf);
  return file;
}

// ── 讀 zip（docx / xlsx / pptx 都是 zip）：只讀中央目錄，解 deflate 或沒壓縮的 ─────────
export function unzip(buf, want = () => true) {
  const out = new Map();
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('不是 zip 檔');
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count && p + 46 <= buf.length; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    p += 46 + nlen + xlen + clen;
    if (!want(name)) continue;
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    if (method === 0) out.set(name, Buffer.from(raw));
    else if (method === 8) out.set(name, zlib.inflateRawSync(raw, { maxOutputLength: 200e6 }));
  }
  return out;
}

const unxml = (s) => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');

export function docxText(buf) {
  const xml = unzip(buf, (n) => n === 'word/document.xml').get('word/document.xml')?.toString('utf8');
  if (!xml) throw new Error('找不到 Word 內文');
  return unxml(xml.replace(/<w:tab\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n').replace(/<\/w:p>/g, '\n').replace(/<\/w:tc>/g, '\t'))
    .replace(/\n{3,}/g, '\n\n').trim();
}

export function pptxText(buf) {
  const files = unzip(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  const order = [...files.keys()].sort((a, b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
  return order.map((k, i) => `【第 ${i + 1} 張投影片】\n` + unxml(files.get(k).toString('utf8').replace(/<\/a:p>/g, '\n')).trim()).join('\n\n');
}

// Excel：每個工作表一段，每列用 tab 分隔欄位。
export function xlsxText(buf) {
  const files = unzip(buf, (n) => n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml' || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
  const shared = [];
  const ss = files.get('xl/sharedStrings.xml')?.toString('utf8') || '';
  for (const m of ss.matchAll(/<si>([\s\S]*?)<\/si>/g)) shared.push(unxml([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));
  const names = [...(files.get('xl/workbook.xml')?.toString('utf8') || '').matchAll(/<sheet [^>]*name="([^"]*)"/g)].map((m) => unxml(m[1]));
  const sheets = [...files.keys()].filter((k) => k.startsWith('xl/worksheets/')).sort((a, b) => parseInt(a.match(/\d+/)[0]) - parseInt(b.match(/\d+/)[0]));
  return sheets.map((k, i) => {
    const rows = [];
    for (const r of files.get(k).toString('utf8').matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = [];
      for (const c of r[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = c[1], body = c[2] || '';
        const col = (attrs.match(/r="([A-Z]+)/) || [])[1];
        const idx = col ? [...col].reduce((s, ch) => s * 26 + ch.charCodeAt(0) - 64, 0) - 1 : cells.length;
        const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        let val = '';
        if (/t="s"/.test(attrs)) val = shared[+v] ?? '';
        else if (/t="inlineStr"/.test(attrs)) val = unxml((body.match(/<t[^>]*>([\s\S]*?)<\/t>/) || [])[1] || '');
        else if (v != null) val = unxml(v);
        while (cells.length < idx) cells.push('');
        cells[idx] = val;
      }
      if (cells.some((x) => x !== '')) rows.push(cells.join('\t'));
    }
    return `【工作表：${names[i] || i + 1}】\n` + rows.join('\n');
  }).join('\n\n');
}

// 文字檔：UTF-8（含 BOM）或 UTF-16；看起來不是 UTF-8 的話試 Big5（台灣常見的舊編碼）。
export function plainText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) return Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); } catch {}
  try { return new TextDecoder('big5').decode(buf); } catch { return buf.toString('utf8'); }
}

// ── PDF：算頁數、抽一點文字（只能抽簡單的，中文常常抽不出來，所以一定也請大腦用 Read 讀） ─────
function pdfStreams(buf) {
  const out = [];
  const s = buf.toString('latin1');
  const re = /stream\r?\n/g;
  let m;
  while ((m = re.exec(s)) && out.length < 4000) {
    const start = m.index + m[0].length;
    const end = s.indexOf('endstream', start);
    if (end < 0) break;
    const head = s.slice(Math.max(0, m.index - 300), m.index);
    if (/FlateDecode/.test(head) && !/\/(Image|XObject)\b|DCTDecode|JPXDecode/.test(head)) {
      try { out.push(zlib.inflateSync(buf.subarray(start, end), { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: 20e6 }).toString('latin1')); } catch {}
    }
    re.lastIndex = end + 9;
  }
  return { raw: s, streams: out };
}

export function pdfInfo(buf) {
  const { raw, streams } = pdfStreams(buf);
  const all = [raw, ...streams].join('\n');
  const pages = (all.match(/\/Type\s*\/Page(?![a-zA-Z])/g) || []).length;
  // 文字：BT … ET 之間的 (…) Tj / [(…)] TJ。
  const parts = [];
  let size = 0;
  for (const st of streams) {
    if (size > SUMMARY_TEXT * 2) break;
    for (const bt of st.matchAll(/BT([\s\S]*?)ET/g)) {
      const line = [...bt[1].matchAll(/\(((?:\\.|[^\\)])*)\)/g)].map((x) => x[1].replace(/\\([nrtbf()\\])/g, (_, c) => ({ n: '\n', r: '', t: '\t', b: '', f: '' })[c] ?? c)
        .replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)))).join('');
      if (line.trim()) { parts.push(line); size += line.length; }
    }
  }
  let text = parts.join('\n').replace(/[^\x20-\x7e\n\t -ÿ]/g, '').replace(/\n{3,}/g, '\n\n').trim();
  // 抽出來大多是亂碼（字型自己編碼的）就不要了，免得誤導。
  const letters = (text.match(/[A-Za-z0-9]/g) || []).length;
  if (text.length < 20 || letters / text.length < 0.5) text = '';
  return { pages, text: text.slice(0, SUMMARY_TEXT) };
}

// 把存好的檔案整理成要交給大腦的樣子：
// { name, path, kind, size, pages?, doc?: { mediaType, data }（要直接附上的 PDF）, text?（抽出的文字）, truncated?, note? }
export function prepareFile(file, buf, name) {
  const kind = fileKind(name);
  const info = { name: String(name || path.basename(file)), path: file, kind, size: buf.length };
  try {
    if (kind === 'pdf') {
      const { pages, text } = pdfInfo(buf);
      info.pages = pages || undefined;
      if (buf.length <= INLINE_PDF_BYTES && (!pages || pages <= INLINE_PDF_PAGES)) info.doc = { mediaType: 'application/pdf', data: buf.toString('base64') };
      else if (text) info.text = text;
      return info;
    }
    let text = '';
    if (kind === 'text') text = plainText(buf);
    else if (kind === 'docx') text = docxText(buf);
    else if (kind === 'xlsx') text = xlsxText(buf);
    else if (kind === 'pptx') text = pptxText(buf);
    else return info;
    text = text.replace(/\r\n/g, '\n').trim();
    if (text.length > INLINE_TEXT) { info.truncated = true; text = text.slice(0, INLINE_TEXT); }
    info.text = text;
  } catch (e) {
    info.note = '內容讀不出來（' + e.message + '）';
  }
  return info;
}

const sizeText = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB');

// 每個檔案在訊息裡的那一段文字說明（附了 PDF 的，PDF 本身另外當文件附上）。
export function describeFile(f) {
  const head = `檔案「${f.name}」（${sizeText(f.size)}${f.pages ? `，約 ${f.pages} 頁` : ''}），存在 ${f.path}`;
  if (f.doc) return `${head}。PDF 內容附在這則訊息裡。`;
  if (f.kind === 'pdf') {
    return `${head}。這個 PDF 太大，沒有直接附上：請用 Read 工具讀這個路徑，用 pages 參數分段讀（例如 "1-10"，一次最多 20 頁），先看前面幾頁抓重點。` +
      (f.text ? `\n下面是系統從 PDF 抽出的開頭文字（可能不完整、有缺字），只供參考：\n<<<\n${f.text}\n>>>` : '');
  }
  if (f.text) {
    return `${head}。${f.truncated ? `內容很長，下面只附前 ${INLINE_TEXT} 字，其他的請用 Read 工具讀檔` : '內容如下'}：\n<<<\n${f.text}\n>>>`;
  }
  if (f.note) return `${head}。${f.note}，需要的話請用工具自己讀。`;
  return `${head}。這種檔案系統沒有自動讀內容，需要的話用工具讀（例如 PowerShell）。`;
}
