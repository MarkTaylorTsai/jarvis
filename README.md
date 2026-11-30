# Jarvis — Windows 上的 Claude Code 語音助理

> A Windows voice assistant for Claude Code. Say "Hey Jarvis", talk to it like a person, and it does the work — it can see your screen, use the mouse and keyboard, run commands — then reports back by voice. Runs on your own Claude subscription (no API key). The assistant speaks Traditional Chinese by default; the persona is one function you can edit.

說「Hey Jarvis」，像跟人講話一樣交代事情，他會動手去做，做完用語音回報。大腦是你已經登入的 Claude Code，走你的 Claude 訂閱用量，不需要 API key。

![待命畫面](docs/hud-standby.png)
![回報中的畫面](docs/hud-speaking.png)

## 他能做什麼

- **聽**：喊「Hey Jarvis」或按 `Ctrl+Alt+J` 開始說話，說完停頓約一秒他就接手；他說完後會再聽 8 秒，可以直接接話。
- **做**：完整的 Claude Code 能力（讀寫檔案、執行指令、上網查資料、你設定好的 MCP 工具）。
- **看螢幕**：你說「你看這個錯誤」「這個畫面是什麼」時，他會截一張當下的畫面再回答。只在需要時截，不會在背景一直截。
- **操作滑鼠鍵盤**：點擊、連點、拖曳、捲動、打字、按快捷鍵。能用指令做完的事他會優先用指令，非用畫面操作不可時才動滑鼠。
- **說**：一句一句邊生成邊唸，低沉男聲加一點機器人音效。
- **打斷**：他在說話或做事時按 `Ctrl+Alt+J` 就停；他在操作滑鼠時，你自己一動滑鼠他也會停手。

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

`npm run setup` 會裝好 Electron 執行檔，並下載 openWakeWord 的「Hey Jarvis」模型（約 4 MB）。第一次用本機語音辨識時，還會自動下載 Whisper 模型（約 250 MB）。

## 安全須知（請先看）

Jarvis 能做你坐在電腦前能做的事，請在你信任的環境使用。

- **會先口頭問你的動作**：刪除檔案、`git push`、發布、ssh、關機、結束程序、會送出或改動資料的 MCP 工具。他會問「可以嗎？」，聽到「好／可以」才做，90 秒沒回答就當作不同意。規則在 `brain.mjs` 的 `RISKY_SHELL` 和 `RISKY_MCP`，是字面比對，**不保證攔得到所有危險動作**。
- **滑鼠鍵盤不會逐次確認**：每點一下都問就沒辦法用了。他被要求在按「送出／刪除／付款」這類按鈕前先問你、不輸入密碼和卡號、不做交易，但這是寫在提示詞裡的要求，不是硬性限制。
- **截圖會送給 Claude**：看螢幕時，當下的畫面會成為對話內容。螢幕上有敏感資料時請留意。
- **喚醒詞在本機判斷**：待命時麥克風的聲音只在這台電腦上比對，不會送出去。喚醒之後你說的那句話才會被辨識。
- 用量會算在你的 Claude 訂閱上；看螢幕和操作滑鼠每一步都帶截圖，比純對話耗得多。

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
  "autoStart": true
}
```

| 項目 | 說明 |
|---|---|
| `model` | 大腦用的模型，預設 `claude-opus-5-5`；想反應快一點可改 `sonnet` |
| `cwd` | Jarvis 做事的資料夾，預設是你的家目錄 |
| `wakeWord`／`wakeThreshold` | 是否聽「Hey Jarvis」；門檻 0 到 1，調低比較容易叫醒 |
| `voices`／`voiceRate`／`voicePitch` | Edge 語音清單（照順序用第一個能用的）、語速、音調 |
| `robotEffect` | 機器人音效開關 |
| `autoStart` | 登入 Windows 後自動啟動 |
| `terms` | 給語音辨識參考的專有名詞 |
| `remoteAsr` | 選用：自己架的語音辨識伺服器，見下方 |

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

## 組成

| 環節 | 做法 | 檔案 |
|---|---|---|
| 喚醒 | openWakeWord 的 Hey Jarvis 模型，用 onnxruntime 在本機判斷 | `wake.mjs` |
| 聽 | 麥克風 16 kHz，用音量判斷你說完了沒 | `web/app.js` |
| 辨識 | 本機 Whisper（transformers.js），或選用的遠端伺服器；輸出轉成台灣繁體 | `stt.mjs` |
| 大腦 | Claude Agent SDK 開一個長駐的 Claude Code 工作階段；啟動前會清掉 `ANTHROPIC_*` 環境變數，確保走訂閱而不是 API 計費 | `brain.mjs` |
| 看螢幕 | Electron `desktopCapturer` 截滑鼠所在的螢幕 | `screen.mjs` |
| 動手 | 常駐的 PowerShell 小幫手呼叫 `user32`；打字用貼上的方式，貼完還原剪貼簿 | `control.mjs`、`input-helper.ps1` |
| 說 | Edge 的線上語音，失敗時用 Windows 內建語音 | `tts.mjs` |
| 流程 | 狀態切換、打斷、口頭確認、系統匣 | `main.mjs` |

## 測試

```powershell
npm run selftest
```

不用麥克風：合成一句話 → 辨識 → 丟給大腦 → 請他看螢幕 → 把回覆合成語音。

```powershell
npm run controltest
```

開一個測試視窗，真的移動滑鼠去點、連點、打字、按組合鍵、捲動並逐項檢查；最後叫大腦自己看螢幕完成「按按鈕再打字」的任務。測試期間請不要動滑鼠。

## 已知限制

- 只支援 Windows。
- 從你說完到他開始回答約 5 秒；用滑鼠做事每一步約 3 到 6 秒。
- 台灣腔男聲（`zh-TW-YunJheNeural`）在 Edge 的免費語音服務上常常合成失敗，這時會自動改用清單裡的下一個聲音。
- Edge 語音是非官方的免費端點，可能隨時失效；失效時會退回 Windows 內建語音。
- 他說話時不會聽喚醒詞（避免聽到自己的聲音），要打斷請按快捷鍵。

## 致謝與授權

- 程式碼以 [MIT](LICENSE) 授權。
- 喚醒詞模型來自 [openWakeWord](https://github.com/dscripka/openWakeWord)，其預訓練模型採 CC BY-NC-SA 4.0（非商業），所以不包含在這個 repo 裡，由 `npm run setup` 下載。商業用途請自行訓練或更換模型。
- 靈感來自幾個讓人用語音操作 Claude Code 的專案，例如 [ethanplusai/jarvis](https://github.com/ethanplusai/jarvis)（macOS）。這個專案是另外寫的 Windows 版本，沒有使用它的程式碼。
- 這是個人專案，與 Anthropic 或 Marvel 無關。
