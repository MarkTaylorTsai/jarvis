// 滑鼠鍵盤小幫手用到、但不需要 Electron 的部分：按鍵代碼表、macOS 小幫手的編譯。
// 分出來是為了讓 npm run setup 和單元測試可以直接用。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Windows 的虛擬按鍵代碼
const VK = {
  ctrl: 17, control: 17, alt: 18, shift: 16, win: 91, enter: 13, return: 13, tab: 9, esc: 27, escape: 27, space: 32,
  backspace: 8, delete: 46, del: 46, insert: 45, home: 36, end: 35, pageup: 33, pagedown: 34,
  left: 37, up: 38, right: 39, down: 40, printscreen: 44,
  '-': 189, '=': 187, ',': 188, '.': 190, '/': 191, ';': 186, "'": 222, '[': 219, ']': 221, '\\': 220, '`': 192,
};
for (let i = 1; i <= 12; i++) VK['f' + i] = 111 + i;

// macOS 的按鍵代碼（美式鍵盤的位置）。cmd 也可以寫成 command、win、meta；alt 就是 option。
const MAC = {
  cmd: 55, command: 55, win: 55, meta: 55, shift: 56, alt: 58, option: 58, opt: 58, ctrl: 59, control: 59, fn: 63,
  // Mac 鍵盤上印著 delete 的那顆是往回刪（51）；往前刪（117）寫成 del 或 forwarddelete。
  enter: 36, return: 36, tab: 48, space: 49, backspace: 51, delete: 51, esc: 53, escape: 53, del: 117, forwarddelete: 117,
  home: 115, end: 119, pageup: 116, pagedown: 121, left: 123, right: 124, down: 125, up: 126,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  1: 18, 2: 19, 3: 20, 4: 21, 6: 22, 5: 23, '=': 24, 9: 25, 7: 26, '-': 27, 8: 28, 0: 29, ']': 30, o: 31, u: 32, '[': 33,
  i: 34, p: 35, l: 37, j: 38, "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, '`': 50,
};

// 'ctrl+s' → 這個系統的按鍵代碼。不認得的鍵直接報錯，不要亂按。
export function keyCodes(combo, platform = process.platform) {
  const mac = platform === 'darwin';
  const codes = String(combo).toLowerCase().split('+').map((k) => k.trim()).filter(Boolean).map((k) => {
    if (mac) { if (Object.hasOwn(MAC, k)) return MAC[k]; }
    else if (VK[k]) return VK[k];
    else if (/^[a-z0-9]$/.test(k)) return k.toUpperCase().charCodeAt(0);
    throw new Error('不認得的按鍵：' + k);
  });
  if (!codes.length || codes.length > 5) throw new Error('按鍵組合不對：' + combo);
  return codes;
}

export const NO_ACCESS = 'macOS 還沒允許 Jarvis 控制滑鼠鍵盤，所以這一步沒有執行。請使用者到「系統設定 → 隱私權與安全性 → 輔助使用」，把 Electron（從終端機啟動的話是那個終端機）打開，再說一次。';

// macOS 的小幫手是一支 Swift 小程式，第一次用（或原始碼更新後）要先編譯，需要 Xcode Command Line Tools。
export function buildMacHelper(dir) {
  const src = path.join(dir, 'input-helper.swift'), out = path.join(dir, 'bin', 'input-helper');
  try { if (fs.statSync(out).mtimeMs >= fs.statSync(src).mtimeMs) return Promise.resolve(out); } catch {}
  fs.mkdirSync(path.dirname(out), { recursive: true });
  return new Promise((resolve, reject) => {
    execFile('swiftc', ['-O', src, '-o', out], { timeout: 180000 }, (err, _out, stderr) => {
      if (!err) return resolve(out);
      reject(new Error(err.code === 'ENOENT' || /xcode-select|no developer tools/i.test(stderr)
        ? '這台 Mac 還沒裝 Xcode Command Line Tools，滑鼠鍵盤小幫手編譯不了。請在終端機執行 xcode-select --install，裝好再試。'
        : '滑鼠鍵盤小幫手編譯失敗：' + String(stderr || err.message).trim().split('\n')[0].slice(0, 200)));
    });
  });
}
