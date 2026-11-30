// 對話紀錄：每一輪對話記一筆（你說了什麼、他回了什麼、用了哪些工具），一天一個檔。
// 用途：重啟之後接得上先前的話題，以及回答「昨天我們做了什麼」。只存在這台電腦。
import fs from 'node:fs';
import path from 'node:path';

const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const hm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
const flat = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

export class Journal {
  constructor(dir, keepDays = 60) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.prune(keepDays);
  }

  prune(keepDays) {
    const cutoff = day(new Date(Date.now() - keepDays * 86400000));
    for (const f of fs.readdirSync(this.dir)) {
      if (/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f) && f.slice(0, 10) < cutoff) { try { fs.unlinkSync(path.join(this.dir, f)); } catch {} }
    }
  }

  add({ user, reply, tools = [], note }) {
    const now = new Date();
    const row = { at: now.toISOString(), time: hm(now), user: flat(user, 600), reply: flat(reply, 900), tools: [...new Set(tools)], ...(note ? { note } : {}) };
    fs.appendFileSync(path.join(this.dir, day(now) + '.jsonl'), JSON.stringify(row) + '\n', 'utf8');
  }

  files() {
    return fs.readdirSync(this.dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  }

  read(file) {
    const rows = [];
    for (const line of fs.readFileSync(path.join(this.dir, file), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { rows.push({ day: file.slice(0, 10), ...JSON.parse(line) }); } catch {}
    }
    return rows;
  }

  // 最近 n 輪（跨天），由舊到新。
  recent(n = 12) {
    const rows = [];
    for (const f of this.files().reverse()) {
      rows.unshift(...this.read(f));
      if (rows.length >= n) break;
    }
    return rows.slice(-n);
  }

  // 找最近 days 天內提到某些字的對話，最多 limit 筆。query 空白就列出那幾天全部。
  search(query, days = 14, limit = 20) {
    const words = flat(query, 200).toLowerCase().split(' ').filter(Boolean);
    const cutoff = day(new Date(Date.now() - days * 86400000));
    const hits = [];
    for (const f of this.files().reverse()) {
      if (f.slice(0, 10) < cutoff) break;
      for (const r of this.read(f).reverse()) {
        const hay = (r.user + ' ' + r.reply + ' ' + (r.note || '')).toLowerCase();
        if (words.every((w) => hay.includes(w))) hits.push(r);
        if (hits.length >= limit) return hits.reverse();
      }
    }
    return hits.reverse();
  }

  static format(rows) {
    return rows.map((r) => `[${r.day} ${r.time}] ${r.note ? '（' + r.note + '）' : ''}使用者：${r.user || '—'}\n  Jarvis：${r.reply || '—'}${r.tools?.length ? '（用了 ' + r.tools.join('、') + '）' : ''}`).join('\n');
  }
}
