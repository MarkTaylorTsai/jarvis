// 講完了沒、語助詞延長、說話中插話的判斷（npm run endpointtest，也包含在 npm test）。
// 不需要 Electron、麥克風或網路：直接跑畫面端用的 web/vad.js 和主程式的 endpoint.mjs。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { looksUnfinished, endpointOptions } from '../endpoint.mjs';
import { DEFAULTS } from '../config.mjs';
import { checkStop } from '../judge.mjs';

const box = {};
vm.runInNewContext(fs.readFileSync(new URL('../web/vad.js', import.meta.url), 'utf8'), { globalThis: box });
const { Endpointer, BargeGate } = box.JarvisVad;
const FRAME = 32;   // 麥克風每 32 毫秒送一段
let passed = 0;
const t = (name, fn) => { fn(); passed++; console.log('通過  ' + name); };

// 餵 ms 毫秒的聲音（loud = 有人在講），回傳途中出現的事件
function run(ep, ms, loud) {
  const out = [];
  for (let i = 0; i < ms / FRAME; i++) { const ev = ep.feed(FRAME, loud); if (ev) out.push({ ev, at: i * FRAME }); }
  return out;
}
const fresh = (o = {}) => { const ep = new Endpointer({ ...endpointOptions({}), maxMs: 180000, ...o }); ep.start(200); return ep; };

t('預設要安靜 2 秒才算講完（設定值 endSilenceSeconds）', () => {
  assert.equal(DEFAULTS.endSilenceSeconds, 2);
  assert.equal(endpointOptions({}).endSilenceMs, 2000);
  const ep = fresh();
  run(ep, 1000, true);
  assert.deepEqual(run(ep, 1000, false), [], '停 1 秒不能判定講完');
  assert.deepEqual(run(ep, 900, false).map((e) => e.ev), [], '停 1.9 秒也還不行');
  const evs = run(ep, 200, false);
  assert.deepEqual(evs.map((e) => e.ev), ['check'], '停滿 2 秒才送去檢查');
  assert.equal(ep.verdict(false), 'finish-trim', '文字看起來講完了 → 送出');
});

t('停頓中又開口：重新計算 2 秒', () => {
  const ep = fresh();
  run(ep, 500, true);
  assert.deepEqual(run(ep, 1800, false), []);
  run(ep, 400, true);
  assert.deepEqual(run(ep, 1800, false), []);
  assert.deepEqual(run(ep, 300, false).map((e) => e.ev), ['check']);
});

t('設定值可以改：endSilenceSeconds 1.2 → 1.2 秒；範圍限制在 0.5 到 6', () => {
  const ep = fresh(endpointOptions({ endSilenceSeconds: 1.2 }));
  run(ep, 300, true);
  assert.deepEqual(run(ep, 1100, false), []);
  assert.deepEqual(run(ep, 200, false).map((e) => e.ev), ['check']);
  assert.equal(endpointOptions({ endSilenceSeconds: 99 }).endSilenceMs, 6000);
  assert.equal(endpointOptions({ endSilenceSeconds: 0 }).endSilenceMs, 500);
  assert.equal(endpointOptions({ endMaxExtends: 50 }).maxExtends, 6);
  assert.equal(endpointOptions({ endSilenceSeconds: 'abc' }).endSilenceMs, 2000);
});

t('聽起來沒講完 → 多等 1.8 秒；這段時間沒再開口就送出', () => {
  const ep = fresh();
  run(ep, 800, true);
  run(ep, 2000, false);
  assert.equal(ep.verdict(true), 'wait');
  assert.deepEqual(run(ep, 1600, false), [], '延長的時間還沒到');
  assert.deepEqual(run(ep, 300, false).map((e) => e.ev), ['finish-trim']);
});

t('延長期間又開口：繼續聽，之後重新檢查', () => {
  const ep = fresh();
  run(ep, 800, true);
  run(ep, 2000, false);
  assert.equal(ep.verdict(true), 'wait');
  run(ep, 800, false);
  run(ep, 1000, true);
  assert.deepEqual(run(ep, 1900, false), []);
  assert.deepEqual(run(ep, 200, false).map((e) => e.ev), ['check']);
  assert.equal(ep.verdict(false), 'finish-trim');
});

t('一直像沒講完也不會永遠聽：最多延長 3 次', () => {
  const ep = fresh();
  let rounds = 0, finished = false;
  run(ep, 500, true);
  for (let i = 0; i < 10 && !finished; i++) {
    const evs = run(ep, 6000, false);
    for (const e of evs) {
      if (e.ev === 'check') { rounds++; const r = ep.verdict(true); if (r === 'finish-trim') finished = true; }
      else if (e.ev.startsWith('finish')) finished = true;
      if (finished) break;
    }
    if (!finished) run(ep, 300, true);   // 每次延長中又講一點點，逼它重新檢查
  }
  assert.ok(finished, '最後一定會送出');
  assert.equal(rounds, 4, '第 4 次檢查（已延長 3 次）就直接送出');
});

t('辨識太久沒回覆：自己判定講完；整段到上限也會送出', () => {
  const ep = fresh({ verdictTimeoutMs: 3000 });
  run(ep, 500, true);
  assert.deepEqual(run(ep, 2100, false).map((e) => e.ev), ['check']);
  assert.deepEqual(run(ep, 3100, false).map((e) => e.ev), ['finish-trim']);
  const long = fresh({ maxMs: 5000 });
  const evs = run(long, 6000, true);
  assert.equal(evs[0].ev, 'finish');
});

t('檢查中又開口：那次的判斷作廢，繼續聽', () => {
  const ep = fresh();
  run(ep, 500, true);
  run(ep, 2100, false);
  run(ep, 400, true);
  assert.equal(ep.verdict(false), null);
  assert.deepEqual(run(ep, 1900, false), []);
});

t('語助詞、沒講完的句子 → 判斷還沒講完', () => {
  for (const s of ['嗯', '呃……', '那個', '嗯，那個', '然後', '呢', '就是', '幫我查一下明天的天氣然後', '我想要改這個因為',
    '先不要推所以', '還有', '幫我看一下信箱還有', '我覺得這樣就是', '把報告寄給小王，', '我要問的是那個呢', '然後呢，', '如果下雨的話',
    '幫我把檔案存到桌面嗯', '你先把這個做完，然后', '我想問你一件事,然後?', '因為？'])
    assert.equal(looksUnfinished(s), true, s);
});

t('講完的句子 → 不延長', () => {
  for (const s of ['幫我查一下明天的天氣', '好', '好啊', '你在幹嘛呢', '你在幹嘛呢？', '幫我看這個', '然後呢？', '還有呢？',
    '把報告寄給小王。', '停', '待機', '', '   ', '你可以等一下'])
    assert.equal(looksUnfinished(s), false, JSON.stringify(s));
});

// ── 說話中插話 ──
// 喇叭的聲音 out 漏進麥克風：mic ≈ out × leak；你開口時再加上你的聲音
function play(gate, ms, out, leak, user = 0) {
  const evs = [];
  for (let i = 0; i < ms / FRAME; i++) {
    const o = out * (0.6 + 0.4 * Math.abs(Math.sin(i / 3)));   // 說話的音量起伏
    const mic = Math.sqrt((o * leak) ** 2 + user ** 2);
    const r = gate.feed(FRAME, mic, o, 0.004);
    if (r.start) evs.push(i * FRAME);
  }
  return evs;
}

t('他自己的聲音（回音消除後的殘響）不會把自己打斷', () => {
  const g = new BargeGate();
  assert.deepEqual(play(g, 20000, 0.25, 0.15), []);
  const loudRoom = new BargeGate();       // 回音消除沒作用、喇叭很大聲：學得出來，一樣不觸發
  assert.deepEqual(play(loudRoom, 20000, 0.3, 0.9), []);
});

t('他在說話時你一開口（約 0.4 秒）→ 觸發停下來，而且只觸發一次', () => {
  const g = new BargeGate();
  play(g, 3000, 0.25, 0.15);              // 先講一陣子
  const evs = play(g, 1500, 0.25, 0.15, 0.12);
  assert.equal(evs.length, 1, '要觸發一次');
  assert.ok(evs[0] <= 600, '0.6 秒內觸發，實際 ' + evs[0] + 'ms');
  assert.deepEqual(play(g, 1500, 0.25, 0.15, 0.12), [], '同一段不重複觸發');
  g.reset();
  assert.equal(play(g, 1500, 0.25, 0.15, 0.12).length, 1, 'reset 之後下一段可以再觸發');
});

t('他說話時一聲咳嗽、短短的「嗯」（不到 0.4 秒）不會打斷', () => {
  const g = new BargeGate();
  play(g, 3000, 0.25, 0.15);
  assert.deepEqual(play(g, 250, 0.25, 0.15, 0.2), []);
  assert.deepEqual(play(g, 1000, 0.25, 0.15), []);
  assert.deepEqual(play(g, 250, 0.25, 0.15, 0.2), []);
});

t('喇叭很大聲時，你要講得比漏進來的聲音大才算', () => {
  const g = new BargeGate();
  play(g, 3000, 0.3, 0.9);
  assert.deepEqual(play(g, 1500, 0.3, 0.9, 0.05), [], '小聲嘀咕蓋不過喇叭');
  assert.equal(play(g, 1500, 0.3, 0.9, 0.8).length, 1, '正常對它講話會觸發');
});

t('插話要他改講法 → 一定打斷（判斷員想自己回答也改成 CUT_IN）；問進度照樣直接回答', () => {
  assert.equal(checkStop('SAY', '不用介紹了改成用一句話講你最厲害的功能就好'), 'CUT_IN');
  assert.equal(checkStop('SAY', '講重點就好'), 'CUT_IN');
  assert.equal(checkStop('SAY', '做好了沒'), 'SAY');
  assert.equal(checkStop('SAY', '你現在做到哪了'), 'SAY');
  assert.equal(checkStop('SAY', 'Jarvis 你還在嗎'), 'SAY');
  assert.equal(checkStop('SAY', '美女晚餐要吃什麼?我想說去吃火鍋'), 'IGNORE');   // 旁人聊天：不能直接開口回答
  assert.equal(checkStop('SAY', 'Jarvis 晚餐吃什麼好'), 'LATER');
  assert.equal(checkStop('STOP', '欸你晚餐要吃什麼'), 'LATER');
  assert.equal(checkStop('STOP', '好了不用講了'), 'STOP');
});

console.log(`講完判斷／插話測試 ${passed} 項全部通過`);
