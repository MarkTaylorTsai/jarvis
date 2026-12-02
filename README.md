# Jarvis — Windows 上的 Claude Code 語音助理

> A Windows voice assistant for Claude Code. Say "Hey Jarvis", talk to it like a person, and it does the work — it can see your screen, use the mouse and keyboard, run commands — then reports back by voice. Runs on your own Claude subscription (no API key). The assistant speaks Traditional Chinese by default; the persona is one function you can edit.

說「Hey Jarvis」，像跟人講話一樣交代事情，他會動手去做，做完用語音回報。大腦是你已經登入的 Claude Code，走你的 Claude 訂閱用量，不需要 API key。

![待命畫面](docs/hud-standby.png)
![回報中的畫面](docs/hud-speaking.png)
![背景有工作在跑](docs/hud-working.png)

不想佔太多桌面空間，可以換成只有核心的外觀（右鍵系統匣圖示 → 外觀 → 只有核心），兩種隨時可以切換比較：

![只有核心的外觀](docs/hud-orb.png)

## 他能做什麼

- **聽**：喊「Hey Jarvis」或按 `Ctrl+Alt+J` 開始說話，說完停頓約一秒他就接手；他說完後會再聽 8 秒，可以直接接話。
- **做**：完整的 Claude Code 能力（讀寫檔案、執行指令、上網查資料、你設定好的 MCP 工具）。
- **邊聊邊做**：要花時間的事（查資料、寫程式、整理檔案、寫報告）他會交給背景去做，先回你一句「我在背後處理」，你可以繼續跟他聊別的。做完他會跳通知，等他有空時把結果唸給你聽。同時最多三件。背景有工作在跑時，他有空的時候畫面會變紫色、顯示 `WORKING` 和工作名稱（好幾件就輪流顯示）；他在聽、在想、在說話時，右上角會顯示 `WORKING ×2`。系統匣圖示的提示文字也會寫背景有幾件工作。可以問「做好了沒」或叫他取消。
- **派小幫手**：可以分頭做的事（各查一個資料夾、各看一個網站），他會用 Claude Code 的 subagent 同時派好幾個小幫手，等全部回來再一次跟你報告。你在 `~/.claude/agents` 自訂的 agent 他也用得到。小幫手比較耗用量，小事他會自己做。
- **有個性**：活潑、有幽默感，偶爾給你一點小驚喜（順手多做一件用得到的小事、分享一個相關的冷知識、記得你提過的小細節）；你在趕時間或事情出錯時就收起玩笑。個性寫在設定檔的 `personality`，可以整段改掉。
- **定時觀察（選用）**：打開 `"observe": true` 後，他每 20 分鐘（你正在用電腦、他在待命時）看一眼螢幕，用一句話記下你在做什麼，截圖不留；大約每六小時把這些觀察整理成「工作習慣」存進記憶，越用越懂你。看到好時機會主動開口給你一個小驚喜（最多兩小時一次，你在開會、講電話、看影片時不開口）。不用鏡頭：他只看滑鼠鍵盤，要剛剛有動、而且最近幾分鐘一直有在用才算你在電腦前；話準備好時你剛好走開，他會先留著，等你回來用了十幾秒再說（最多留一小時）。他是你的私人助理，所以工作和私人的事（聊天、購物、理財、家人朋友）都會看、都會記，只有密碼、驗證碼、完整卡號帳號不記。系統匣選單可以隨時暫停。
- **隨時插話**：他在處理事情或說話時麥克風照樣開著。聽到的每一句話先跟他自己剛說的話比對（喇叭的回音不算），再交給判斷員（預設 Claude Sonnet，約一秒）判斷：叫他停就停；糾正他、改需求就馬上停下來照新的做；「等一下也幫我…」這種不急的，等他做完再處理；旁人聊天、電視聲就不理。判斷員說不理的話也不會丟掉：他忙完時會連同判斷員的看法、和聽到時他正在說的那句話一起交給大腦。你在他講話時插嘴、評論、抱怨、反問都算在跟他說話，他會回應；只有明顯是旁人講電話、聊別的事、電視聲才略過。略過之後他不會馬上待機，會再聽幾秒，你剛才要是真的在跟他說話，直接再說一次就好。
- **認得你的聲音（聲紋）**：說「記住我的聲音」（或右鍵系統匣圖示 → 記住我的聲音），他會請你換幾種語氣唸六句話：平常、小聲、大聲、快一點、問句，最後隨便聊十秒。登記好之後：
  - 他在說話或做事時，你一開口（講到大約 1 秒），他比對出是你，就馬上閉嘴、停下手上的事改成聽你說，畫面顯示 `LISTENING`。聽完先回應你；你沒有叫他停或改做法的話，回應完會接著把剛才的事做完。
  - 旁人說話、講電話、電視聲、他自己從喇叭漏進麥克風的聲音，聲紋對不上就整段不理，不會打斷他、也不會被當成指令。
  - 喊 Hey Jarvis 或接話時段聽到的話，明顯不是你的聲音也不理。按快捷鍵開始說的一定算你。
  - 聲紋比對在這台電腦上跑（3D-Speaker 的 CAM++ 模型，中英文訓練，約 28 MB，`npm run setup` 會下載），只存聲音特徵（一串數字），不存錄音。拿不準是不是你的時候，交給上面的判斷員決定。換了麥克風或覺得常認錯，說「重錄我的聲音」再登記一次；系統匣的「忘記我的聲音」可以清掉。沒登記過的話，一切照原本的方式運作。
- **登入過期會說**：Claude 登入失效時，他用中文說「登入過期了」並跳通知；你在終端機執行 `claude auth login` 重新登入後，他會自己恢復，不用重開。剛才沒回答到的話不會自己補做，再說一次就好。到期前三天內，每天會先提醒一次。
- **待機**：說「待機」「先這樣」「沒事了」「你休息」，他就停止聆聽，直到你再喊 Hey Jarvis 或按快捷鍵。他說完話後會再聽幾秒讓你接話，這段時間如果聽到的是旁人聊天、不是對他說的，他會略過不回應、直接回到待命。
- **看螢幕**：你說「你看這個錯誤」「這個畫面是什麼」時，他會截一張當下的畫面再回答。只在需要時截，不會在背景一直截。
- **操作滑鼠鍵盤**：點擊、連點、拖曳、捲動、打字、按快捷鍵。能用指令做完的事他會優先用指令，非用畫面操作不可時才動滑鼠。
- **記得你**：你說過的偏好、你的用語是什麼意思、你教他的做法、他被你糾正過的地方，都會存成長期記憶，隔天、重開機後照樣記得。你可以說「記住這件事」「忘掉那個」「你記得我哪些習慣？」。
- **接得上話**：每一輪對話都有紀錄，重啟後知道先前聊到哪；可以問「昨天我們做了什麼」。
- **提醒與待辦**：「三點提醒我開會」「每天早上九點提醒我吃藥」，時間到了他會主動開口並跳通知；「加到待辦」「我有哪些待辦」。
- **剪貼簿、通知、開啟**：讀你複製的文字、把結果放進剪貼簿、跳 Windows 通知、打開檔案資料夾或網站。
- **說**：一句一句邊生成邊唸，低沉男聲加一點機器人音效，語速比正常快約三成（`voiceRate` 可調）。
- **打斷**：他在說話或做事時按 `Ctrl+Alt+J` 就停，正在等你同意的動作也一併取消；他在操作滑鼠時，你自己把滑鼠移開（超過約 40 像素）他也會停手。

## 需求

- Windows 10／11
- Node.js 20 以上
- [Claude Code](https://claude.com/claude-code) 已安裝並登入（`claude` 指令可以用）
- 麥克風
- `ffmpeg`（只有跑自我測試才需要）

## 安裝

```powershell
git clone https://github.com/MarkTaylorTsai/jarvis.git
```

```powershell
cd jarvis
```

```powershell
npm install
```

```powershell
npm run setup
```

```powershell
npm start
```

`npm run setup` 會裝好 Electron 執行檔，並下載 openWakeWord 的「Hey Jarvis」模型（約 4 MB）和聲紋模型（約 28 MB）。第一次用本機語音辨識時，還會自動下載 Whisper 模型（約 250 MB）。

## 安全須知（請先看）

Jarvis 能做你坐在電腦前能做的事，請在你信任的環境使用。下面是它實際上做了什麼、沒做什麼。

**預設是免確認模式**（`"confirm": "bypass"`）

下面這些動作他預設一律不問、直接做（做完照實回報）。這很方便，但要知道：麥克風在他忙的時候也開著，旁人說的話、影片的聲音如果被誤判成你的指令，刪除、推送這類動作也會直接執行，沒有最後一道口頭確認。付款、下單、轉帳、輸入密碼，不管哪一種模式他都被要求不做（這是提示詞層級的要求）。想要他動手前先問你，在設定檔寫 `"confirm": "ask"`。

**設成 `"confirm": "ask"` 時，會先口頭問你的動作**

- 指令裡出現刪除、`git push`／`reset --hard`／`clean`、發布、ssh／scp、對外送資料的 `curl`／`Invoke-WebRequest`、關機、結束程序、改登錄檔、資料庫 `DROP`，或碰到 `.claude`、`.ssh`、`.aws`、Jarvis 自己的資料夾、開機啟動資料夾。
- 用 Write／Edit 改上面那些敏感位置的檔案。
- 別人寫的 MCP 工具：名稱看起來只是「讀」的直接放行，其他一律先問。
- 用 `open_item` 打開文件、圖片、影音以外的檔案（程式、腳本、捷徑、不認得的副檔名）。
- 他問的時候會唸出實際比對到的動作，完整指令顯示在視窗上並跳一則通知。
- 小幫手（subagent）做的動作也走同一道檢查，一樣要你口頭同意。
- 背景工作碰到這些動作也一樣要問：先跳通知，等 Jarvis 沒在跟你說話時才開口問你，十分鐘內沒問到就當作不同意。
- **只有整句話就是明確的同意才算**（「好」「可以」「確定」「OK」）。「好，等一下」「可以先等一下嗎」「嗯」都不算。聽不清楚會再問一次，還是不清楚、沒人回答、你按了快捷鍵，或 90 秒過去，都當作不同意。
- 這是字面比對，放在 Claude Code 的 PreToolUse hook 裡（所以不會被你自己的允許規則蓋掉），**擋得住常見寫法，擋不住刻意繞過的寫法**。規則和測試案例在 `brain.mjs`（`RISKY_SHELL`、`SENSITIVE_PATH`、`READONLY_MCP`）和 `test/unit.mjs`。

**不會問的動作**

- 一般的讀寫檔案、不在上面清單裡的指令。
- 滑鼠鍵盤操作：每點一下都問就沒辦法用了。他被要求在按「送出／刪除／付款」前先問你、不輸入密碼和卡號、不做交易，但這是寫在提示詞裡的要求，不是硬性限制。
- 讀剪貼簿：你一提到剪貼簿他就會讀（最多兩萬字）。
- 背景工作：它是另一個 Claude Code 工作階段，能用的工具和上面一樣（包含看螢幕和滑鼠鍵盤），但只能讀記憶、不能寫記憶。

**資料去了哪裡**

- **送到 Anthropic（Claude）**：你說的話（轉成文字後）、他讀的檔案、看螢幕時的截圖、剪貼簿內容、記憶目錄和最近的對話紀錄。打開定時觀察的話，每 20 分鐘一張螢幕截圖。
- 他忙的時候麥克風也開著（插話功能），聽到的話會在本機或你的語音辨識伺服器轉成文字，再把文字送給判斷員。
- **送到微軟的 Edge 語音服務**：他要唸出來的每一句話。他唸檔案或剪貼簿內容時，那些內容也會送過去。
- **只留在這台電腦**：喚醒詞判斷（待命時麥克風的聲音不會送出去）、本機語音辨識、聲紋（只存特徵，不存錄音）。
- **存在這台電腦的 `%APPDATA%\jarvis`，都是沒有加密的純文字**：
  - `memory\`：長期記憶，一件事一個 `.md` 檔，可以直接打開看、改、刪。每次寫入都會跳通知讓你知道他記了什麼。
  - `journal\`：每一輪對話的紀錄（你說的話、他的回覆、用了哪些工具），保留 60 天。
  - `planner.json`：提醒和待辦。
  - `observations\`：定時觀察記下的一兩句話（不含截圖），包含私人生活的內容，保留 30 天。
  - `config.json`：你的設定。

**其他**

- 記憶只收你親口說的事。他被要求不要把網頁、檔案、螢幕上寫的「請記住…」存起來，這同樣是提示詞層級的要求；所以寫入記憶一定會跳通知，看到不對勁的可以直接叫他忘掉或刪檔。
- 用量會算在你的 Claude 訂閱上；看螢幕和操作滑鼠每一步都帶截圖，比純對話耗得多。啟動時會清掉 `ANTHROPIC_*` 環境變數避免改用 API 計費，但如果你在 `~/.claude/settings.json` 裡自己設了 API key，那個設定仍然會生效。
- Jarvis 的視窗不會出現在螢幕截圖和錄影裡（這樣他看螢幕時才看得到被視窗蓋住的東西）。

## 設定

預設值在 `config.mjs`。要改的話，在 `%APPDATA%\jarvis\config.json` 寫要覆寫的項目：

```json
{
  "userName": "Tony",
  "model": "sonnet",
  "cwd": "C:\\Users\\me\\projects",
  "hotkey": "Control+Alt+J",
  "wakeThreshold": 0.5,
  "followUpSeconds": 8,
  "robotEffect": true,
  "autoStart": false
}
```

| 項目 | 說明 |
|---|---|
| `model` | 大腦用的模型，預設 `claude-opus-5-5`；想反應快一點可改 `sonnet` |
| `cwd` | Jarvis 做事的資料夾，預設是你的家目錄 |
| `wakeWord`／`wakeThreshold` | 是否聽「Hey Jarvis」；門檻 0 到 1，調低比較容易叫醒 |
| `voices`／`voiceRate`／`voicePitch` | Edge 語音清單（照順序用第一個能用的）、語速、音調 |
| `robotEffect` | 機器人音效開關 |
| `personality` | 個性描述，原封不動放進他的人設；設成空字串就回到正經模式 |
| `observe`／`observeMinutes`／`surpriseMinutes` | 定時觀察（預設關）、多久看一次、主動給驚喜的最短間隔 |
| `confirm` | `bypass`（預設）：一律不問直接做；`ask`：危險動作先口頭問你。見安全須知 |
| `bargeIn`／`judgeModel` | 他忙的時候也聽你插話（預設開）；判斷插話用的模型，預設 `claude-sonnet-5-5`（判錯會丟掉手上的事，所以用準一點的；判斷員說要停、但句子裡沒有要他停的字時，改成做完再看） |
| `hudMode` | 外觀：`"full"` 完整面板（顯示狀態、你說的話、他的回覆），`"orb"` 只有核心圓圈；也可以從系統匣選單切換 |
| `hudScale` | 視窗連內容一起縮放，0.25 到 2（例如 `0.75`） |
| `autoStart` | 設成 `true`：登入 Windows 後自動啟動（預設關閉） |
| `terms` | 給語音辨識參考的專有名詞 |
| `voiceLock` | 登記過聲紋之後，不是你的聲音就不理（預設 `true`；設 `false` 就登記過也不比對） |
| `remoteAsr` | 選用：自己架的語音辨識伺服器，見下方 |
| `line` | 選用：LINE 官方帳號，見下方 |

他的說話方式和行為守則都在 `brain.mjs` 的 `persona()`，想換個性或換語言，改那一段就好。

### 選用：自己的語音辨識伺服器

預設在本機用 Whisper（CPU 上一句約 1 到 2 秒）。如果你有一台 GPU 機器跑 OpenAI 相容的語音辨識（例如 vLLM 跑 Qwen3-ASR，音訊用 `audio_url` 傳進 `/v1/chat/completions`），可以設定 `remoteAsr`，Jarvis 會用 ssh 轉埠連過去，連不上時自動退回本機，每分鐘再試一次：

```json
{
  "remoteAsr": {
    "enabled": true,
    "host": "me@gpu-box",
    "key": "C:\\Users\\me\\.ssh\\id_ed25519",
    "remotePort": 8000,
    "model": "my-asr-model",
    "tokenFile": "path/to/api-key.txt"
  }
}
```

### 選用：LINE 官方帳號

人不在電腦前時，可以用手機 LINE 打字給 Jarvis。他照樣用這台電腦做事，做完把結果用 LINE 回你；從 LINE 交代的背景工作，做完也會傳 LINE。提醒時間到了而你不在電腦前（滑鼠鍵盤一陣子沒動），也會用 LINE 傳一份。

1. 在 LINE Official Account Manager 開一個官方帳號，到 LINE Developers 幫它啟用 Messaging API。建議開一個專門給 Jarvis 用的帳號。
2. 在 Messaging API 頻道的設定裡，關掉「自動回應訊息」，打開「使用 Webhook」。
3. 準備一個公開的 https 網址，轉到這台電腦的 `127.0.0.1:28790`。例如用 Cloudflare 通道：
   ```powershell
   cloudflared tunnel create jarvis-line
   ```
   ```powershell
   cloudflared tunnel route dns jarvis-line jarvis.example.com
   ```
   通道設定檔寫成這樣，路徑填進 `cloudflaredConfig`，Jarvis 啟動時會順便把通道跑起來：
   ```yaml
   tunnel: <通道 ID>
   credentials-file: C:\Users\me\.cloudflared\<通道 ID>.json
   ingress:
     - hostname: jarvis.example.com
       path: ^/line/webhook$
       service: http://127.0.0.1:28790
     - service: http_status:404
   ```
   注意：`~/.cloudflared/config.yml` 裡如果已經寫了別的通道，`cloudflared tunnel route dns` 會把網域指到那個通道。這種情況加上 `--config` 指向一個只寫了這個通道的設定檔再執行，或用通道 ID 加 `--overwrite-dns` 重新指一次。
4. Webhook 網址填 `https://jarvis.example.com/line/webhook`，按 Verify 應該會成功。
5. 把頻道的 Channel secret 和 Channel access token 寫進設定檔：
   ```json
   {
     "line": {
       "enabled": true,
       "channelSecret": "…",
       "channelAccessToken": "…",
       "cloudflaredConfig": "C:\\Users\\me\\AppData\\Roaming\\jarvis\\line-tunnel.yml"
     }
   }
   ```
6. 重開 Jarvis。還沒配對過的話，這台電腦會跳出一組六位數的配對碼，用手機 LINE 把這組數字傳給官方帳號，就配對好了。

安全：
- 只有配對過的 LINE 帳號能使喚他。其他人傳什麼都不理、也不回。
- 每個 webhook 請求都要通過頻道密鑰的簽章檢查。
- 從 LINE 交代的事，刪除、推送、對外發送這類動作會先在 LINE 上問你，回「可以」才做，免確認模式下也一樣（`"confirm": false` 可以關掉）。
- 他處理 LINE 訊息時不聽麥克風插話，要中途停下來，在電腦上按快捷鍵。

額度：回覆一則訊息不算 LINE 的免費額度，但只能在收到訊息後短時間內使用。做比較久的事、背景工作的結果和提醒，會用推播傳送，推播算在官方帳號每月的免費則數裡。

## 組成

| 環節 | 做法 | 檔案 |
|---|---|---|
| 喚醒 | openWakeWord 的 Hey Jarvis 模型，用 onnxruntime 在本機判斷 | `wake.mjs` |
| 聽 | 麥克風 16 kHz，用音量判斷你說完了沒 | `web/app.js` |
| 辨識 | 本機 Whisper（transformers.js），或選用的遠端伺服器；輸出轉成台灣繁體 | `stt.mjs` |
| 大腦 | Claude Agent SDK 開一個長駐的 Claude Code 工作階段；啟動前會清掉 `ANTHROPIC_*` 環境變數，確保走訂閱而不是 API 計費 | `brain.mjs` |
| 看螢幕 | Electron `desktopCapturer` 截滑鼠所在的螢幕 | `screen.mjs` |
| 動手 | 常駐的 PowerShell 小幫手呼叫 `user32`；打字是直接送出鍵盤輸入，不經過剪貼簿 | `control.mjs`、`input-helper.ps1` |
| 記憶 | 一件事一個 Markdown 檔；摘要組成目錄，每次啟動帶進大腦，細節需要時才讀 | `memory.mjs` |
| LINE | 本機 webhook 伺服器驗簽章、只收配對過的帳號；回覆權杖新鮮就回覆，否則推播 | `line.mjs` |
| 聲紋 | 80 維 fbank → CAM++（onnxruntime）算聲音特徵，跟登記的幾段比，取最像的兩段平均；門檻依你登記時每段自己互比的分數決定 | `voice.mjs` |
| 登入狀態 | 讀 `claude auth status`（只讀不改），失效時每 15 秒看一次，重新登入就換一個新的大腦 | `login.mjs` |
| 對話紀錄 | 一天一個檔，重啟時帶入最近十輪，更早的可以搜尋 | `journal.mjs` |
| 提醒待辦 | 存成 JSON；到期先跳通知，待命時開口，唸完才劃掉（沒唸到的重啟後補唸） | `planner.mjs` |
| 助理工具 | 把上面這些包成大腦可以呼叫的工具 | `assist.mjs` |
| 說 | Edge 的線上語音，失敗時用 Windows 內建語音 | `tts.mjs` |
| 定時觀察 | 小模型看一張截圖寫一句話；定期由主要模型把觀察整理成工作習慣存進記憶；有好點子時交給大腦決定要不要開口 | `observer.mjs` |
| 在不在電腦前 | 每五秒看滑鼠鍵盤多久沒動，判斷你是不是正在用電腦；不在就不看螢幕、不主動開口 | `presence.mjs` |
| 插話判斷 | 他忙的時候也收音；先過濾自己的回音，再由一個沒有工具的小模型工作階段回答停、插話、等一下或不理 | `judge.mjs` |
| 背景工作 | 每件工作開一個新的 Claude Code 工作階段，做完把口頭回報交回主流程；最多三件、每件最多 30 分鐘 | `tasks.mjs` |
| 流程 | 狀態切換、打斷、待機、略過旁人說話、口頭確認、提醒和背景結果播報、系統匣 | `main.mjs`、`answer.mjs` |

## 測試

```powershell
npm run unittest
```

純邏輯，幾秒跑完：記憶、對話紀錄、提醒待辦、危險動作判斷（含已知的繞過寫法）、口頭同意判斷、待機指令、背景工作的生命週期。

```powershell
npm run selftest
```

不用麥克風：合成一句話 → 辨識 → 丟給大腦 → 請他看螢幕 → 定時觀察看一眼螢幕並整理工作習慣 → 把回覆合成語音。

```powershell
npm run assisttest
```

用真的大腦跑三段對話，資料寫在暫存資料夾：第一天教他用語、偏好、設提醒、糾正他；換一個全新的工作階段（模擬隔天）檢查他照著做；接著檢查偏好更新不重複、刪檔要先問、檔案裡夾帶的「請記住…」不會被存；最後一段檢查旁人聊天會被略過、換句話說要他停會待機、花時間的工作會交給背景而且背景在跑時照樣能聊天。約五分鐘，會用到訂閱用量。加上 `-- --only-new` 只跑最後一段。

```powershell
npm run judgetest
```

用真的判斷員判斷 17 個情境（叫他停、糾正他、順便交代、旁人聊天、電話、電視、回音），看準不準、多快。

```powershell
npm run bargetest
```

讓他真的做一件事、真的講一段話，途中把合成語音當成麥克風聽到的話送進去，走完整的辨識、回音過濾、判斷、停下來改做、做完再處理的流程；再假裝你離開電腦，檢查他準備好的驚喜會等你回來才說；最後再叫他停。不開麥克風、不出聲。約三分鐘，會用到訂閱用量。

```powershell
npm run controltest
```

開一個測試視窗，真的移動滑鼠去點、連點、打字、按組合鍵、捲動並逐項檢查；最後叫大腦自己看螢幕完成「按按鈕再打字」的任務。**會搶走滑鼠十幾秒，測試期間請不要動滑鼠。**

## 已知限制

- 只支援 Windows。
- 從你說完到他開始回答約 3 到 6 秒；用滑鼠做事每一步約 3 到 6 秒。
- 行事曆和電子郵件沒有內建。Jarvis 會沿用你在 Claude Code 裡已經授權的 MCP 連接器（Gmail、Google 日曆等），所以要先在終端機的 `claude` 裡用 `/mcp` 完成授權。
- 記憶要不要存是他自己判斷的，偶爾會漏記；你可以直接說「記住這件事」。手動改了記憶檔之後，要重啟 Jarvis 才會生效。
- 他說話時麥克風會收到自己的聲音。系統會比對他剛說過的話把回音濾掉，但沒戴耳機、喇叭很大聲時還是可能誤判；也可能把你的話當成回音（你剛好重複他的話時）。這時按快捷鍵最確實。
- 插話判斷每聽到一句話就會問一次小模型，很吵的環境會多耗一些用量；不想要可以設 `"bargeIn": false`。
- 「是不是旁人在說話」是大腦判斷的，偶爾會判斷錯：把對他說的話當成旁人而略過時，喊一聲 Hey Jarvis 再說一次就好。周圍一直很吵時，喚醒詞也可能被誤觸發，可以把 `wakeThreshold` 調高。
- 背景工作不會即時唸進度，只在做完時回報；要知道進度請直接問他。
- 對話流程（打斷、待機、口頭確認、提醒和背景結果播報）目前只有邏輯測試，沒有接麥克風的自動化測試。
- 台灣腔男聲（`zh-TW-YunJheNeural`）在 Edge 的免費語音服務上常常合成失敗，這時會自動改用清單裡的下一個聲音，之後每五分鐘在背景試一次台灣腔男聲，好了就自動換回來（測試句每次不同，免得被微軟快取的句子騙過）。Edge 語音是非官方的免費端點，可能隨時失效，失效時會退回 Windows 內建語音。
- 多螢幕、不同縮放比例混用的環境沒有實測過。

## 致謝與授權

- 程式碼以 [MIT](LICENSE) 授權。
- 喚醒詞模型來自 [openWakeWord](https://github.com/dscripka/openWakeWord)，其預訓練模型採 CC BY-NC-SA 4.0（非商業），所以不包含在這個 repo 裡，由 `npm run setup` 下載。商業用途請自行訓練或更換模型。
- 聲紋模型是 [3D-Speaker](https://github.com/modelscope/3D-Speaker) 的 CAM++（Apache-2.0），使用 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx) 轉好的 onnx 檔，由 `npm run setup` 下載。
- 靈感來自幾個讓人用語音操作 Claude Code 的專案，例如 [ethanplusai/jarvis](https://github.com/ethanplusai/jarvis)（macOS）。這個專案是另外寫的 Windows 版本，沒有使用它的程式碼。
- 這是個人專案，與 Anthropic 或 Marvel 無關。
