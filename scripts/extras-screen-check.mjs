// 遠端看螢幕實測（node_modules\electron\dist\electron.exe scripts\extras-screen-check.mjs）：
// 真的截一張螢幕、看電腦前有沒有人，模擬手機送一個點擊——有人在用就應該被擋下（409）；
// 點擊和打字都換成假的（只記下會做什麼），不會真的動到正在用電腦的人；截圖和「有沒有人在用」是真的。
import { app, powerMonitor } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Control } from '../control.mjs';
import { remoteControl } from '../phone-remote.mjs';

app.disableHardwareAcceleration();
app.whenReady().then(main).catch((e) => { console.log('出錯：' + e.stack); app.exit(1); });

async function main() {
const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const control = new Control(here);
const did = [];
const r = remoteControl({
  look: (w) => control.look(w),
  click: async (x, y) => { did.push(`（沒有真的點）會點在截圖上的 (${x}, ${y})`); },
  type: async () => { did.push('（沒有真的打字）'); }, keys: async () => {},
  idle: () => ({ seconds: powerMonitor.getSystemIdleTime(), locked: powerMonitor.getSystemIdleState(60) === 'locked', own: false }),
  notify: (t, b) => did.push(`電腦通知：${t}｜${b}`), log: (s) => did.push('紀錄：' + s), name: 'Windows', settle: 0,
});
const q = new URLSearchParams('display=1');
const shot = await r.routes('GET', '/phone/screen', q, 'test', Buffer.alloc(0));
console.log('截圖', shot.code, shot.body.width + '×' + shot.body.height, 'JPEG', Math.round((shot.body.jpeg || '').length * 0.75 / 1024) + ' KB', '共', shot.body.total, '個螢幕');
console.log('電腦前：', shot.body.user?.text);
const click = await r.routes('POST', '/phone/screen/click', null, 'test', Buffer.from(JSON.stringify({ display: 1, x: 10, y: 10, shotWidth: 390, shotHeight: 219 })));
console.log('點擊（沒按還是要送）', click.code, click.body.error || click.body.done || '');
const typed = await r.routes('POST', '/phone/screen/type', null, 'test', Buffer.from(JSON.stringify({ text: '不該出現在紀錄的字', force: true })));
console.log('打字', typed.code, typed.body.error || typed.body.done || '');
for (const d of did) console.log('  ' + d);
console.log('紀錄裡有打的字？', did.some((d) => d.includes('不該出現在紀錄的字')) ? '有（不對）' : '沒有');
control.stop();
app.quit();
}
