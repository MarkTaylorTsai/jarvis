# 斷線自動重連：Mac 端同步

2026-12-10 加入。Windows 端已部署，Mac 上的 Jarvis 要同步這些檔案才有同樣的行為。

## 行為

- 大腦、背景工作者（含它派的小幫手）遇到斷線或伺服器暫時出錯（5xx、過載、連線逾時）不直接失敗。
- 先由 Claude Code 自己重試（`CLAUDE_CODE_MAX_RETRIES` 預設改為 60，約半小時，小幫手也適用）；
  仍失敗時由 Jarvis 以指數退避（5、10、20、40 秒…最多 5 分鐘一次）在同一個工作階段送「接著做」，
  工作階段掛掉時用 `resume` 接回同一段對話。總共至少等 30 分鐘（`reconnectMinutes`，預設 35）才放棄。
- 用量上限、登入過期、請求本身錯誤不重試，照原本回報。
- 等網路的時間不算進背景工作的時限；工作清單與手機 App 顯示「等網路重連中」。
- 手機 App 送不出去的訊息會自動重送（伺服器以訊息編號去重）；電腦端在等網路時，App 標題列顯示「電腦等網路重連中」。
- 兩台互通的輪詢改為指數退避（2、4、8、16、30 秒）並持續重試。
- 專案巡檢的 LINE 通知不在此範圍，維持送不出去就算了。

## 設定（config.json，可不寫）

| 鍵 | 預設 | 說明 |
| --- | --- | --- |
| `reconnectMinutes` | 35 | 最多等多久，小於 30 一律視為 30 |
| `apiRetries` | 60 | Claude Code 每個請求自己重試幾次 |

## 要同步到 Mac 的檔案

`reconnect.mjs`（新）、`brain.mjs`、`brains.mjs`、`api-brain.mjs`、`tasks.mjs`、`phone.mjs`、`phone-tasks.mjs`、`peer.mjs`、`main.mjs`、`test/reconnecttest.mjs`、`package.json`。

同步後執行 `npm test`（含 `reconnecttest` 12 項），再用 restart-when-idle 的方式重啟。

## 驗證紀錄（Windows，2026-12-10）

- `npm test` 13 組全數通過。
- 實際斷網測試（本機代理中途切斷 40 秒）：Claude Code 自行重試與 Jarvis 接續兩種路徑都通過，
  恢復後從中斷處接著做，第一步沒有重做。
