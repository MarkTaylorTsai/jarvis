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
// 另一個情境（實際發生過的）：他正在說明管理員和業務的權限，你對他說的話有反應
const perms = { lastUser: '幫我找到新增成員的頁面，我要新增管理員和業務', saying: '找到了，在左邊的使用者管理。管理員和業務都可以新增，兩種角色的權限其實差不多，都能看所有資料。' };
cases.push(
  ['好像都是全能的耶。', 'LATER', perms], ['你不是好笨嗎？對，假如是。', 'LATER', perms],
  ['不是這個，是業務的那個頁面', 'CUT_IN', perms], ['欸你晚餐要吃什麼？我想吃火鍋', 'IGNORE', perms], ['對，對。', 'IGNORE', perms],
);
let ok = 0;
for (const [heard, want, ctx] of cases) {
  const t0 = Date.now();
  const got = await judge.decide({ doing, saying, lastUser, ...(ctx || {}), heard });
  const pass = got === want;
  if (pass) ok++;
  console.log(`${pass ? '通過' : '不同'}  ${String(Date.now() - t0).padStart(5)} ms  ${got.padEnd(6)}（預期 ${want}）「${heard}」`);
}
judge.stop();
console.log(`插話判斷 ${ok}／${cases.length} 符合預期`);
process.exit(ok >= cases.length - 1 ? 0 : 1);
