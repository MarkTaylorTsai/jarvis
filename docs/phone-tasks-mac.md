# 手機 App「背景工作」API：同步到 Mac 的 Jarvis

Windows 這台已經有（commit 1fc7b88 加上 phone.mjs、main.mjs 的接線）。Mac 那台要一樣的 API，iPhone 才看得到 Mac 上的工作。
Mac 的 Jarvis 在 `~/Source/Repo/jarvis`，main.mjs、phone.mjs 跟 Windows 不完全一樣（有 Mac 專用的改動），
所以這兩個檔**不要整份覆蓋**，照下面手動加幾行。

## 1. 整份複製的檔案（新檔，或兩邊原本相同的檔）

| 檔案 | 說明 |
|---|---|
| `phone-tasks.mjs` | 新檔：清單、單一件詳情、即時推送 |
| `test/phonetaskstest.mjs` | 新檔：4 項測試 |
| `tasks.mjs` | 步驟從留 8 步改成 60 步，多發一個 `step` 事件。覆蓋前先 `diff` 確認 Mac 版跟 Windows 上一版（fff2636）一樣，不一樣就只改下面兩處 |

`tasks.mjs` 只改了兩處：
- `worker.on('tool', …)` 那行：`> 8` 改成 `> 60`，結尾加 `this.emit('step', task);`
- `tell()` 裡 `t.steps.push({ … '收到新的指示：' … })` 下一行加 `this.emit('step', t);`

## 2. phone.mjs：在 `handle()` 最後的 404 前面加三行

```js
    if (req.method === 'GET' && p === '/phone/me') return json(res, 200, { ... });   // 原本就有
    // 主程式加掛的路徑（例如 phone-tasks.mjs 的背景工作清單）：一樣要先通過上面的簽章驗證。
    const extra = await this.o.routes?.(req.method, p, query, dev);
    if (extra) return json(res, extra.code || 200, extra.body);
    return fail(res, 404, 'not found');                                                // 原本就有
```

位置一定要在簽章檢查（`this.check(...)`）之後，這樣沒配對的手機看不到。

## 3. main.mjs：兩處

上面 import 區，`import { Tasks, describeTask } from './tasks.mjs';` 下一行加：

```js
import { taskBoard, watchTasks } from './phone-tasks.mjs';
```

`startPhone()` 裡 `phone = new Phone({ ... })` 改成：

```js
  const board = taskBoard({ tasks, peer: () => peer, name });
  phone = new Phone({ /* 原本的參數照舊 */ ..., routes: board.routes });
  watchTasks({ board, phone, tasks, peer: () => peer });
```

（`tasks` 要在 `startPhone()` 之前就建好；Windows 版是這樣。Mac 版如果順序不同，把 `startPhone()` 移到 `tasks = new Tasks(...)` 之後。）

## 4. 檢查與重開

```sh
cd ~/Source/Repo/jarvis
node test/phonetaskstest.mjs        # 4 項通過
node test/phonetest.mjs             # 原本的手機測試照樣通過
node scripts/check-syntax.mjs
```

重開 Mac 的 Jarvis（LaunchAgent com.jarvis.assistant），等沒有背景工作在跑再重開：
`launchctl kickstart -k gui/$(id -u)/com.jarvis.assistant`

驗證：`curl -s https://jarvis-mac-line.belult.app/phone/tasks` 要回 401「沒有簽章」（不是 404「not found」）。
有簽章的檢查由 iPhone App 做：Mac 那一段出現工作清單就對了。

## API 格式（給參考）

- `GET /phone/tasks` → `{ computer, now, running, peer: {name, online} | null, tasks: [項目] }`，進行中的排前面
- `GET /phone/tasks/<key>` → `{ computer, now, task: 項目 + instructions/result/error }`，找不到回 404
- 項目：`key`（t12＝這台、p3＝派給另一台）、`id`、`where`（here/peer）、`peer`、`title`、`status`（running/done/failed/cancelled）、
  `statusText`、`started`、`ended`、`seconds`、`steps: [{at, label}]`（清單只給最後 3 步，詳情給全部，最多 60 步）、`latest`、`changes`、`from`（另一台派來的會寫來源）
- 即時連線 `/phone/live` 會推 `{ type: 'tasks', ...跟清單一樣 }`，兩秒內的變化合成一次
