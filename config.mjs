// 設定：預設值在這裡，使用者可在 %APPDATA%\jarvis\config.json 覆寫任何一項。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULTS = {
  userName: '',                       // Jarvis 怎麼稱呼你，留空就不特別稱呼
  hotkey: 'Control+Alt+J',            // 按一下開始聽；Jarvis 說話或做事時按一下會打斷他
  model: 'claude-opus-5-5',           // 大腦用的模型（走 Claude 訂閱用量）
  autoStart: false,                   // 設成 true：登入 Windows 後自動啟動
  cwd: os.homedir(),                  // Jarvis 做事的資料夾
  wakeWord: true,                     // 待命時聽「Hey Jarvis」（在這台電腦上判斷，聲音不外送）
  wakeThreshold: 0.5,                 // 0 到 1，越高越不容易誤觸發、也越不容易叫醒
  followUpSeconds: 8,                 // 說完之後繼續聽你接話的秒數，0 = 不接續
  // Edge 語音，照順序試，用第一個合成得出來的；全部失敗才用 Windows 內建語音。
  voices: ['zh-TW-YunJheNeural', 'zh-CN-YunjianNeural', 'zh-CN-YunxiNeural'],
  voiceRate: '+33%',                  // 比原本的 +6% 快 1.25 倍
  voicePitch: '-8Hz',                 // 壓低一點比較沉穩
  robotEffect: true,                  // 加一層金屬感的機器人音效
  terms: ['Jarvis', 'Claude', 'Claude Code', 'GitHub'], // 給語音辨識參考的專有名詞
  // 選用：自己架的語音辨識伺服器（OpenAI 相容的 /v1/chat/completions，音訊用 audio_url 傳，例如 vLLM 跑 Qwen3-ASR）。
  // 透過 ssh 把遠端只聽本機的埠轉過來；金鑰只讀進記憶體，不寫到這台電腦。沒設定就一律用本機 Whisper。
  remoteAsr: {
    enabled: false,
    host: '',                         // 例如 'me@gpu-box'
    key: '',                          // ssh 私鑰的路徑
    remotePort: 8000,                 // 遠端機器上語音辨識伺服器的埠
    localPort: 28782,                 // 轉到這台電腦的埠
    model: '',                        // 伺服器上的模型名稱
    tokenFile: '',                    // 遠端機器上存 API 金鑰的檔案（相對於家目錄），沒有就留空
  },
  localModel: 'Xenova/whisper-small', // 在這台電腦上辨識用的模型（第一次會自動下載）
};

export function loadConfig(userDataDir) {
  const file = path.join(userDataDir, 'config.json');
  let user = {};
  try {
    user = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('config.json 讀不懂，改用預設值：', e.message);
  }
  return { ...DEFAULTS, ...user, remoteAsr: { ...DEFAULTS.remoteAsr, ...(user.remoteAsr || {}) }, file };
}
