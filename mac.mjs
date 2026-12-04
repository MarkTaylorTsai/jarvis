// macOS 才需要的幾件事：找得到 Homebrew 的指令、系統權限的說明、登入後自動啟動。
// 這裡不引用 Electron，單元測試可以直接跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const IS_MAC = process.platform === 'darwin';

// 從 Finder 或登入項目啟動時，PATH 只有系統內建的幾個資料夾，找不到 Homebrew 裝的 ffmpeg、cloudflared。補上常見的位置。
export function fixPath(env = process.env, home = os.homedir(), platform = process.platform) {
  if (platform !== 'darwin') return env.PATH;
  const have = String(env.PATH || '').split(':').filter(Boolean);
  for (const d of ['/opt/homebrew/bin', '/usr/local/bin', path.posix.join(home, '.local', 'bin')]) if (!have.includes(d)) have.push(d);
  env.PATH = have.join(':');
  return env.PATH;
}

// ── 登入後自動啟動：在 ~/Library/LaunchAgents 放一個登入項目 ─────────────
export const AGENT_LABEL = 'com.jarvis.assistant';
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// log：他的紀錄寫到哪個檔案（由系統啟動時沒有終端機可以看）
// KeepAlive：當掉（不是正常結束）就由系統重新開起來，最快 30 秒一次；你自己按結束不會被叫回來。
export function agentPlist(exe, dir, log) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(exe)}</string>
    <string>${xml(dir)}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}.err</string>
</dict>
</plist>
`;
}

// on：要不要自動啟動。只在內容有變的時候才寫檔。回傳有沒有動到檔案。
export function setAutoStart(on, { exe, dir, home = os.homedir(), log = path.join(home, '.jarvis', 'jarvis.log') }) {
  const file = path.join(home, 'Library', 'LaunchAgents', AGENT_LABEL + '.plist');
  let old = null;
  try { old = fs.readFileSync(file, 'utf8'); } catch {}
  if (!on) {
    if (old === null) return false;
    fs.rmSync(file, { force: true });
    return true;
  }
  const want = agentPlist(exe, dir, log);
  if (old === want) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, want);
  return true;
}

// ── 系統權限 ─────────────────────────────────────────────────────────────
// 從終端機啟動時，macOS 把權限算在那個終端機頭上；從登入項目啟動時算在 Electron 頭上。
export const WHERE = '系統設定 → 隱私權與安全性';
export const NEED = {
  mic: `macOS 還沒允許 Jarvis 用麥克風，所以他聽不到你說話。請到「${WHERE} → 麥克風」把 Electron（從終端機啟動的話是那個終端機）打開，再重新啟動 Jarvis。`,
  screen: `macOS 還沒允許 Jarvis 看螢幕。請使用者到「${WHERE} → 螢幕與系統錄音」把 Electron（從終端機啟動的話是那個終端機）打開，然後重新啟動 Jarvis。`,
};
export const SETTINGS_URL = {
  mic: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  access: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
};
