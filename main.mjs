// Jarvis 主程式：系統匣、快捷鍵、聽 → 辨識 → 大腦 → 語音回報 的流程控制。
import { app, BrowserWindow, Tray, Menu, Notification, clipboard, globalShortcut, ipcMain, nativeImage, powerMonitor, screen, session, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { Stt } from './stt.mjs';
import { Tts, SentenceSplitter } from './tts.mjs';
import { Brain } from './brain.mjs';
import { Wake } from './wake.mjs';
import { captureScreens } from './screen.mjs';
import { Control } from './control.mjs';
import { Memory } from './memory.mjs';
import { Journal } from './journal.mjs';
import { Planner } from './planner.mjs';
import { readAnswer, isStandby } from './answer.mjs';
import { Tasks } from './tasks.mjs';
import { Judge, isEcho, overheardPrompt, verdictText } from './judge.mjs';
import { Observer } from './observer.mjs';
import { Presence } from './presence.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { EventEmitter } from 'node:events';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF_TEST = process.argv.includes('--self-test');
const CONTROL_TEST = process.argv.includes('--control-test');
const SHOT = process.argv.includes('--shot');   // 只截幾張畫面就結束（檢查介面用）
const BARGE_TEST = process.argv.includes('--barge-test');   // 用合成語音測插話流程（npm run bargetest）
const TESTING = SELF_TEST || CONTROL_TEST || SHOT || BARGE_TEST || process.argv.includes('--assist-test');

// 設定和資料固定放在 %APPDATA%\jarvis，不跟著 package.json 的名字變。
// 測試模式的瀏覽器暫存放到別處，正在跑的 Jarvis 不用關也能測。
const DATA_DIR = path.join(app.getPath('appData'), 'jarvis');
app.setPath('userData', TESTING ? path.join(os.tmpdir(), 'jarvis-test-profile') : DATA_DIR);
const GOT_LOCK = TESTING || app.requestSingleInstanceLock();
if (!GOT_LOCK) app.quit();

let cfg, win, tray, stt, tts, brain, wake, control, assist, tasks, observer, presence;
let holding = null;            // 主動開口的這一輪：大腦的話先收著，確定你在電腦前才唸
let pendingSurprise = null;    // 準備好、但你不在電腦前而還沒說的話：{ lines, at }
const dueQueue = [];           // 還沒唸的提醒和背景工作結果（Jarvis 正在忙時先排著）：{ kind, item }
let state = 'idle';            // idle | listening | thinking | speaking
let listenMode = 'direct';     // direct：你喊了他或按了快捷鍵；followup：他說完話後順便聽你接話；confirm：等你回答可以嗎
let skipped = false;           // 這一輪大腦判斷是旁人在說話，略過不回應
let confirm = null;            // 正在等使用者口頭回答「可以嗎？」：{ resolve, tries, timer }
let speakSeq = 0;              // 目前這一輪說話的編號；打斷時加一，舊的句子就不播了
let playChain = Promise.resolve();
let sentencesQueued = 0, sentencesPlayed = 0, turnDone = true;
let accepting = true;          // 被打斷之後設成 false：大腦殘留的文字不再唸，直到使用者說下一句
let noFollowUp = false;        // 唸提醒時不要接著開麥克風
let resetSpeech = () => {};    // 清掉還沒唸的半句話（startBrain 設定）
let brainFails = 0;            // 大腦連續啟動失敗的次數

const probe = new EventEmitter();   // 給測試看流程走到哪裡，平常沒有人聽
const log = (...a) => console.log(new Date().toLocaleTimeString('zh-TW', { hour12: false }), ...a);
const send = (channel, ...args) => { if (win && !win.isDestroyed()) win.webContents.send(channel, ...args); };

function trayTip() {
  const n = tasks?.running().length || 0;
  if (tray) tray.setToolTip('Jarvis：' + { idle: '待命', listening: '聆聽中', thinking: '處理中', speaking: '說話中' }[state] + (n ? `・背景 ${n} 件工作` : ''));
}

function setState(next, note) {
  state = next;
  send('state', next, note || '');
  trayTip();
  if (next === 'idle' && dueQueue.length) setImmediate(deliverDue);
  updateBarge();
}

// ── 插話：他在處理或說話時麥克風照樣開著，聽到的話交給小模型判斷要怎麼辦 ──────────
let judge = null;
let bargeOn = false;
let doing = '';                // 他現在在做什麼（顯示在畫面上的那個標籤）
let lastUser = '';             // 你上一句交代他的話
let spoken = [];               // 最近唸出去的句子：{ at, text }，用來認出喇叭的回音
let standbyWanted = false;     // 這一輪你叫他待機了
let lastOverheardTurn = false; // 上一輪是在處理「忙的時候聽到的話」
let overheard = [];            // 他忙的時候聽到、還沒交給大腦的每一句話：{ text, verdict }（判斷員說不理的也留著）

const bargeWanted = () => !!judge && (state === 'thinking' || state === 'speaking') && !confirm;
function updateBarge() {
  const want = bargeWanted();
  if (want !== bargeOn) { bargeOn = want; if (!BARGE_TEST) send('barge', want); }   // 測試時不開真的麥克風
}
function recentSpoken() {
  const cut = Date.now() - 30000;
  spoken = spoken.filter((s) => s.at > cut);
  return spoken.map((s) => s.text).join('');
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
    spoken.push({ at: Date.now() + 15000, text });
    probe.emit('said', text);   // 唸完之後的回音也要認得，所以多算一點時間
    await new Promise((resolve) => {
      const id = `${seq}-${sentencesQueued}-${Math.random()}`;
      const done = (_e, got) => { if (got === id) { ipcMain.off('played', done); clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => { ipcMain.off('played', done); resolve(); }, 60000);
      ipcMain.on('played', done);
      send('play', id, buf ? buf.toString('base64') : null, text, seq);
    });
    if (seq !== speakSeq) return;           // 播到一半被打斷：這句不算數
    sentencesPlayed++;
    afterSpeech();
  }).catch((e) => log('播放失敗', e.message));
}

function afterSpeech() {
  if (sentencesPlayed < sentencesQueued || !turnDone || confirm) return;
  if (runLater()) return;
  if (noFollowUp) { noFollowUp = false; setState('idle'); return; }
  if (cfg.followUpSeconds > 0 && !SELF_TEST) listen(cfg.followUpSeconds, false, 'followup');
  else setState('idle');
}

function hush() {
  speakSeq++;
  tts.cancel();
  sentencesQueued = sentencesPlayed = 0;
  resetSpeech();
  send('hush', speakSeq);
}

// ── 聽 ────────────────────────────────────────────────────────────────
// skipStart：開頭先略過約四分之一秒（剛響過提示音、或 Jarvis 自己的話尾還在）。
function listen(waitSeconds = 12, skipStart = false, mode = 'direct') {
  listenMode = confirm ? 'confirm' : mode;
  setState('listening');
  send('listen', waitSeconds, skipStart);
}

// 待命時畫面端會一直送聲音過來，在這裡判斷有沒有人喊「Hey Jarvis」。
ipcMain.on('audio', (_e, bytes) => {
  if (!wake || state !== 'idle') return;
  const job = wake.push(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1));
  if (job) job.catch((e) => log('喚醒詞判斷失敗', e.message));
});

// 他忙的時候聽到的每一句話（回音除外）都記下來，連判斷員判斷成「不理」的也是，
// 這一輪做完時全部交給大腦，由大腦自己決定要不要處理。判斷員漏判了，大腦還有機會接住。
// 不開新的一輪，只讓大腦在下一則訊息開頭看到（待機、被打斷時用）。
function noteOverheard() {
  if (!overheard.length) return;
  brain?.note('你剛才忙的時候麥克風還聽到：' + overheard.splice(0).map((h) => `「${h.text}」（${verdictText(h.verdict)}）`).join(''));
}

// 這一輪做完了：把剛才忙的時候聽到的話交給大腦。全部都不是對他說的，他會回〔略過〕，不出聲。
function runLater() {
  if (!overheard.length) return false;
  if (standbyWanted) { noteOverheard(); return false; }   // 你叫他待機了：只讓他知道，不再開口
  // 很吵的環境：上一輪處理的就是聽到的話，這次又全是判斷員覺得不相干的，只讓他知道，不再多開一輪。
  if (lastOverheardTurn && overheard.every((h) => h.verdict === 'IGNORE')) { noteOverheard(); return false; }
  const items = overheard.splice(0);
  log('交給大腦：剛才忙的時候聽到 ' + items.length + ' 句');
  const asked = items.filter((h) => h.verdict === 'LATER');
  send('caption', 'user', asked.length ? asked.map((h) => h.text).join('；') : '〔剛才聽到的話〕');
  ask(overheardPrompt(items), { overheard: true });
  return true;
}

// 停下正在說的話和正在做的事。等大腦真的停好（收到這一輪的結束），下一輪才不會跟殘留的結果混在一起。
async function cutOff() {
  accepting = false;
  holding = null;
  send('stop-listening');
  hush();
  settleConfirm(false);
  noFollowUp = false;
  await brain.interrupt();
  const until = Date.now() + 4000;
  while (brain.busy && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  turnDone = true;
}

ipcMain.on('barge-utterance', async (_e, bytes) => {
  if (!bargeOn) return;
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  let heard;
  try { heard = await stt.transcribe(pcm); } catch (e) { log('插話辨識失敗', e.message); return; }
  const text = (heard.text || '').trim();
  if (!text) return;
  if (isEcho(text, recentSpoken())) { log('插話：是自己的回音，略過「' + text + '」'); probe.emit('echo', text); return; }
  if (state === 'idle' || (state === 'listening' && !confirm)) {   // 辨識的這段時間他剛好忙完了：當成一般的話
    send('stop-listening');
    send('caption', 'user', text);
    if (isStandby(text)) standby(); else ask(text, { followUp: true });
    return;
  }
  // 聽到這句的時候他在幹嘛：在說話就記下正在說的那句，大腦才看得出你是不是在回應他
  const item = { text, verdict: '', saying: state === 'speaking' ? (spoken[spoken.length - 1]?.text || '') : '', doing: state === 'speaking' ? '' : (doing || '處理中') };
  overheard.push(item);                                              // 先記下來，不管後面判斷成什麼
  if (!bargeWanted()) return;
  const action = isStandby(text) ? 'STOP' : await judge.decide({ doing, saying: recentSpoken().slice(-160), lastUser, heard: text, earlier: overheard.slice(0, -1).slice(-3) });
  item.verdict = action;
  log(`插話（${heard.ms}ms 辨識）「${text}」→ ${action}`);
  probe.emit('decision', { text, action });
  if (!bargeWanted()) { if (state === 'idle') runLater(); return; }  // 判斷的這段時間他忙完了
  const i = overheard.indexOf(item);
  if (i < 0) return;                                                 // 這句已經交給大腦了
  if (action === 'STOP') {
    overheard.splice(i, 1);
    send('caption', 'user', text);
    await cutOff();
    standby();
  } else if (action === 'CUT_IN') {
    overheard.splice(i, 1);
    send('caption', 'user', text);
    await cutOff();
    noteOverheard();
    brain.note('使用者剛才打斷了你，你原本在做的事已經停下來了，接著他說了下面這句');
    ask(text);
  } else if (action === 'LATER') {
    send('caption', 'detail', '等一下處理：' + text);
  }
});

function onWake(score) {
  if (state !== 'idle') return;
  log('聽到 Hey Jarvis（' + score.toFixed(2) + '）');
  send('chime');
  listen(8, true);
}

// ── 口頭確認 ──────────────────────────────────────────────────────────
function settleConfirm(value) {
  if (!confirm) return;
  const c = confirm;
  confirm = null;
  clearTimeout(c.timer);
  c.resolve(value);
}

// 答得不清楚：再問一次；第二次還是不清楚就當作不同意。
function unclearAnswer() {
  if (!confirm) return;
  if (confirm.tries >= 1) { settleConfirm(false); setState('thinking'); return; }
  confirm.tries++;
  const mine = confirm, seq = speakSeq;
  say('我沒聽清楚。要執行請說「可以」，不要請說「不要」。');
  playChain = playChain.then(() => { if (seq === speakSeq && confirm === mine) listen(15, true); });
}

ipcMain.on('silence', () => {
  if (state !== 'listening') return;
  if (confirm) unclearAnswer();           // 問了沒人回：再問一次，還是沒有就不做
  else setState('idle');
});

ipcMain.on('utterance', async (_e, bytes) => {
  if (state !== 'listening') return;
  const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  setState('thinking', '辨識中');
  let heard;
  try {
    heard = await stt.transcribe(pcm);
  } catch (e) {
    log('辨識失敗', e.message);
    if (confirm) { settleConfirm(false); setState('thinking'); } else setState('idle', '語音辨識失敗');
    return;
  }
  log(`聽到（${heard.engine} ${heard.ms}ms）：${heard.text}`);
  if (state !== 'thinking') return;       // 辨識期間被快捷鍵打斷了
  if (confirm) {
    const answer = heard.text ? readAnswer(heard.text) : 'unclear';
    if (heard.text) send('caption', 'user', heard.text);
    if (answer === 'unclear') { unclearAnswer(); return; }
    settleConfirm(answer === 'yes');
    setState('thinking');
    return;
  }
  if (!heard.text) { setState('idle'); return; }
  send('caption', 'user', heard.text);
  if (isStandby(heard.text)) { standby(); return; }
  ask(heard.text, { followUp: listenMode === 'followup' });
});

function ask(text, opts = {}) {
  probe.emit('ask', { text, opts });
  lastUser = opts.overheard || opts.proactive ? lastUser : text;
  holding = opts.proactive ? [] : null;
  if (pendingSurprise && !opts.proactive && !opts.overheard) dropSurprise('使用者回來後先跟你說了別的事');
  // 最近看過一眼螢幕的話，讓大腦知道你剛才在做什麼（每次觀察只講一次）。
  const o = observer?.last;
  if (o && !o.noted && Date.now() - o.at < 40 * 60000) { o.noted = true; brain.note(`你 ${Math.round((Date.now() - o.at) / 60000)} 分鐘前看了一眼螢幕：使用者在${o.activity}`); }
  lastOverheardTurn = !!opts.overheard;
  standbyWanted = false;
  doing = '';
  accepting = true;
  resetSpeech();
  turnDone = false;
  noFollowUp = false;
  skipped = false;
  sentencesQueued = sentencesPlayed = 0;
  setState('thinking');
  brain.send(text, opts);
}

// 你說「待機」：不等大腦，馬上回一聲就停止聆聽，直到你再喊 Hey Jarvis 或按快捷鍵。
function standby() {
  log('待機');
  standbyWanted = true;
  noteOverheard();
  brain?.note('使用者剛才叫你待機，系統已經讓你待機了');
  turnDone = true;
  noFollowUp = true;
  sentencesQueued = sentencesPlayed = 0;
  say('好。');
}

// ── 快捷鍵：待命時開始聽；其他時候打斷 ────────────────────────────────
async function onHotkey() {
  if (state === 'idle') { listen(); return; }
  if (state === 'listening' && !confirm) { send('stop-listening'); setState('idle'); return; }
  // 正在說話、做事、或在等你回答「可以嗎」：全部停下來，沒同意的動作一律不做。
  await cutOff();
  noteOverheard();
  listen();
}

// ── 個人助理：記憶、對話紀錄、提醒待辦，以及剪貼簿／通知／開啟 ──────────
function notify(title, body) {
  try {
    if (!Notification.isSupported()) return;
    new Notification({ title, body: String(body).slice(0, 300), icon: path.join(HERE, 'web', 'icon.png') }).show();
  } catch (e) { log('通知失敗', e.message); }
}

// 直接打開不會執行程式的檔案類型；其他副檔名（程式、腳本、捷徑、不認得的）都先口頭問過。
const SAFE_OPEN = /\.(txt|md|log|csv|tsv|json|xml|ya?ml|pdf|docx?|xlsx?|pptx?|odt|ods|odp|rtf|png|jpe?g|gif|webp|bmp|svg|ico|mp3|wav|m4a|flac|ogg|mp4|mkv|mov|webm|avi|zip|7z|html?)$/i;

function makeAssist(dir, onDue) {
  const host = {
    readClipboard: async () => clipboard.readText(),
    writeClipboard: async (t) => clipboard.writeText(t),
    notify: async (title, body) => notify(title, body),
    open: async (target) => {
      if (/^https?:\/\//i.test(target)) { await shell.openExternal(target); return '已用瀏覽器打開。'; }
      if (/^[a-z][a-z0-9+.-]{1,}:/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) throw new Error('只能打開 http 或 https 的網址。');
      if (!fs.existsSync(target)) throw new Error('找不到這個路徑：' + target);
      if (cfg.confirm !== 'bypass' && !fs.statSync(target).isDirectory() && !SAFE_OPEN.test(target)) {
        const ok = brain?.confirm ? await brain.confirm('我要打開 ' + path.basename(target) + '，這可能會執行程式。可以嗎？', target) : false;
        if (!ok) throw new Error('使用者沒有同意打開這個檔案，所以沒有打開。');
      }
      const err = await shell.openPath(target);
      if (err) throw new Error('打不開：' + err);
      return '已打開。';
    },
  };
  return {
    memory: new Memory(path.join(dir, 'memory')),
    journal: new Journal(path.join(dir, 'journal')),
    planner: new Planner(dir, onDue),
    host,
  };
}

// 提醒到了：先跳通知（就算 Jarvis 正在忙也看得到），等他待命時再開口。唸完才從清單上劃掉。
function onDue(r) {
  notify('Jarvis 提醒', r.text);
  dueQueue.push({ kind: 'reminder', item: r });
  if (state === 'idle') deliverDue();
}

// 背景工作做完：一樣先跳通知，等 Jarvis 有空再唸結果。
function onTaskFinished(t) {
  log(`背景工作 #${t.id}「${t.title}」${t.status}${t.error ? '：' + t.error : ''}`);
  if (t.status === 'cancelled') return;
  notify('Jarvis 背景工作' + (t.status === 'done' ? '完成' : '沒有完成') + '：' + t.title, t.result || t.error);
  dueQueue.push({ kind: 'task', item: t });
  if (state === 'idle') deliverDue();
}

function sayAll(text) {
  const parts = [];
  const sp = new SentenceSplitter((s) => parts.push(s));
  sp.push(text);
  sp.flush();
  for (const s of parts) say(s);
}

function deliverDue() {
  if (state !== 'idle' || !dueQueue.length) return;
  const { kind, item } = dueQueue.shift();
  setState('speaking');                    // 馬上佔住狀態，同時到期的下一則才不會插進來
  send('chime');
  turnDone = true;
  sentencesQueued = sentencesPlayed = 0;
  if (kind === 'reminder') {
    const r = item;
    const line = (r.late ? '剛才有一個提醒過了時間：' : '提醒你，') + r.text;
    log('提醒 #' + r.id + '：' + r.text);
    try { assist.journal.add({ note: '提醒', user: '', reply: line }); } catch {}
    brain?.note('系統剛才已經把一則提醒唸給使用者聽了，內容是：' + r.text);
    send('caption', 'user', '〔提醒〕');
    noFollowUp = true;
    say(line);
    playChain = playChain.then(() => { try { assist.planner.ack(r.id); } catch {} });
    return;
  }
  const t = item;
  const ok = t.status === 'done';
  const body = (t.result || '').trim() || (ok ? '做好了。' : '');
  const line = ok ? `背景的「${t.title}」做好了。${body}` : `背景的「${t.title}」沒有做完，原因是${(t.error || '不明').slice(0, 80)}。${body}`;
  try { assist.journal.add({ note: '背景工作', user: '', reply: line }); } catch {}
  brain?.note(`背景工作 #${t.id}「${t.title}」${ok ? '完成' : '沒有完成'}，系統已經把結果唸給使用者聽了：${body.slice(0, 120)}`);
  send('caption', 'user', '〔背景工作〕' + t.title);
  noFollowUp = false;                      // 唸完讓你可以直接接話
  sayAll(line);
}

// ── 口頭確認 ──────────────────────────────────────────────────────────
// question：唸出來的問題；detail：實際要執行的內容，顯示在畫面和通知上，讓你看得到真正要做什麼。
function askConsent(question, detail) {
  return new Promise((resolve) => {
    settleConfirm(false);
    hush();
    const mine = { resolve, tries: 0, timer: null };
    mine.timer = setTimeout(() => { if (confirm === mine) { settleConfirm(false); if (state === 'listening') { send('stop-listening'); setState('thinking'); } } }, 90000);
    confirm = mine;
    if (detail) { send('caption', 'detail', '需要你同意：' + detail); notify('Jarvis 需要你同意', detail); }
    const seq = speakSeq;
    say(question);
    playChain = playChain.then(() => { if (seq === speakSeq && confirm === mine) listen(20, true); });
  });
}

// 背景工作要你同意：不打斷正在進行的對話，等 Jarvis 有空（待命）時才開口問；一次問一件。
let consentChain = Promise.resolve();
function backgroundConsent(task, question, detail) {
  notify('Jarvis 背景工作「' + task.title + '」等你同意', detail || question);
  const job = consentChain.then(async () => {
    const until = Date.now() + 10 * 60000;
    while (!(state === 'idle' && !confirm && turnDone)) {
      if (Date.now() > until || task.status !== 'running') return false;
      await new Promise((r) => setTimeout(r, 400));
    }
    if (task.status !== 'running') return false;
    setState('speaking');
    turnDone = true;
    sentencesQueued = sentencesPlayed = 0;
    send('chime');
    send('caption', 'user', '〔背景工作〕' + task.title);
    const ok = await askConsent('背景的「' + task.title + '」要先問你：' + question, detail);
    if (state === 'thinking') setState('idle');
    return ok;
  });
  consentChain = job.catch(() => {});
  return job;
}

// ── 大腦 ──────────────────────────────────────────────────────────────
function startBrain() {
  brain = new Brain(cfg, assist, { tasks });
  brain.control = control;
  // 大腦有時會在兩次工具呼叫之間冒出英文旁白（「Now I'll…」）。整句沒有中文的先扣著：
  // 後面接著用工具就丟掉，後面是正常回覆或這一輪結束才唸出來。
  let held = [];
  const speak = (s) => (holding ? holding.push(s) : say(s));
  const release = () => { for (const s of held) speak(s); held = []; };
  const splitter = new SentenceSplitter((s) => {
    if (!accepting || skipped) return;
    // 大腦判斷剛才聽到的是旁人在說話：什麼都不唸，這一輪結束就回到待命。
    if (s.replace(/[\s〔〕\[\]【】「」。.]/g, '') === '略過') { skipped = true; noFollowUp = true; log('略過：不是對 Jarvis 說的'); return; }
    if (!/[㐀-鿿]/.test(s) && s.length > 12) { held.push(s); return; }
    release();
    speak(s);
  });
  resetSpeech = () => { splitter.reset(); held = []; };
  brain.on('text', (d) => { if (accepting) splitter.push(d); });
  brain.on('break', () => { if (accepting) splitter.flush(); });
  const TOOL_LABEL = { Agent: '派小幫手', Task: '派小幫手', start_background_task: '交給背景', list_background_tasks: '查背景工作', get_background_result: '讀背景結果', cancel_background_task: '取消背景工作', go_standby: '待機', remember: '寫入記憶', recall: '讀取記憶', forget: '刪除記憶', search_history: '查對話紀錄', set_reminder: '設定提醒', list_reminders: '查提醒', cancel_reminder: '取消提醒', add_todo: '加待辦', list_todos: '查待辦', complete_todo: '完成待辦', read_clipboard: '讀剪貼簿', write_clipboard: '寫剪貼簿', show_notification: '發通知', open_item: '開啟', look_at_screen: '看螢幕', mouse_click: '操作滑鼠', mouse_drag: '操作滑鼠', mouse_scroll: '操作滑鼠', type_text: '輸入文字', press_keys: '按鍵' };
  brain.on('tool', (name) => {
    if (!accepting) return;
    held = [];
    const label = TOOL_LABEL[name.replace('mcp__jarvis__', '')] || name;
    send('activity', label);
    doing = '正在' + label;
    if (state !== 'speaking') setState('thinking', label);
  });
  brain.on('done', (r) => {
    brainFails = 0;
    turnDone = true;
    if (!accepting) return;                // 這一輪是被打斷的：殘留的話不唸，狀態交給快捷鍵那邊
    splitter.flush();
    release();
    if (holding) { const lines = holding; holding = null; holdSurprise(r.ok && !skipped ? lines : []); return; }
    if (!r.ok) say('這次沒有做完，原因是：' + String(r.error).slice(0, 80));
    if (sentencesQueued === 0) {
      if (runLater()) return;
      // 忙的時候聽到的話，大腦覺得不是對他說的：別馬上待機，再聽幾秒。
      // 剛才要是你在跟他說話、只是沒聽清楚，直接再說一次就好，不用再喊 Hey Jarvis。
      if (skipped && lastOverheardTurn && cfg.followUpSeconds > 0 && !SELF_TEST && !standbyWanted) { log('略過之後再聽幾秒'); listen(cfg.followUpSeconds, false, 'followup'); }
      else setState('idle');
    }
    else afterSpeech();
  });
  brain.on('error', (e) => {
    log('大腦錯誤', e.message);
    settleConfirm(false);
    turnDone = true;
    if (holding) { holding = null; if (state === 'thinking') setState('idle'); return; }   // 主動開口失敗：不出聲
    if (brainFails === 0 && accepting) say('我這邊出了點問題，請再說一次。');
    else if (state === 'thinking') setState('idle', '大腦沒有回應');
  });
  brain.on('closed', () => {
    settleConfirm(false);
    brainFails++;
    const wait = Math.min(60000, 1000 * 2 ** Math.min(brainFails, 6));   // 2 秒、4 秒…最多一分鐘
    log(`大腦工作階段結束，${Math.round(wait / 1000)} 秒後重新啟動（連續第 ${brainFails} 次）`);
    if (brainFails === 4) notify('Jarvis 的大腦一直啟動失敗', '請確認 Claude Code 已安裝並登入（在終端機執行 claude 試試）。');
    if (state === 'thinking') setState('idle', '大腦重新啟動中');
    setTimeout(startBrain, wait);
  });
  brain.confirm = askConsent;
  brain.on('standby', () => { noFollowUp = true; standbyWanted = true; log('大腦判斷要待機'); });
  brain.start();
}

// ── 視窗與系統匣 ──────────────────────────────────────────────────────
// 外觀：hudMode 'full' 是完整面板（狀態、你說的話、他的回覆），'orb' 只留反應爐圓圈；hudScale 整個視窗連內容一起縮放。
const hudScale = () => Math.min(2, Math.max(0.25, Number(cfg?.hudScale) || 1));
const isOrb = () => cfg?.hudMode === 'orb';
function hudBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  const scale = hudScale();
  const w = Math.round((isOrb() ? 250 : 470) * scale), h = Math.round((isOrb() ? 250 : 244) * scale);
  return { width: w, height: h, x: area.x + area.width - w - 16, y: area.y + area.height - h - 16 };
}

function createWindow() {
  const scale = hudScale();
  win = new BrowserWindow({
    ...hudBounds(),
    frame: false, transparent: true, resizable: false, alwaysOnTop: true, skipTaskbar: true, show: !TESTING,
    webPreferences: { preload: path.join(HERE, 'preload.cjs'), backgroundThrottling: false, zoomFactor: scale },
  });
  win.setAlwaysOnTop(true, 'screen-saver');
  // 不讓自己的視窗出現在截圖裡，Jarvis 看螢幕時才看得到被它蓋住的東西。
  if (!SHOT) win.setContentProtection(true);
  win.loadFile(path.join(HERE, 'web', 'index.html'), isOrb() ? { query: { mode: 'orb' } } : {});
}

// 從系統匣切換外觀：馬上換（不用重開），並記進設定檔，下次啟動照樣用這個。
function setLook(mode) {
  cfg.hudMode = mode;
  win.setBounds(hudBounds());
  send('look', mode);
  saveSetting('hudMode', mode);
  log('外觀：' + (mode === 'orb' ? '只有核心' : '完整面板'));
}

// 只改設定檔裡的一項，其他照原樣保留。
function saveSetting(key, value) {
  try {
    let user = {};
    try { user = JSON.parse(fs.readFileSync(cfg.file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    user[key] = value;
    fs.mkdirSync(path.dirname(cfg.file), { recursive: true });
    fs.writeFileSync(cfg.file, JSON.stringify(user, null, 2));
  } catch (e) { log('設定檔寫不進去：' + e.message); }
}

function createTray() {
  const icon = nativeImage.createFromPath(path.join(HERE, 'web', 'icon.png'));
  tray = new Tray(icon.isEmpty() ? nativeImage.createEmpty() : icon.resize({ width: 16, height: 16 }));
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `開始說話（${cfg.hotkey}）`, click: onHotkey },
    { label: '顯示／隱藏視窗', click: () => (win.isVisible() ? win.hide() : win.show()) },
    { label: '定時觀察螢幕', type: 'checkbox', checked: !!cfg.observe, click: (item) => {
      cfg.observe = item.checked;
      if (item.checked && !observer) startObserver(path.join(process.env.JARVIS_DATA_DIR || DATA_DIR, 'observations'));
      else if (item.checked) observer.start();
      else observer?.stop();
      log('定時觀察：' + (item.checked ? '開' : '暫停'));
    } },
    { label: '外觀', submenu: [
      { label: '完整面板（顯示文字）', type: 'radio', checked: !isOrb(), click: () => setLook('full') },
      { label: '只有核心（圓圈）', type: 'radio', checked: isOrb(), click: () => setLook('orb') },
    ] },
    { label: '開啟設定檔', click: () => shell.openPath(cfg.file) },
    { type: 'separator' },
    { label: '結束 Jarvis', click: () => app.quit() },
  ]));
  tray.on('click', onHotkey);
}

app.whenReady().then(async () => {
  if (!GOT_LOCK) return;                   // 已經有一個 Jarvis 在跑了
  cfg = loadConfig(DATA_DIR);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media'));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'media');
  stt = new Stt(cfg, log);
  tts = new Tts(cfg, log);
  control = new Control(HERE);
  // Jarvis 點滑鼠時讓自己的視窗可以被點穿，才不會點到自己。
  control.shield = (on) => { if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(on); };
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
  if (process.argv.includes('--assist-test')) {
    const { assistTest } = await import('./assisttest.mjs');
    const ok = await assistTest({ cfg, Brain, log, makeAssist });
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
  if (BARGE_TEST) {
    cfg.followUpSeconds = 0;               // 說完不開麥克風
    cfg.wakeWord = false;
    win.webContents.setAudioMuted(true);   // 照樣播放（流程才會走），但不出聲
  } else {
  // 設定的快捷鍵被別的程式佔用時，依序試備用的，實際用到哪一個會顯示在視窗和系統匣。
  const wanted = cfg.hotkey;
  cfg.hotkey = [wanted, 'Control+Alt+J', 'Control+Shift+Space', 'Alt+F9'].find((k) => { try { return globalShortcut.register(k, onHotkey); } catch { return false; } }) || '';
  if (cfg.hotkey !== wanted) log(cfg.hotkey ? '快捷鍵 ' + wanted + ' 被佔用，改用 ' + cfg.hotkey : '沒有可用的快捷鍵，請點系統匣圖示開始說話');
  createTray();
  // 登入後自動啟動（還沒打包，所以要連同專案資料夾一起登記）。
  app.setLoginItemSettings({ openAtLogin: !!cfg.autoStart, path: process.execPath, args: ['"' + HERE + '"'] });
  app.setAppUserModelId('Jarvis');
  }
  const testRoot = BARGE_TEST ? fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-barge-')) : '';
  if (BARGE_TEST) { cfg.cwd = path.join(testRoot, 'work'); fs.mkdirSync(cfg.cwd); }
  assist = makeAssist(BARGE_TEST ? path.join(testRoot, 'data') : (process.env.JARVIS_DATA_DIR || DATA_DIR), onDue);
  tasks = new Tasks({
    makeWorker: (task) => {
      // 背景工作者：自己一個 Claude Code 工作階段；記憶只讀不寫，危險動作等 Jarvis 有空時再問你。
      const w = new Brain(cfg, { memory: assist.memory, host: assist.host, readOnly: true }, { role: 'worker' });
      w.control = control;
      w.confirm = (q, d) => backgroundConsent(task, q, d);
      return w;
    },
  });
  tasks.on('finished', onTaskFinished);
  tasks.on('change', () => { send('tasks', tasks.running().map((t) => t.title)); trayTip(); });
  startBrain();
  if (cfg.bargeIn) {
    judge = new Judge(cfg, brain.env(), log);
    judge.start();                         // 先暖機，第一次插話才不用等它啟動
  }
  assist.planner.start();
  if (cfg.observe && !BARGE_TEST) startObserver(path.join(BARGE_TEST ? testRoot : (process.env.JARVIS_DATA_DIR || DATA_DIR), 'observations'));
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
  if (BARGE_TEST) {
    const { bargeTest } = await import('./test/bargetest.mjs');
    let ok = false;
    try {
      let here = true;                     // 假裝你在不在電腦前
      presence = { canSpeak: () => here, canLook: () => here };
      setInterval(checkSurprise, 1000);
      ok = await bargeTest({ tts, log, probe, work: cfg.cwd, ask: (t) => ask(t), state: () => state,
        surprise, setHere: (v) => { here = v; },
        inject: (pcm) => ipcMain.emit('barge-utterance', {}, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)) });
    } catch (e) { log('測試出錯：' + e.stack); }
    try { fs.rmSync(testRoot, { recursive: true, force: true }); } catch {}
    app.exit(ok ? 0 : 1);
  }
});

// ── 定時觀察與驚喜 ──────────────────────────────────────────────────────
const isFree = () => state === 'idle' && !confirm && turnDone && !dueQueue.length;

// 主動開口的話準備好了：你在電腦前就馬上說；不在就先留著，等你回來動了滑鼠鍵盤一陣子再說（最多留一小時）。
function holdSurprise(lines) {
  if (!lines.length) { if (!runLater()) setState('idle'); return; }
  pendingSurprise = { lines, at: Date.now() };
  log('驚喜：準備好了「' + lines.join('').slice(0, 80) + '」');
  if (!runLater()) setState('idle');
  if (!presence?.canSpeak()) log('驚喜：你現在不在電腦前，先留著等你回來');
  checkSurprise();
}

function dropSurprise(why) {
  if (!pendingSurprise) return;
  pendingSurprise = null;
  log('驚喜：沒說出口（' + why + '）');
  brain?.note('你剛才準備要主動跟使用者說的話沒有說出口（' + why + '），使用者沒有聽到。');
}

function checkSurprise() {
  if (!pendingSurprise) return;
  if (Date.now() - pendingSurprise.at > 60 * 60000) { dropSurprise('使用者一直不在電腦前'); return; }
  if (!isFree() || !presence?.canSpeak()) return;
  const { lines, at } = pendingSurprise;
  pendingSurprise = null;
  const late = Math.round((Date.now() - at) / 60000);
  if (late >= 1) brain?.note(`你剛才準備好的那句話，等到使用者回到電腦前（${late} 分鐘後）才說出口。`);
  log('驚喜：開口' + (late >= 1 ? `（等了 ${late} 分鐘你才回來）` : ''));
  setState('speaking');
  turnDone = true;
  noFollowUp = false;
  sentencesQueued = sentencesPlayed = 0;
  for (const s of lines) say(s);
}

// 觀察員想到一個驚喜：交給大腦準備要說的話（先不唸），準備好之後確定你在電腦前才說。
function surprise(obs) {
  if (state !== 'idle') return;
  log('驚喜：' + obs.surprise);
  ask(`你剛才定時醒來看了一眼使用者的螢幕：他在${obs.activity}。你想到一個可以給他的小驚喜：${obs.surprise}
如果開口真的會讓他開心或對他有幫助，就用一兩句輕鬆、有創意的話說出來；需要的話可以先做一點準備（例如查資料、想好內容），但不要做有風險、花錢、對外發送或改動他檔案的事。系統會等確定他坐在電腦前才把你的話唸出來，可能晚幾分鐘，所以不要寫「剛剛」「現在」這類綁時間的字。不要提到你是看了螢幕才知道的，也不要說「驚喜」這兩個字，自然一點。覺得不適合打擾，整個回覆只寫「〔略過〕」。`, { proactive: true });
}

function startObserver(dir) {
  if (!presence) {
    presence = new Presence({ idleSeconds: () => powerMonitor.getSystemIdleTime(), locked: () => powerMonitor.getSystemIdleState(60) === 'locked' });
    presence.onSample = checkSurprise;
    presence.start();
  }
  observer = new Observer({
    cfg, env: brain.env(), dir, memory: assist.memory, log,
    host: {
      capture: async () => (await captureScreens('cursor')).shots[0]?.jpeg || null,
      isFree,
      // 你正在用電腦（一分鐘內動過滑鼠鍵盤、最近幾分鐘一直有在用）而且沒有鎖定，才看
      userActive: () => presence.canLook(),
      onSurprise: surprise,
      onLearned: (summary) => brain?.note('你剛根據螢幕觀察更新了使用者的工作習慣（記憶「工作習慣（觀察）」）：' + summary),
    },
  });
  observer.start();
  log(`定時觀察：每 ${cfg.observeMinutes} 分鐘看一眼螢幕`);
}

// 檢查介面用：四種狀態各截一張圖存到 shots/。
async function shots() {
  const dir = path.join(HERE, 'shots');
  fs.mkdirSync(dir, { recursive: true });
  win.showInactive();
  await new Promise((r) => setTimeout(r, 1500));
  send('info', { model: 'OPUS 5.5', hotkey: 'CTRL+ALT+J', wake: 'preview' });
  send('engine', 'remote');
  const steps = [['idle', '說 Hey Jarvis', '', ''], ['listening', '', '', ''], ['thinking', 'Bash', '幫我看一下公司網站現在正不正常', ''], ['speaking', '', '幫我看一下公司網站現在正不正常', '網站正常，登入頁回應兩百，三個模型也都在線上。今天到目前為止有四十二個人登入，尖峰在早上十點左右，平均回應時間零點八秒，比昨天快一點。錯誤紀錄裡有兩筆逾時，都是凌晨備份的時候發生的，看起來不影響使用者。需要我順便看一下今天的使用紀錄，或是把這些整理成一份報告放到桌面嗎？']];
  // 順便把反應爐圖形存成系統匣圖示
  const icon = await win.webContents.executeJavaScript("document.getElementById('reactor').toDataURL('image/png')");
  fs.writeFileSync(path.join(HERE, 'web', 'icon.png'), Buffer.from(icon.split(',')[1], 'base64'));
  // 待命截一張；接著背景有兩件工作在跑：他有空時顯示 WORKING，其他狀態在右上角顯示
  steps.splice(1, 0, ['working', '說 Hey Jarvis', '', '']);
  for (const [st, note, user, reply] of steps) {
    if (st === 'working') send('tasks', ['整理這週的會議記錄', '比較三家機票價格']);
    if (user) send('caption', 'user', user);
    if (reply) send('caption', 'jarvis', reply);
    send('state', st === 'working' ? 'idle' : st, note);
    await new Promise((r) => setTimeout(r, 900));
    fs.writeFileSync(path.join(dir, st + '.png'), (await win.webContents.capturePage()).toPNG());
  }
  // 只有核心的外觀：說話中、待命各一張
  cfg.hudMode = 'orb';
  win.setBounds(hudBounds());
  send('look', 'orb');
  for (const st of ['speaking', 'idle']) {
    send('tasks', []);
    send('state', st, '');
    await new Promise((r) => setTimeout(r, 900));
    fs.writeFileSync(path.join(dir, 'orb-' + st + '.png'), (await win.webContents.capturePage()).toPNG());
  }
}

app.on('second-instance', () => { if (win) win.show(); });
app.on('window-all-closed', (e) => e.preventDefault());
app.on('will-quit', () => { globalShortcut.unregisterAll(); stt?.stop(); brain?.stop(); judge?.stop(); observer?.stop(); tasks?.stopAll(); control?.stop(); assist?.planner.stop(); });
