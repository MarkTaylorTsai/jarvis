# 外部 agent 的 MCP 伺服器 規格

版本 1.0（2026-12-12）。程式在 `mcp.mjs`（伺服器、OAuth）、`astro.mjs`（把關、交辦工作、稽核），管理指令 `scripts/mcp.mjs`，測試 `node test/mcptest.mjs`。
Windows 和 Mac 兩台照同一份規格做，設定檔格式相同（各自產生自己的 client 和 secret）。

## 1. 端點

公開網址 `https://jarvis.marktsai.uk`（Cloudflare 通道轉到本機 127.0.0.1:28792，跟手機 App 同一個伺服器）。

| 方法 | 路徑 | 說明 |
| --- | --- | --- |
| POST | `/mcp` | MCP Streamable HTTP。JSON-RPC 2.0（單筆或陣列），回應 `application/json`；只有通知時回 202 無內容。不開 SSE、不用 `Mcp-Session-Id`（無狀態）。 |
| GET、DELETE | `/mcp` | 405（`Allow: POST`）。沒帶權杖時一律先回 401。 |
| GET | `/.well-known/oauth-protected-resource`、`/.well-known/oauth-protected-resource/mcp` | RFC 9728：`resource` = `https://jarvis.marktsai.uk/mcp`，`authorization_servers` = `["https://jarvis.marktsai.uk"]` |
| GET | `/.well-known/oauth-authorization-server`（也接 `/mcp` 後綴、`/.well-known/openid-configuration`） | RFC 8414 metadata |
| GET | `/oauth/authorize` | 授權請求（瀏覽器） |
| GET、POST | `/oauth/authorize/wait?rid=…` | 等使用者同意的頁面（輸入同意碼、拒絕、手機按同意後繼續） |
| POST | `/oauth/token` | 換權杖（form-urlencoded，也接 JSON） |

401 一律帶 `WWW-Authenticate: Bearer resource_metadata="https://jarvis.marktsai.uk/.well-known/oauth-protected-resource/mcp"`（權杖錯時加 `error="invalid_token"`）。

## 2. MCP

- `initialize`：回 `protocolVersion`（對方要的版本在 2025-11-25、2025-06-18、2025-03-26、2024-11-05 裡就照它，否則回 2025-11-25）、`capabilities: { tools: { listChanged: false } }`、`serverInfo: { name: "jarvis", title: "Jarvis", version: "1.0.0" }`、`instructions`（用法和限制的英文說明）。
- `ping` → `{}`；`tools/list`；`tools/call`；`resources/list`、`prompts/list` 回空清單；`notifications/*` 不回；其他 → -32601。
- 工具結果：`content: [{ type: "text", text: <JSON> }]`、`structuredContent: <同一個物件>`、`isError`（HTTP 意義上 ≥400 時為 true）。

| 工具 | 參數 | 結果 |
| --- | --- | --- |
| `jarvis_message` | `text`（必填，≤8000 字）、`title`（選填）、`wait`（0–50 秒，預設 20） | `{ id, title, status, reply?, error?, createdAt, finishedAt? }`；wait 內做完 status = done，否則 running |
| `jarvis_task_status` | `id`（必填）、`wait`（0–50，預設 0） | 同上。status：running、done、failed、cancelled、lost（Jarvis 重開時還沒做完） |
| `jarvis_cancel_task` | `id` | 同上（取消後 status = cancelled） |
| `jarvis_health` | 無 | `{ ok, service, client, running, limits: { perHour: 30, concurrent: 2, maxTextChars: 8000 } }` |

錯誤文字（isError = true）：`Missing "text".`、`"text" is too long (max 8000 characters).`、`Rate limit: at most 30 requests per hour.`、`At most 2 requests can run at the same time. Poll the running ones first.`、`No such task.`、`Jarvis is busy: …`。

## 3. OAuth 2.1

- 每個 agent 一個 client：`client_id` = `<名稱>-<12 位十六進位>`，`client_secret` = `mcpcs_` + 32 位元組 base64url。可以單獨停用、換 secret、撤銷權杖。
- 不開放動態註冊（沒有 `registration_endpoint`）：client 只能由主人用 `scripts/mcp.mjs add` 建。
- `/oauth/authorize`：`response_type=code`、`client_id`、`redirect_uri`、`state`、`code_challenge` + `code_challenge_method=S256`（必填）、`resource`（選填，要等於 `https://jarvis.marktsai.uk/mcp`）、`scope`（選填，`jarvis`）。
  - client 不認得、停用、`redirect_uri` 不在允許清單 → 400 頁面，不轉址。其他參數錯 → 轉回 `redirect_uri` 帶 `error`。
  - 允許的 `redirect_uri`：client 的 `redirectUris` 完全相符；清單有 `loopback` 時另接 `http://127.0.0.1:*`、`http://localhost:*`；`anyHttpsRedirect: true` 時接任何 https。
- 使用者本人同意（一定要）：開授權網址只會產生一個等待中的請求（`rid` 24 位元組亂數，10 分鐘有效），同時
  1. 一次性同意碼（8 位數）推到主人的手機 Jarvis App（沒有手機才用 LINE，都沒有才跳在電腦上），授權頁不顯示同意碼；
  2. 手機 App 的「待你決定」放一件，按同意也算。
  在授權頁輸入正確同意碼，或手機按同意後在授權頁按「繼續」，才發授權碼。同意碼錯 5 次、按拒絕 → 轉回 `error=access_denied`。同一個 client 同時最多 3 個等待中的請求。
- 授權碼：`mcpac_` 開頭，5 分鐘、只能用一次；被重複使用 → 撤銷那次發出的整條權杖並通知。
- `/oauth/token`：client 驗證用 `client_secret_post` 或 `client_secret_basic`。
  - `authorization_code`：驗 `code`、`redirect_uri`、PKCE（`BASE64URL(SHA256(code_verifier)) == code_challenge`）、`resource`。
  - `refresh_token`：輪替。每次換發新的 access + refresh，舊的 refresh 作廢；作廢的 refresh 又被拿來用 → 整條（family）撤銷、回 `invalid_grant`、通知主人。
  - 回應：`{ access_token: "mcpat_…", token_type: "Bearer", expires_in: 3600, refresh_token: "mcprt_…", scope: "jarvis" }`。
- 有效期：access token 1 小時；refresh token 30 天（每次輪替重算）。
- 固定權杖（給不支援 OAuth 的 agent）：`mcpst_` 開頭，長效，只能用在 `/mcp`，可以單獨撤銷（`scripts/mcp.mjs static` / `static-revoke`）。
- 雜湊：secret、access、refresh、固定權杖都只存 SHA-256 十六進位雜湊；明文只在建立當下交給主人（寫進連線資料檔）。比對用固定時間比較。

## 4. 不鎖來源 IP，改成通知（不擋）

- 新的 client 第一次成功連進 `/mcp`。
- 同一條權杖（OAuth 的 family 或某一把固定權杖）出現在新的國家（Cloudflare `CF-IPCountry`）或新的網路（IPv4 /16、IPv6 /32）。
- 10 分鐘內同一個 client（或不明 client）驗證失敗 10 次以上（同一件一小時通知一次）。
- 另外也通知：發出新的權杖（主人同意授權之後）、授權碼或 refresh token 被重複使用。
通知 = 電腦跳通知 + 推到手機 App（沒有 App 用 LINE）。所有事件記在 `clients/mcp-events.log`。

## 5. 權限（每個 client 都一樣，跟 Astro 同一套 astroGate）

- 交辦的事開一件背景工作，工作者看不到主人的記憶。
- C 槽可以讀、新增、修改（`fileAccess: "c-drive"`，可改 `"off"` = 只讀、只能寫草稿資料夾）。
- `fileDeny`（金鑰、密碼、瀏覽器資料、Jarvis 設定、.env、*.key… 預設清單）不准讀也不准改；`fileReadOnly` 可以讀、改要先問。外部 agent 的設定和紀錄（`astro.json`、`astro-*.log`、整個 `clients` 資料夾）不管清單怎麼改都擋。
- 刪除一律拒絕（只能列清單給主人）；推送、對外發送、改線上系統、連別台、操作畫面、所有 MCP 工具都要主人在手機同意；不准派小幫手；付款、下單、轉帳一律不做。免確認模式對外部 agent 無效。
- 每次用工具記進 `clients/mcp-<名稱>-files.log`（時間、client、工作、工具、檔案、動作、allowed / denied / allowed-by-user / refused-by-user）。
- 速率限制各 client 分開：一小時 30 件、同時 2 件、內容最多 8000 字。草稿資料夾 `~/.jarvis/agent-work/<名稱>`。
- 回覆送出前遮掉看起來像金鑰的字串。

## 6. 總開關

`clients/mcp.json` 的 `enabled`。`node scripts/mcp.mjs off`：所有外部 agent（MCP、OAuth 授權、舊的 `/astro`）立刻回 503，15 秒內取消還在跑的外部工作。`on` 打開。不用重開 Jarvis。

## 7. 設定檔

資料夾 `~/.jarvis/clients/`（整個資料夾外部 agent 碰不到）：

- `mcp.json`
  ```json
  { "enabled": true, "note": "…", "changedAt": "…",
    "clients": {
      "claude-duet": { "label": "Claude Duet", "enabled": true, "clientId": "claude-duet-xxxxxxxxxxxx",
        "secretHash": "<sha256 hex>", "secretSetAt": "…", "redirectUris": ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"],
        "anyHttpsRedirect": false, "staticTokens": [{ "id": "a1b2c3d4", "hash": "<sha256>", "createdAt": "…", "note": "…", "revoked": false, "countries": [], "nets": [] }],
        "createdAt": "…", "firstSeenAt": "…", "fileAccess": "c-drive", "fileAccessNote": "…", "fileDeny": ["…"], "fileReadOnly": ["…"] } } }
  ```
- `mcp-tokens.json`：`{ "families": { "<id>": { "client", "createdAt", "lastIssuedAt", "lastSeenAt", "refresh": { "hash", "exp" }, "oldRefresh": ["<hash>"], "access": [{ "hash", "exp" }], "countries": [], "nets": [], "revoked", "revokedAt", "revokedWhy" } } }`
- `mcp-events.log`、`mcp-<名稱>-files.log`、`mcp-<名稱>-tasks.json`：一行一筆 JSON。
- `<名稱>-連線資料.txt`：給主人貼給 agent 的說明（含明文 secret，只在這裡）。
- 主程式 `config.json`：`"mcp": { "enabled": false }` 完全不接；`"publicUrl"` 改公開網址（預設 `https://jarvis.marktsai.uk`）。

## 8. 管理指令

`node scripts/mcp.mjs status | on | off | add <名稱> <顯示名稱> [--any-https] [--loopback] (--out 檔案|--show) | secret <名稱> (--out|--show) | static <名稱> [備註] (--out|--show) | static-revoke <名稱> <編號|all> | revoke <名稱> | disable <名稱> | enable <名稱> | tokens [名稱] | redirect <名稱> … | files <名稱> [c-drive|off] | events [筆數]`

## 9. 舊的 /astro 通道

保留到 Astro 確定能從 MCP 連上。`astro.json` 的 `ipLock: false` 關掉來源位置鎖定（只驗密鑰）；總開關關掉時也停。驗收後用 `node scripts/astro.mjs off` 停用（不刪程式碼）。

## 10. 和 claude.ai 自訂連接器的對應

claude.ai 支援 OAuth（動態註冊、Client ID Metadata Document、自己的 client id/secret）、固定 header、免驗證。這裡用「自己的 client id/secret」：Settings → Connectors → Add custom connector → URL 填 `https://jarvis.marktsai.uk/mcp` → Advanced settings 填 Client ID / Client Secret → Connect → 在授權頁輸入同意碼。回呼網址 `https://claude.ai/api/mcp/auth_callback`。Claude Duet 沿用帳號裡的連接器。

## 11. 加強防護（2026-12-12）

- **HTTP 訊息簽章**（RFC 9421 + Content-Digest RFC 9530，Ed25519，`httpsig.mjs`）：client 的 `sigKeys`（`[{ keyid, alg: "ed25519", publicKey: PEM }]`）有登記就驗。帶了簽章就一定要對（錯、超出 ±300 秒、nonce 重複都 401）；沒帶時看 `requireSignature`：`false` 第一階段＝放行並在 `mcp-events.log` 記 `unsigned`（同一 client 一分鐘一筆），`true` 第二階段＝一律 401。`/mcp` 和 `/oauth/token` 都適用。nonce 存在 `clients/mcp-nonces.json`，重開也記得。完整規格（給 agent 的）在 `docs/mcp-signature.txt`，Python 參考實作 `docs/astro_sign_example.py`，測試 `node test/sigpytest.mjs <python>`。
- **來源限制**：client 的 `allowIps`（網段清單）有設就只收經 Cloudflare 通道進來（loopback + CF-Ray + CDN-Loop）的 CF-Connecting-IP 在清單裡的請求；`/oauth/token`、`/mcp` 擋，`/.well-known`、授權頁不擋。擋下 → 403、`ip-blocked` 事件、推播（同一來源一小時一次）。claude-duet 設成 Anthropic 官方出口 IP（`160.79.104.0/21`、`153.61.208.0/20`，https://platform.claude.com/docs/en/api/ip-addresses）。
- **同意碼總量上限**：同一個 client 同時只能有一個待同意的請求；一小時累計輸錯 10 次 → `approvalLockUntil` 鎖一小時（存檔），等待中的請求作廢，推播通知。同意通知（手機、「待你決定」）會寫 client、來源 IP、國家、是否在 Anthropic 官方 IP 範圍。
- **固定權杖期限**：`static … --days N` 發有期限的固定權杖（`expiresAt`）；`expiry` 列出不會過期的憑證。
- **待回覆**：外部 agent 交辦的工作可以停下來問對方（工作者最後回覆第一行寫 `〔需要回覆〕`，tasks.mjs `canAsk`），狀態變 `needs_input`、附 `question`，工作階段留著、不佔同時件數。`jarvis_reply {id, text}` 回答後同一個工作階段接著做；工作還在跑時就是主動補充資料（打斷當下步驟後接著做）。只看得到自己 client 的工作。記號後面要是真的問題才算（有問號、不超過 1200 字、開頭不是「不需要／No need」），不然就算結果報告、記號拿掉、直接 done。等回覆期間工作者那一輪已經結束，沒有模型在跑、不耗 token，只有一個計時器；超過 15 分鐘沒回覆，tasks.mjs 用最後寫的內容結束成 done，結果尾端註明「（等回覆逾時自動結束）」，記 `needs-input-expired`（astro.mjs sweep 是保險，17 分鐘）。手機 /phone/tasks 對等回覆的工作多給 `state: "needs_input"`、`statusText: "等回覆"`（status 仍是 running）。從手機或 Jarvis 取消時，外部 agent 那邊也會變 cancelled。
- 管理指令：`key <名稱> [list|add <keyid> <pem>|revoke <keyid>]`、`require-sig <名稱> on|off`、`allow-ip <名稱> [list|set <網段>…|off]`、`expiry`。
