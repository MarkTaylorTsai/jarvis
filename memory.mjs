// 長期記憶：一件事一個純文字檔，放在使用者自己的資料夾（預設 %APPDATA%\jarvis\memory），可以直接打開看、改、刪。
// 每一筆有：名稱、類型、一句話摘要（每次啟動都會帶進大腦）、細節（需要時才讀）。
import fs from 'node:fs';
import path from 'node:path';

export const TYPES = {
  preference: '偏好',     // 使用者喜歡怎麼做、怎麼被稱呼、預設選項
  meaning: '用語',        // 使用者的某個說法實際上是指什麼
  procedure: '做法',      // 做某件事的步驟
  lesson: '教訓',         // 做錯過什麼、正確做法是什麼
  fact: '資料',           // 關於使用者、專案、環境的事實
};
const INDEX_LIMIT = 6000;   // 帶進大腦的目錄最多這麼多字，超過就只列最近更新的

const clean = (name) => String(name ?? '').replace(/[\\/:*?"<>|\r\n\t]/g, ' ').replace(/\s+/g, ' ').replace(/^[. ]+|[. ]+$/g, '').slice(0, 60);
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

export class Memory {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  file(name) { return path.join(this.dir, clean(name) + '.md'); }

  parse(text, file) {
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    const meta = {};
    if (m) for (const line of m[1].split(/\r?\n/)) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
    return {
      name: meta.name || path.basename(file, '.md'),
      type: TYPES[meta.type] ? meta.type : 'fact',
      summary: meta.summary || '',
      updated: meta.updated || '',
      body: (m ? m[2] : text).trim(),
      file,                                   // 實際的檔案（使用者可能手動改過檔名）
    };
  }

  all() {
    const out = [];
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.md')) continue;
      const file = path.join(this.dir, f);
      try { out.push(this.parse(fs.readFileSync(file, 'utf8'), file)); } catch {}
    }
    return out.sort((a, b) => (a.updated < b.updated ? 1 : -1));
  }

  // 名稱完全相同的那一筆（不分大小寫）。
  exact(name) {
    const want = clean(name).toLowerCase();
    if (!want) return null;
    return this.all().find((m) => m.name.toLowerCase() === want || path.basename(m.file, '.md').toLowerCase() === want) || null;
  }

  // 讀取用：找不到完全相同的，就退而求其次找名稱最接近的。只用來「讀」，刪除和覆寫不用這個。
  get(name) {
    const hit = this.exact(name);
    if (hit) return hit;
    const want = clean(name).toLowerCase();
    if (!want) return null;
    return this.all().find((m) => m.name.toLowerCase().includes(want) || want.includes(m.name.toLowerCase())) || null;
  }

  // 存一筆；同名就覆蓋（更新）。回傳 { name, created }。
  save({ name, type, summary, body }) {
    const n = clean(name);
    if (!n) throw new Error('記憶要有名稱');
    if (!oneLine(summary)) throw new Error('記憶要有一句話摘要');
    const old = this.exact(n);
    const file = old ? old.file : this.file(n);
    const text = ['---', 'name: ' + n, 'type: ' + (TYPES[type] ? type : 'fact'), 'summary: ' + oneLine(summary).slice(0, 300),
      'updated: ' + new Date().toISOString(), '---', '', String(body || '').trim(), ''].join('\n');
    fs.writeFileSync(file, text, 'utf8');
    return { name: n, created: !old };
  }

  // 只刪名稱完全相同的那一筆，回傳實際刪掉的名稱；沒有就回傳 null，並不會去猜「最接近的」。
  remove(name) {
    const hit = this.exact(name);
    if (!hit) return null;
    fs.unlinkSync(hit.file);
    return hit.name;
  }

  search(query) {
    const words = oneLine(query).toLowerCase().split(' ').filter(Boolean);
    if (!words.length) return [];
    return this.all().filter((m) => {
      const hay = (m.name + ' ' + m.summary + ' ' + m.body).toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }

  // 每次啟動帶進大腦的目錄。
  index() {
    const lines = [];
    let used = 0, skipped = 0;
    for (const m of this.all()) {
      const line = `- 〔${TYPES[m.type]}〕${m.name}：${m.summary}${m.body ? '（有細節）' : ''}`;
      if (used + line.length > INDEX_LIMIT) { skipped++; continue; }
      lines.push(line);
      used += line.length;
    }
    if (skipped) lines.push(`（另外還有 ${skipped} 筆較舊的記憶沒有列出，可用 recall 搜尋）`);
    return lines.join('\n');
  }
}
