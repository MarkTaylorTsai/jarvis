// 命令列跑一次專案巡檢（不用開 Jarvis），測試或手動檢查用。
//   npm run patrol                 只看、只判斷，不送訊息、不通知（紀錄照寫，標「（手動）」）
//   npm run patrol -- --send       判斷完，使用者閒置夠久就真的送出去（一樣是你一動滑鼠鍵盤就停）
//   npm run patrol -- --only 標題   只看標題含這些字的對話
//   npm run patrol -- --ui         只列出 Claude 桌面版左側看得到的對話
// 設定讀 Jarvis 的 config.json（patrol 那一段）；判斷用你的 Claude 訂閱。LINE 通知只有 Jarvis 本身會發，這裡不發。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config.mjs';
import { DATA_DIR } from '../datadir.mjs';
import { Memory } from '../memory.mjs';
import { claudeEnv } from '../brain.mjs';
import { Patrol, patrolConfig, runUi } from '../patrol.mjs';
import { listSessions } from '../sessions.mjs';

const HERE = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const send = args.includes('--send');
const only = args.includes('--only') ? args.slice(args.indexOf('--only') + 1).filter((a) => !a.startsWith('--')) : [];

if (args.includes('--ui')) {
  console.log(JSON.stringify(await runUi(HERE, ['list']), null, 1));
  process.exit(0);
}

const cfg = loadConfig(process.env.JARVIS_DATA_DIR || DATA_DIR);
const c = patrolConfig(cfg);
const memory = new Memory(path.join(process.env.JARVIS_DATA_DIR || DATA_DIR, 'memory'));
const patrol = new Patrol({
  cfg: () => ({ ...cfg, patrol: { ...cfg.patrol, enabled: true } }),
  dir: process.env.JARVIS_DATA_DIR || DATA_DIR, here: HERE, env: claudeEnv(), cwd: cfg.cwd,
  log: (s) => console.log(s),
  list: (o) => listSessions(o).filter((s) => !only.length || only.some((k) => s.title.includes(k))),
  host: {
    rules: () => memory.index(),
    notify: (text) => console.log('\n［會通知使用者］\n' + text),
    canAct: () => {
      if (!send) return '只看不送（要送加 --send）';
      return '';   // 送之前再用 idle 檢查（下面包一層）
    },
  },
});
if (send) {
  const base = patrol.ui;
  patrol.ui = async (a) => {
    const r = await runUi(HERE, ['idle']);
    if (r.locked) return { ok: false, error: '電腦鎖定中' };
    if ((r.idleSeconds || 0) < c.idleMinutes * 60) return { ok: false, user: true, error: `使用者 ${r.idleSeconds} 秒前有動，先不送` };
    return base(a);
  };
}
console.log(`巡檢：${send ? '會送訊息' : '只看不送'}，判斷用 ${c.model}，紀錄放 ${patrol.logDir}`);
const r = await patrol.run({ manual: true, dryRun: !send });
for (const row of r.rows) console.log(`- ${row.title}｜${row.kind}｜${row.note || ''}${row.message ? '｜要送：' + row.message : ''}${row.question ? '｜問：' + row.question : ''}${row.sent ? '｜送出結果：' + JSON.stringify(row.sent) : ''}`);
if (r.errors.length) console.log('問題：' + r.errors.join('；'));
process.exit(r.errors.length ? 1 : 0);
