// 夜班實測（electron . --night-run [--minutes=240]）：不用重開正在跑的 Jarvis，另外開一個沒有視窗、沒有語音的程序，
// 用跟正式夜班一模一樣的 NightShift、背景工作者、滑鼠鍵盤控制，照流程檔的「測試模式」真的跑一輪，做完就結束。
// 早報用 LINE 推播傳給已配對的使用者（讀 line.json 的 owners 和設定裡的 channelAccessToken）。
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { powerMonitor, clipboard } from 'electron';
import { NightShift, nightConfig } from './nightshift.mjs';

export async function nightRun({ cfg, control, createBrain, makeAssist, log, here, dataDir, minutes = 300 }) {
  const assist = makeAssist(dataDir, () => {});
  const screenFile = path.join(dataDir, 'night-screen-test.json');
  let savedClip = null;
  let owners = [];
  try { owners = JSON.parse(fs.readFileSync(path.join(dataDir, 'line.json'), 'utf8')).owners || []; } catch {}
  const token = cfg.line?.channelAccessToken;
  const push = async (text) => {
    for (const to of owners) {
      const parts = [];
      for (let s = String(text); s.length; s = s.slice(4800)) parts.push({ type: 'text', text: s.slice(0, 4800) });
      const r = await fetch('https://api.line.me/v2/bot/message/push', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ to, messages: parts.slice(0, 5) }) });
      if (!r.ok) throw new Error('LINE ' + r.status + ' ' + (await r.text()).slice(0, 200));
    }
  };
  const ns = new NightShift({
    cfg: () => cfg, stateFile: path.join(dataDir, 'nightshift-state.json'), log,
    host: {
      makeWorker: ({ screen }) => {
        const w = createBrain(cfg, { memory: assist.memory, host: assist.host, readOnly: true }, { role: 'worker' });
        if (screen) w.control = control;
        w.confirm = async (q) => { log('夜班工作者想問：' + q + '（沒人可以問，當作不要）'); return false; };
        return w;
      },
      canAct: () => (powerMonitor.getSystemIdleState(60) === 'locked' ? '電腦鎖定中，沒辦法操作畫面' : ''),
      idleSeconds: () => powerMonitor.getSystemIdleTime(),
      userInput: () => {
        if (powerMonitor.getSystemIdleState(60) === 'locked') return '電腦鎖定了';
        const own = control.inflight > 0 || Date.now() - control.ownAt < 3000;
        return powerMonitor.getSystemIdleTime() <= 1 && !own ? '使用者動了滑鼠鍵盤' : '';
      },
      hold: (why) => { control.hold = why; },
      screen: (mode) => new Promise((resolve, reject) => {
        try {
          if (mode === 'save') savedClip = clipboard.readText();
          else if (savedClip !== null) { clipboard.writeText(savedClip); if (mode === 'close') savedClip = null; }
        } catch {}
        execFile('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'scripts', 'night-screen.ps1'), mode, screenFile],
          { windowsHide: true, timeout: 30000 }, (e, out) => (e ? reject(e) : resolve(String(out).trim())));
      }),
      send: async (text) => { if (nightConfig(cfg).line && token && owners.length) await push(text); else log('早報（沒有 LINE 可傳）：\n' + text); },
    },
  });
  const night = ns.runNow({ test: true, minutes });
  log(`夜班實測開始：${night}，最多 ${minutes} 分鐘`);
  return await new Promise((resolve) => {
    ns.on('finished', (n) => {
      const st = ns.state.nights[n];
      log('夜班實測結束：' + JSON.stringify(Object.fromEntries(Object.entries(st.phases).map(([k, v]) => [k, v.status + (v.why ? '（' + v.why + '）' : '')]))));
      ns.stop();
      resolve(Object.values(st.phases).every((p) => p.status === 'done'));
    });
    ns.start();
  });
}
