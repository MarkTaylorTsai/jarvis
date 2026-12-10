# Astro 通道

外部 AI 助理 Astro 用 HTTP API 交辦事情給這台 Jarvis，並拿回結果。程式在 `astro.mjs`，測試 `node test/astrotest.mjs`。

## 連線

- 網址：`https://jarvis.marktsai.uk/astro`（Cloudflare 通道 `line-tunnel.yml` 的 `^/astro(/.*)?$` 轉到手機 App 的本機伺服器 127.0.0.1:28792）
- 驗證：每個請求都帶 `Authorization: Bearer <密鑰>`。密鑰在資料夾的 `astro.json`（`node scripts/astro.mjs show-token`），不在程式裡。
- 格式：JSON，UTF-8。

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| GET | `/astro/health` | 確認連得上、密鑰對 |
| POST | `/astro/message` | `{"text": "...", "title": "選填", "wait": 0-60}`。開一件工作；預設最多等 25 秒，做完回 200 和 `reply`，還沒做完回 202 和 `id` |
| GET | `/astro/tasks/{id}?wait=0-60` | 查結果。`status`：`running`、`done`、`failed`、`cancelled`、`lost`（Jarvis 重開時還沒做完） |
| POST | `/astro/tasks/{id}/cancel` | 取消 |

錯誤碼：401 密鑰不對、429 太頻繁（同一來源猜錯 10 次擋 15 分鐘；一小時最多 30 件；同時最多 2 件）、503 通道停用或 Jarvis 忙、413 太大（內容最多 8000 字）。

## 把關

- 每件交辦都是一件背景工作，但工作者看不到使用者的記憶，也沒有記憶工具。
- 直接做：讀檔、搜尋、只讀的指令（ls、Get-Content、rg、git status/log/diff…）、網路搜尋、讀一般 https 網頁、寫到 `astro-work` 草稿資料夾。
- 先問使用者本人（LINE／手機 App／開口問；沒回應當作不要）：其他所有指令（刪除、覆寫、推送、curl、ssh…）、改草稿資料夾以外的檔案、讀金鑰和設定類檔案、內網或帶長參數的網址、看螢幕和操作滑鼠鍵盤、所有 MCP 工具。免確認模式、LINE 免確認、peer trust 對 Astro 都無效。
- 不准：派小幫手（Agent）。付款、下單、轉帳一律不做。
- 回覆送出前遮掉看起來像金鑰的字串（包含 Astro 自己的密鑰）。

## 開關

- `node scripts/astro.mjs off` 停用、`on` 啟用、`status` 看狀態、`rotate` 換新密鑰（舊的立刻失效）。改的是 `astro.json`，不用重開 Jarvis。
- 要整個不接：`config.json` 加 `"astro": { "enabled": false }`，重開 Jarvis。
