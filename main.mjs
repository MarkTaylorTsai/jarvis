// Jarvis 主程式：系統匣、快捷鍵、聽 → 辨識 → 大腦 → 語音回報 的流程控制。
import { app, BrowserWindow, Tray, Menu, globalShortcut, ipcMain, nativeImage, screen, session, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { Stt } from './stt.mjs';
import { Tts, SentenceSplitter } from './tts.mjs';
import { Brain } from './brain.mjs';
import { Wake } from './wake.mjs';
import { captureScreens } from './screen.mjs';
import { Control } from './control.mjs';
import fs from 'node:fs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF_TEST = process.argv.includes('--self-test');
const CONTROL_TEST = process.argv.includes('--control-test');
const SHOT = process.argv.includes('--shot');   // 只截幾張畫面就結束（檢查介面用）

// 設定和資料固定放在 %APPDATA%\jarvis，不跟著 package.json 的名字變。
app.setPath('userData', path.join(app.getPath('appData'), 'jarvis'));
if (!app.requestSingleInstanceLock()) app.quit();

let cfg, win, tray, stt, tts, brain, wake, control;
let state = 'idle';            // idle | listening | thinking | speaking
let pendingConfirm = null;     // 等使用者口頭回答「可以嗎？」
let speakSeq = 0;              // 目前這一輪說話的編號；打斷時加一，舊的句子就不播了
let playChain = Promise.resolve();
let sentencesQueued = 0, sentencesPlayed = 0, turnDone = true;
let followUpTimer = null;

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const send = (channel, ...args) => { if (win && !win.isDestroyed()) win.webContents.send(channel, ...args); };

function setState(next, note) {
  state = next;
  send('state', next, note || '');
  if (tray) tray.setToolTip('Jarvis：' + { idle: '待命', listening: '聆聽中', thinking: '處理中', speaking: '說話中' }[next]);
}

// ── 說話 ──────────────────────────────────────────────────────────────
function say(text) {
  const seq = speakSeq;
  sentencesQueued++;
  const audio = tts.synth(text);            // 先開始合成，播放照順序排隊
  playChain = playChain.then(async () => {
    if (seq !== speakSeq) return;
    const buf = await audio;
    if (seq !== speakSeq) return;
    if (state !== 'listening') setState('speaking');
    send('caption', 'jarvis', text);
    await new Promise((resolve) => {
      const id = `${seq}-${sentencesQueued}-${Math.random()}`;
      const done = (_e, got) => { if (got === id) { ipcMain.off('played', done); clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => { ipcMain.off('played', done); resolve(); }, 60000);
      ipcMain.on('played', done);
      send('play', id, buf ? buf.toString('base64') : null, text);
    });
    sentencesPlayed++;
    afterSpeech();
  });
}

function afterSpeech() {
  if (sentencesPlayed < sentencesQueued || !turnDone || pendingConfirm) return;
  if (cfg.followUpSeconds > 0 && !SELF_TEST) listen(cfg.followUpSeconds);
  else setState('idle');
}

function hush() {
  speakSeq++;
  sentencesQueued = sentencesPlayed = 0;
  send('hush');
}

// ── 聽 ────────────────────────────────────────────────────────────────
function listen(waitSeconds = 12, afterWake = false) {
  clearTimeout(followUpTimer);
  setState('listening');
  send('listen', waitSeconds, afterWake);
}

// 待命時畫面端會一直送聲音過來，在這裡判斷有沒有人喊「Hey Jarvis」。
ipcMain.on('audio', (_e, bytes) => {
  if (!wake || state !== 'idle') return;
  const job = wake.push(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1));
  if (job) job.catch((e) => log('喚醒詞判斷失敗', e.message));
});

function onWake(score) {
  if (state !== 'idle') return;
  log('聽到 Hey Jarvis（' + score.toFixed(2) + '）');
  send('chime');
  listen(8, true);
}

ipcMain.on('silence', () => { if (state === 'listening' && !pendingConfirm) setState('idle'); });

ipcMain.on('utterance', async (_e, bytes) => {
  if (state !== 'listening') return;
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  setState('thinking', '辨識中');
  let heard;
  try {
    heard = await stt.transcribe(pcm);
  } catch (e) {
    log('辨識失敗', e.message);
    setState('idle', '語音辨識失敗');
    return;
  }
  log(`聽到（${heard.engine} ${heard.ms}ms）：${heard.text}`);
  if (!heard.text) { pendingConfirm ? listen() : setState('idle'); return; }
  send('caption', 'user', heard.text);

  if (pendingConfirm) {
    const yes = /^(好|可以|是|對|沒錯|確定|行|嗯|ok|okay|yes|sure|同意|做吧|去做)/i.test(heard.text.replace(/[\s，。,.!！]/g, ''))
      && !/不|別|否|no\b/i.test(heard.text);
    const resolve = pendingConfirm;
    pendingConfirm = null;
    setState('thinking');
    resolve(yes);
    return;
  }
  ask(heard.text);
});

function ask(text) {
  turnDone = false;
  sentencesQueued = sentencesPlayed = 0;
  setState('thinking');
  brain.send(text);
}

// ── 快捷鍵：待命時開始聽；其他時候打斷 ────────────────────────────────
async function onHotkey() {
  if (state === 'idle') { listen(); return; }
  if (state === 'listening') { send('stop-listening'); setState('idle'); return; }
  hush();
  if (pendingConfirm) { const r = pendingConfirm; pendingConfirm = null; r(false); }
  await brain.interrupt();
  turnDone = true;
  listen();
}

// ── 大腦 ──────────────────────────────────────────────────────────────
function startBrain() {
  brain = new Brain(cfg);
  brain.control = control;
  const splitter = new SentenceSplitter((s) => say(s));
  brain.on('text', (d) => splitter.push(d));
  brain.on('break', () => splitter.flush());
  const TOOL_LABEL = { look_at_screen: '看螢幕', mouse_click: '操作滑鼠', mouse_drag: '操作滑鼠', mouse_scroll: '操作滑鼠', type_text: '輸入文字', press_keys: '按鍵' };
  brain.on('tool', (name) => {
    const label = TOOL_LABEL[name.replace('mcp__jarvis__', '')] || name;
    send('activity', label);
    if (state !== 'speaking') setState('thinking', label);
  });
  brain.on('done', (r) => {
    splitter.flush();
    turnDone = true;
    if (!r.ok) say('這次沒有做完，原因是：' + String(r.error).slice(0, 80));
    if (sentencesQueued === 0) setState('idle');
    else afterSpeech();
  });
  brain.on('error', (e) => {
    log('大腦錯誤', e.message);
    turnDone = true;
    say('我這邊出了點問題，請再說一次。');
  });
  brain.on('closed', () => { log('大腦工作階段結束，重新啟動'); setTimeout(startBrain, 1000); });
  brain.confirm = (question) => new Promise((resolve) => {
    pendingConfirm = resolve;
    hush();
    const seq = speakSeq;
    say(question);
    playChain = playChain.then(() => { if (seq === speakSeq && pendingConfirm === resolve) listen(20); });
    setTimeout(() => { if (pendingConfirm === resolve) { pendingConfirm = null; resolve(false); } }, 90000);
  });
  brain.start();
}

// ── 視窗與系統匣 ──────────────────────────────────────────────────────
function createWindow() {
  const area = screen.getPrimaryDisplay().workArea;
  const w = 470, h = 226;
  win = new BrowserWindow({
    width: w, height: h, x: area.x + area.width - w - 16, y: area.y + area.height - h - 16,
    frame: false, transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true, show: !SELF_TEST && !SHOT && !CONTROL_TEST,
    webPreferences: { preload: path.join(HERE, 'preload.cjs'), backgroundThrottling: false },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  win.loadFile(path.join(HERE, 'web', 'index.html'));
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(HERE, 'web', 'icon.png'));
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `開始說話（${cfg.hotkey}）`, click: onHotkey },
    { label: '顯示／隱藏視窗', click: () => (win.isVisible() ? win.hide() : win.show()) },
    { label: '開啟設定檔', click: () => shell.openPath(cfg.file) },
    { type: 'separator' },
    { label: '結束 Jarvis', click: () => app.quit() },
  ]));
  tray.on('click', onHotkey);
}

app.whenReady().then(async () => {
  cfg = loadConfig(app.getPath('userData'));
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');
  stt = new Stt(cfg, log);
  tts = new Tts(cfg, log);
  control = new Control(HERE);
  const voiceReady = tts.pick().then((v) => log(v ? '語音：' + v : '語音：Edge 語音都不能用，改用 Windows 內建語音'));
  createWindow();
  if (SELF_TEST) {
    await voiceReady;
    const { selfTest } = await import('./selftest.mjs');
    const ok = await selfTest({ cfg, stt, tts, Brain, log, control });
    control.stop();
    stt.stop();
    app.exit(ok ? 0 : 1);
    return;
  }
  if (CONTROL_TEST) {
    const { controlTest } = await import('./controltest.mjs');
    const ok = await controlTest({ cfg, control, Brain, log, here: HERE, withBrain: !process.argv.includes('--no-brain') });
    control.stop();
    app.exit(ok ? 0 : 1);
    return;
  }
  if (SHOT) { await shots(); app.exit(0); return; }
  // 設定的快捷鍵被別的程式佔用時，依序試備用的，實際用到哪一個會顯示在視窗和系統匣。
  const wanted = cfg.hotkey;
  cfg.hotkey = [wanted, 'Control+Alt+J', 'Control+Shift+Space', 'Alt+F9'].find((k) => { try { return globalShortcut.register(k, onHotkey); } catch { return false; } }) || '';
  if (cfg.hotkey !== wanted) log(cfg.hotkey ? '快捷鍵 ' + wanted + ' 被佔用，改用 ' + cfg.hotkey : '沒有可用的快捷鍵，請點系統匣圖示開始說話');
  createTray();
  // 登入後自動啟動（還沒打包，所以要連同專案資料夾一起登記）。
  app.setLoginItemSettings({ openAtLogin: !!cfg.autoStart, path: process.execPath, args: [HERE] });
  startBrain();
  if (cfg.wakeWord) {
    try {
      wake = new Wake(path.join(HERE, 'models'), { threshold: cfg.wakeThreshold, onWake });
      await wake.load();
    } catch (e) { wake = null; log('喚醒詞模型載入失敗（先執行 npm run setup 下載模型）：' + e.message); }
  }
  const pretty = (k) => k.replace(/Control/, 'Ctrl').toUpperCase();
  const info = () => send('info', { model: cfg.model.replace(/^claude-/, '').replace('-', ' ').replace(/-/g, '.').toUpperCase(), hotkey: cfg.hotkey ? pretty(cfg.hotkey) : '', wake: !!wake, robot: !!cfg.robotEffect });
  win.webContents.isLoading() ? win.webContents.once('did-finish-load', info) : info();
  const engine = await stt.start();
  send('engine', engine);
  stt.onEngine = (e) => send('engine', e);
  setState('idle', wake ? '說 Hey Jarvis' : (cfg.hotkey ? '按 ' + pretty(cfg.hotkey) + ' 說話' : '點系統匣圖示說話'));
  log(`Jarvis 就緒。按 ${cfg.hotkey} 開始說話。`);
});

// 檢查介面用：四種狀態各截一張圖存到 shots/。
async function shots() {
  const dir = path.join(HERE, 'shots');
  fs.mkdirSync(dir, { recursive: true });
  win.showInactive();
  await new Promise((r) => setTimeout(r, 1500));
  send('info', { model: 'OPUS 5.5', hotkey: 'CTRL+ALT+J', wake: 'preview' });
  send('engine', 'remote');
  const steps = [['idle', '說 Hey Jarvis', '', ''], ['listening', '', '', ''], ['thinking', 'Bash', '幫我看一下公司網站現在正不正常', ''], ['speaking', '', '幫我看一下公司網站現在正不正常', '網站正常，登入頁回應兩百，三個模型也都在線上。需要我順便看一下今天的使用紀錄嗎？']];
  // 順便把反應爐圖形存成系統匣圖示
  const icon = await win.webContents.executeJavaScript("document.getElementById('reactor').toDataURL('image/png')");
  fs.writeFileSync(path.join(HERE, 'web', 'icon.png'), Buffer.from(icon.split(',')[1], 'base64'));
  for (const [st, note, user, reply] of steps) {
    if (user) send('caption', 'user', user);
    if (reply) send('caption', 'jarvis', reply);
    send('state', st, note);
    await new Promise((r) => setTimeout(r, 900));
    fs.writeFileSync(path.join(dir, st + '.png'), (await win.webContents.capturePage()).toPNG());
  }
}

app.on('second-instance', () => { if (win) win.show(); });
app.on('window-all-closed', (e) => e.preventDefault());
app.on('will-quit', () => { globalShortcut.unregisterAll(); stt?.stop(); brain?.stop(); control?.stop(); });
