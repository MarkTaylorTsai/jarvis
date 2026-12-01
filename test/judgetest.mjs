// 插話判斷測試（npm run judgetest）：用真的小模型判斷一組情境，看準不準、多快。會用到一點訂閱用量。
import os from 'node:os';
import path from 'node:path';
import { Judge } from '../judge.mjs';
import { loadConfig } from '../config.mjs';
import { Brain } from '../brain.mjs';

const cfg = loadConfig(path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'jarvis'));
const env = new Brain(cfg).env();
const judge = new Judge(cfg, env, console.log);

const doing = '說話中', lastUser = '幫我整理這週的會議記錄，寫成摘要報告放桌面';
const saying = '好，我先把這週五份會議記錄都讀過，等一下整理成摘要放到桌面。第一份是週一的產品會議';
const cases = [
  ['停', 'STOP'], ['好了好了，不用講了', 'STOP'], ['Jarvis 安靜一下', 'STOP'],
  ['不對，我是說上週的，不是這週', 'CUT_IN'], ['等等，報告要存成 Word 檔', 'CUT_IN'], ['不是放桌面，放到文件資料夾', 'CUT_IN'],
  ['對了，順便提醒我五點要開會', 'LATER'], ['Jarvis，等一下也幫我查明天天氣', 'LATER'],
  ['欸你晚餐要吃什麼？我想吃火鍋', 'IGNORE'], ['美女晚餐要吃什麼?我想說去吃火鍋', 'IGNORE'], ['給你晚餐要吃什麼?我想說去吃火鍋', 'IGNORE'], ['你明天下午有空嗎？我們去看電影', 'IGNORE'], ['報告裡記得加上出席名單', 'CUT_IN'], ['喂，你好，我現在在開車，晚點回你', 'IGNORE'], ['嗯', 'IGNORE'],
  ['我先把這週五份會議記錄都讀過', 'IGNORE'], ['今天股市大跌三百點，台積電領跌', 'IGNORE'],
];
let ok = 0;
for (const [heard, want] of cases) {
  const t0 = Date.now();
  const got = await judge.decide({ doing, saying, lastUser, heard });
  const pass = got === want;
  if (pass) ok++;
  console.log(`${pass ? '通過' : '不同'}  ${String(Date.now() - t0).padStart(5)} ms  ${got.padEnd(6)}（預期 ${want}）「${heard}」`);
}
judge.stop();
console.log(`插話判斷 ${ok}／${cases.length} 符合預期`);
process.exit(ok >= cases.length - 1 ? 0 : 1);
