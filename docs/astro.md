# Astro 通道

> 2026-12-12 起外部 agent 一律改走 MCP 伺服器（見 docs/mcp.md）。這個通道保留到 Astro 確定能從 MCP 連上就停用（scripts/astro.mjs off）。astro.json 的 `ipLock: false` 關掉來源位置鎖定，只驗密鑰；外部 agent 總開關（scripts/mcp.mjs off）關掉時這裡也停。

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

錯誤碼：403 不在允許的來源位置（不管密鑰對錯都一樣）、401 密鑰不對、429 太頻繁（同一來源猜錯 10 次擋 15 分鐘；一小時最多 30 件；同時最多 2 件）、503 通道停用或 Jarvis 忙、413 太大（內容最多 8000 字）。

## 來源位置鎖定

- 只有 `astro.json` 的 `allowIps`（Astro 自己的出口 IP 或網段）可以進來。其他位置就算帶對的密鑰也回 403，回應跟密鑰錯的時候一模一樣。
- 真實來源只認 Cloudflare 填的 `CF-Connecting-IP`，而且要同時有 `CF-Ray`、`CDN-Loop: cloudflare`，連線也要來自本機的 cloudflared（伺服器只聽 127.0.0.1）。Cloudflare 會覆蓋外人自己帶的 `CF-Connecting-IP`；`X-Forwarded-For`、`X-Real-IP` 完全不看。沒經過 Cloudflare 的（本機直接打 28792）一律拒絕。
- 限制：本機上的程式可以自己湊齊這幾個標頭，但本機程式本來就讀得到 `astro.json` 的密鑰，不在這層防護範圍內。
- 被擋的請求寫進資料夾的 `astro-denied.log`（每行一筆 JSON：時間、來源 IP、是否經 Cloudflare、方法、路徑），Jarvis 紀錄也有一行；同一個來源一小時只跳一次 Windows 通知。
- 學習期：清單還沒定案時（`learn` 設定，預設 24 小時、最多 5 個），第一次有人用對的密鑰從 Cloudflare 連進來就開始計時，期間從新位置用對的密鑰進來會自動加入清單並跳通知；時間到或學滿就只認清單。密鑰錯的、沒經過 Cloudflare 的不會被學進去。
- 管理（改 `astro.json`，不用重開 Jarvis）：
  - `node scripts/astro.mjs ips`：列出允許的位置和學習期狀態
  - `node scripts/astro.mjs allow <IP或網段> [備註]`：加入，例如 `allow 203.0.113.7 Astro` 或 `allow 2402:7500:960::/48`
  - `node scripts/astro.mjs remove <IP或網段>`：移除
  - `node scripts/astro.mjs learn <小時> [最多幾個]`、`learn off`：重開／關掉學習期
  - `node scripts/astro.mjs denied [筆數]`：最近被擋的請求（Astro 換位置被擋時，從這裡看它的新 IP）

## 把關

- 每件交辦都是一件背景工作，但工作者看不到使用者的記憶，也沒有記憶工具。
- 直接做：讀檔、搜尋、只讀的指令（ls、Get-Content、rg、git status/log/diff…）、網路搜尋、讀一般 https 網頁、寫到 `astro-work` 草稿資料夾。
- 檔案權限看 `astro.json` 的 `fileAccess`：
  - `"c-drive"`（預設）：C 槽的檔案可以直接讀、新增、修改（Read、Glob、Grep、Write、Edit）。
  - `"off"`：只讀；寫檔只限草稿資料夾，其他寫入要先問。
  - 兩種模式都一樣：`fileDeny` 裡的位置不准讀也不准改，直接擋、不問（預設有 .ssh、.secrets、整個 .jarvis（草稿資料夾除外）、.aws、.claude、Chrome／Edge／Brave／Firefox 的使用者資料、Windows 認證和 Vault、.env、*.key、*.pem、*.p8、AuthKey*、id_rsa* 等）。有斜線的是資料夾或檔案（含底下全部，`~` 是使用者資料夾），沒斜線的是檔名樣式。`astro.json` 本身和 Astro 的紀錄檔不管清單怎麼改都擋。
  - `fileReadOnly` 裡的位置可以讀，改要先問（C:\Windows、Program Files、開機自動執行資料夾、PowerShell 設定檔、.gitconfig 等）。Jarvis 自己的程式資料夾一律只能讀，改要先問。
  - Grep 不能整個搜含有排除資料夾的範圍（例如整個使用者資料夾）；整個資料夾搜內容要用 type 或「*.副檔名」限定檔案種類，免得讀到 .env。
  - C 槽以外（D 槽、網路磁碟）讀寫都要先問。
- 每次讀檔、搜尋、寫檔、改檔、下指令都寫進 `astro-files.log`（時間、工作編號、工具、檔案、動作 read/create/overwrite/edit/search/list/command、結果 allowed/denied/allowed-by-user/refused-by-user）。紀錄的是放行或擋下的那一刻。
- 刪除（Remove-Item、rm、del、rd、git rm/clean、reset --hard、fs.rmSync…，不管有沒有萬用字元）：一律不准 Astro 的工作直接做，就算使用者會同意也一樣。刪除要照「清單 → 另一個模型獨立審核 → 移到隔離區」的規定，Astro 的工作不能派小幫手審核，所以它只能把完整路徑清單寫好回報，由使用者本人另外處理。
- 先問使用者本人（LINE／手機 App／開口問；沒回應當作不要）：其他所有會改東西的指令（推送、curl、ssh、Set-Content…）、受保護位置的檔案、內網或帶長參數的網址、看螢幕和操作滑鼠鍵盤、所有 MCP 工具。免確認模式、LINE 免確認、peer trust 對 Astro 都無效。
- 不准：派小幫手（Agent）。付款、下單、轉帳一律不做。
- 調整：`node scripts/astro.mjs files [c-drive|off]`、`deny list|add <項目>|remove <項目>|reset`、`readonly list|add|remove|reset`、`files-log [筆數]`。改完下一次用工具就生效，不用重開。
- 回覆送出前遮掉看起來像金鑰的字串（包含 Astro 自己的密鑰）。

## 開關

- `node scripts/astro.mjs off` 停用、`on` 啟用、`status` 看狀態、`rotate` 換新密鑰（舊的立刻失效）。改的是 `astro.json`，不用重開 Jarvis。
- 要整個不接：`config.json` 加 `"astro": { "enabled": false }`，重開 Jarvis。
