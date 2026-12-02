// 資料放在哪裡。
// 固定用家目錄下的 .jarvis，不用 %APPDATA%：從 Claude 桌面版（MSIX 套件）裡面啟動的程式，
// 寫到 %APPDATA% 會被轉到套件自己的沙盒，開機後在沙盒外啟動的 Jarvis 就讀不到。家目錄不會被轉。
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DATA_DIR = path.join(os.homedir(), '.jarvis');

const LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const ROAMING = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
// 以前放資料的地方：沙盒裡的、和真正的 %APPDATA%\jarvis。
const OLD_DIRS = [path.join(LOCAL, 'Packages', 'Claude_pzs8sxrjxfjjc', 'LocalCache', 'Roaming', 'jarvis'), path.join(ROAMING, 'jarvis')];

const FILES = ['config.json', 'line-tunnel.yml', 'line.json', 'planner.json', 'voiceprint.json', 'voiceprint-hint'];
const FOLDERS = ['memory', 'journal', 'observations'];
const hash = (b) => (b ? crypto.createHash('sha256').update(b).digest('hex') : '');
const read = (f) => { try { return fs.readFileSync(f); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const write = (f, buf) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + '.tmp', buf);
  fs.renameSync(f + '.tmp', f);
};

// 用舊位置的 Jarvis 還在跑嗎？（Chromium 的 lockfile 執行期間獨佔，別人打不開）
export function oldRunning(dirs = OLD_DIRS) {
  for (const d of dirs) {
    try { fs.closeSync(fs.openSync(path.join(d, 'lockfile'), 'r+')); } catch (e) { if (e.code !== 'ENOENT') return true; }
  }
  return false;
}

// 設定檔裡寫死的舊路徑改成新位置。
function relocate(buf, dir) {
  try {
    const c = JSON.parse(buf.toString('utf8').replace(/^﻿/, ''));
    const f = c.line?.cloudflaredConfig;
    if (f && /[\\/]AppData[\\/].*[\\/]jarvis[\\/][^\\/]+$/i.test(f)) c.line.cloudflaredConfig = path.join(dir, path.win32.basename(f));   // win32 的寫法兩種斜線都認得，在 Mac 上跑測試也對
    return Buffer.from(JSON.stringify(c, null, 2));
  } catch { return buf; }
}

const lines = (b) => b.toString('utf8').split('\n').filter((l) => l.trim());
const at = (l) => { try { const t = new Date(JSON.parse(l).at).getTime(); return Number.isFinite(t) ? t : 0; } catch { return 0; } };

// 兩邊都改過：紀錄取聯集，提醒和待辦取聯集，配對取聯集；其他留比較新的。
function merge(rel, a, b, aNewer) {
  if (rel.endsWith('.jsonl')) return Buffer.from([...new Set([...lines(b), ...lines(a)])].sort((x, y) => at(x) - at(y)).join('\n') + '\n');
  if (rel === 'planner.json' || rel === 'line.json') {
    const [x, y] = [JSON.parse(a), JSON.parse(b)];
    if (rel === 'line.json') return Buffer.from(JSON.stringify({ ...x, ...y, owners: [...new Set([...(x.owners || []), ...(y.owners || [])])] }, null, 2));
    const out = { ...x, ...y };
    let next = Math.max(x.nextId || 1, y.nextId || 1);
    for (const k of ['reminders', 'pending', 'todos']) {
      const same = (p, q) => p.text === q.text && p.at === q.at;
      out[k] = [...(y[k] || [])];
      for (const i of x[k] || []) if (!out[k].some((q) => same(i, q))) out[k].push(out[k].some((q) => q.id === i.id) ? { ...i, id: next++ } : i);
    }
    out.nextId = next;
    return Buffer.from(JSON.stringify(out, null, 2));
  }
  return aNewer ? a : b;
}

// 把舊位置的資料帶過來，可以重複執行：只處理上次之後變過的檔案。舊檔一律不動；被蓋掉或拿掉的先留一份在 backup。
export function migrate(log = () => {}, { dir = DATA_DIR, from = OLD_DIRS } = {}) {
  const stateFile = path.join(dir, 'migrated.json');
  let state = {};
  try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch {}
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const seen = new Set();                      // 沙盒裡面看兩個舊位置會是同一份，同樣的內容只處理一次
  let moved = 0;
  for (const src of from) {
    if (!fs.existsSync(path.join(src, 'config.json'))) continue;
    const s = (state[src] ||= {});
    const rels = new Set(Object.keys(s));
    for (const f of FILES) if (fs.existsSync(path.join(src, f))) rels.add(f);
    for (const d of FOLDERS) if (fs.existsSync(path.join(src, d))) for (const f of fs.readdirSync(path.join(src, d))) if (/\.(md|jsonl|json)$/.test(f)) rels.add(d + '/' + f);
    for (const rel of rels) {
      try {
        const [sf, df] = [path.join(src, rel), path.join(dir, rel)];
        const [a, b] = [read(sf), read(df)];
        const id = rel + hash(a);
        if (seen.has(id)) continue;
        seen.add(id);
        const prev = s[rel];
        if (prev && prev.src === hash(a)) continue;       // 舊的那邊沒再動過
        if (!a && b && prev?.dst !== hash(b)) { prev.src = ''; continue; }   // 舊的刪了、新的改過：留新的
        const keep = b && (!prev || prev.dst !== hash(b));                    // 新的那邊也改過
        let out = a && rel === 'config.json' ? relocate(a, dir) : a;
        if (out && keep) out = merge(rel, out, b, fs.statSync(sf).mtimeMs > fs.statSync(df).mtimeMs);
        const save = (tag, buf) => write(path.join(dir, 'backup', stamp, tag, rel), buf);
        if (b && hash(b) !== hash(out)) { save('new', b); }
        if (a && keep && hash(out) !== hash(a)) save('old', a);
        if (out && hash(out) !== hash(b)) write(df, out);
        if (!out && b) fs.unlinkSync(df);
        s[rel] = { src: hash(a), dst: hash(out) };
        moved++;
      } catch (e) { log('搬資料：' + rel + ' 沒搬成：' + e.message); }
    }
  }
  if (moved) { write(stateFile, JSON.stringify(state, null, 2)); log('搬資料：從舊位置帶過來 ' + moved + ' 個檔案'); }
  return moved;
}
