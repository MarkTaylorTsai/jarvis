# 待驗收（/phone/reviews）：同步到 Mac 的 Jarvis

2026-12-12 整理。Windows 這台在 5a01489、a3f5098、42dcdb8 加了「待驗收」：做完、有成果的工作自動進清單，手機上可以按通過或留言要求修改。
Mac 的 Jarvis 伺服器還沒有這個功能。

## 要不要同步

- 不同步也不會壞。手機 App 連到沒有這個功能的電腦會收到 404，App 會把那台的待驗收藏起來，不顯示錯誤（ExtrasModel.swift 的 `failed()`）。
- 不同步的影響：只有在 Mac 上做完的工作不會進待驗收（例如 Mac 上的背景工作、Windows 派給 Mac 的工作）。Windows 這台的待驗收照常看得到。
- 建議：同步。改動小（1 個新檔、3 個檔各加幾行），而且只走配對手機的簽章驗證，不會多開對外的入口。

## 先決條件（在 Mac 上先確認）

1. Mac 已經照 `docs/phone-tasks-mac.md` 和 `docs/phone-extras-mac.md` 同步過：要有 `phone-tasks.mjs`、`phone-extras.mjs`、`phone-push.mjs`，`phone.mjs` 的 routes 有帶 `body`。
2. `main.mjs` 有從 `brain.mjs` 引入 `claudeEnv`，`startPhone()` 裡有 `getApns`、`dataDir`、`tasks`（Windows 版都有；Mac 版名稱不同就照 Mac 的改）。

確認方法：在 Mac 的 Jarvis 資料夾跑 `grep -n "startExtras\|claudeEnv\|getApns" main.mjs`，三個都要找得到。

## 步驟

Mac 的 `main.mjs`、`phone.mjs` 跟 Windows 不完全一樣，這兩個檔不要整份覆蓋，照下面手動加。

### 1. 整份複製的新檔

從 Windows 的 `Repo\jarvis`（分支 feature/external-clients-mcp）複製到 Mac：

- `phone-review.mjs`
- `test/reviewtest.mjs`
- `scripts/review-add.mjs`

### 2. tasks.mjs

1. `start()` 裡建立 task 物件的那一行，最後加上 `files: [], commands: []`。
2. `worker.on('tool', …)` 那一行，在 `this.emit('step', task)` 前面加 `trackOutput(task, name, input);`。
3. 在 `const ago = …` 下面加 `trackOutput` 函式（整段照抄 Windows 版 `tasks.mjs` 的 `export function trackOutput`）。

Mac 的 `tasks.mjs` 如果跟 Windows 一樣（`git diff` 只差這幾行），也可以整份覆蓋。

### 3. phone.mjs

1. `handle()` 裡 `const extra = await this.o.routes?.(…)` 下一行加：

```js
    if (extra?.file) return this.sendLocal(extra.file, res);
```

2. 在 `download(id, req, res)` 前面加 `sendLocal(f, res)` 方法（整段照抄 Windows 版）。

### 4. main.mjs

1. import 區加：

```js
import { Reviews, watchReviews, summaryPrompt, parseSummary } from './phone-review.mjs';
import { alertAll } from './phone-push.mjs';
```

2. `let phone = null;` 附近加 `let reviews = null;`
3. `startPhone()` 前面加 `reviewSummary()` 函式（照抄 Windows 版 main.mjs 的 `async function reviewSummary`）。
   模型用 `cfg.reviewModel`，沒設定就用 `claude-haiku-5-5`。
4. `startPhone()` 裡，`const board = taskBoard(…)` 下面加建立 `reviews` 的那段（`try { reviews = new Reviews({ … }); reviews.watchInbox(); } catch …` 到 `const reviewRoutes = …`），照抄 Windows 版。
   `reviews.watchInbox()` 是 42dcdb8 加的：讓 `scripts/review-add.mjs` 放進 `phone/reviews-inbox/` 的項目幾秒內生效，Mac 也一起帶上（`scripts/review-add.mjs` 一併複製）。
5. `phone = new Phone({ … routes: … })` 的 routes 改成：

```js
    routes: async (...a) => board.routes(...a) || (await reviewRoutes(...a)) || (extras ? await extras.routes(...a) : null),
```

6. `watchTasks({ … })` 下一行加：`if (reviews) watchReviews({ reviews, phone });`

### 5. package.json

`test` 指令最後加 `&& node test/reviewtest.mjs`，scripts 加 `"reviewtest": "node test/reviewtest.mjs"`。

## 驗證

1. `node scripts/check-syntax.mjs` 全部正確。
2. `npm test`：`reviewtest` 12 項要通過（Mac 上符號連結那一項會實際跑，Windows 是略過）。
3. 用 Mac 的 restart-when-idle 方式重開 Jarvis（不要強制重開）。
4. 重開後：手機 App 的「待驗收」分頁下拉重新整理，Mac 那台不再被藏起來（清單可以是空的）。
   在 Mac 交辦一件會寫檔的小工作（例如「在桌面寫一個 test.txt」），做完後手機上要出現一筆待驗收，點進去看得到檔案。
5. 資料在 Mac 的 `~/.jarvis/phone/reviews.json`（第一次有工作做完才會產生）。

## 注意

- 留言要求修改時，會在 Mac 上開一件新的背景工作去改，用的是 Mac 的背景工作規則。
- 待驗收的檔案下載只給配對過的手機，路徑每次下載前都會重新檢查（不會給金鑰類檔案、不會給 Jarvis 資料夾裡的東西）。
