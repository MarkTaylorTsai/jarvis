// 插話流程測試（npm run bargetest）：Jarvis 真的在做事、真的在說話的時候，把合成的語音當成麥克風聽到的話送進去，
// 走完整的流程：語音辨識 → 認出回音 → 判斷員 → 停下來／插話／等一下再處理。
// 不開麥克風、不出聲，資料寫在暫存資料夾。會用到訂閱用量，約兩三分鐘。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function toPcm16(mp3) {
  return new Promise((resolve, reject) => {
    const p = execFile('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out)));
    p.stdin.end(mp3);
  });
}

export async function bargeTest({ tts, log, probe, work, ask, state, inject, surprise, setHere }) {
  const results = [];
  const check = (name, ok, detail) => { results.push(ok); log(`${ok ? '通過' : '失敗'}  ${name}  ${detail || ''}`); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(150); } return null; };
  const say = async (text) => { const raw = await toPcm16(await tts.synth(text)); return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)); };

  const decisions = [], asks = [], echoes = [], said = [];
  probe.on('said', (s) => said.push(s));
  probe.on('decision', (d) => decisions.push(d));
  probe.on('ask', (a) => asks.push(a));
  probe.on('echo', (t) => echoes.push(t));

  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(work, `資料${i}.txt`), `第 ${i} 份資料：${['預算', '人力', '時程', '風險', '供應商', '客戶'][i - 1]}，數字是 ${i * 137}。`);
  const bystander = await say('欸你晚餐要吃什麼？我想說去吃火鍋。');
  const correction = await say('不對不對，摘要要存成 txt 檔，不要存成 md。');
  const laterReq = await say('Jarvis，等一下也幫我在工作資料夾建一個叫待辦的資料夾。');
  const stop = await say('好了好了，不用講了，停。');

  const only = process.env.BARGE_ONLY || '';   // 只跑某一段：surprise
  if (!only) {
  // ── 一、他在做事時：旁人聊天不理他、你糾正他就馬上改 ─────────────────
  log('── 他在做事時插話');
  ask('把工作資料夾裡的六份資料檔一份一份讀過，每份寫一句重點，存成工作資料夾裡的「摘要.md」。這件事你自己做，不要交給背景，也不要派小幫手。');
  await waitFor(() => state() === 'thinking', 5000);
  await sleep(2500);
  let n = decisions.length;
  inject(bystander);
  const d1 = await waitFor(() => decisions[n], 20000);
  check('旁人聊天 → 不打斷', !!d1 && (d1.action === 'IGNORE' || d1.action === 'LATER') && state() !== 'idle', d1 ? `「${d1.text}」→ ${d1.action}` : '沒有判斷');

  n = decisions.length;
  const a0 = asks.length;
  inject(correction);
  const d2 = await waitFor(() => decisions[n], 20000);
  if (d2?.action === 'CUT_IN') await waitFor(() => asks.length > a0, 8000);   // 先停下手上的事（最多幾秒）才交代新的
  check('你糾正他 → 停下來改做', !!d2 && d2.action === 'CUT_IN' && asks.length > a0 && /txt|text/i.test(asks[asks.length - 1].text), d2 ? `「${d2.text}」→ ${d2.action}` : '沒有判斷');
  await waitFor(() => state() === 'idle', 180000);
  const files = fs.readdirSync(work);
  check('照糾正後的要求做完', files.some((f) => /^摘要.*\.txt$/.test(f)), '工作資料夾：' + files.join('、'));
  await sleep(1500);

  // ── 二、他在說話時：自己的回音不算、你插一句「等一下也幫我…」會在講完後處理 ─────
  log('── 他在說話時插話');
  ask('用五六句話跟我介紹一下你自己能做哪些事。');
  const s0 = said.length;
  await waitFor(() => state() === 'speaking' && said.length > s0, 60000);
  // 拿他正在說的那句話合成一段，模擬喇叭的聲音被麥克風收進去
  const intro = said[s0] || '我是 Jarvis';
  n = decisions.length;
  const e0 = echoes.length;
  inject(await say(intro));
  await waitFor(() => echoes.length > e0 || decisions.length > n, 15000);
  check('自己的回音 → 認出來，不送去判斷', echoes.length > e0 || (decisions[n] && decisions[n].action === 'IGNORE'), echoes.length > e0 ? `回音：「${echoes[echoes.length - 1]}」` : (decisions[n] ? `沒認出回音，判斷員判 ${decisions[n].action}` : '沒有反應'));

  n = decisions.length;
  const a1 = asks.length;
  inject(laterReq);
  const d3 = await waitFor(() => decisions[n], 20000);
  check('「等一下也幫我…」→ 不打斷，留到講完', !!d3 && d3.action === 'LATER' && asks.length === a1, d3 ? `「${d3.text}」→ ${d3.action}` : '沒有判斷');
  const later = await waitFor(() => asks.slice(a1).find((a) => a.opts?.overheard), 120000);
  check('講完之後把剛才聽到的話交給大腦', !!later && /[待代]辦/.test(later.text), later ? later.text.replace(/\s+/g, ' ').slice(0, 120) : '沒有交給大腦');
  await waitFor(() => state() === 'idle', 120000);
  check('照剛才插的話做了', fs.existsSync(path.join(work, '待辦')), '工作資料夾：' + fs.readdirSync(work).join('、'));
  await sleep(1500);

  }

  // ── 四、主動給驚喜：你不在電腦前就先不說，回來了才說 ─────────────────
  if (surprise) {
    log('── 你不在電腦前時的驚喜');
    await waitFor(() => state() === 'idle', 20000);
    await sleep(1500);
    setHere(false);
    const a5 = asks.length, s5 = said.length;
    surprise({ activity: '在寫一份第四季營運報告，標題欄還空著', surprise: '幫他想三個好記又有點幽默的報告標題' });
    await waitFor(() => asks.length > a5, 5000);
    const prepared = await waitFor(() => state() === 'idle' && asks.length > a5, 120000);
    await sleep(4000);
    check('你不在 → 準備好了但不出聲', !!prepared && said.length === s5, prepared ? (said.length === s5 ? '安靜等著' : '說出口了：' + said.slice(s5).join('')) : '沒有準備完');
    setHere(true);
    const spoke = await waitFor(() => said.length > s5, 10000);
    check('你回來了 → 才說出口', !!spoke, spoke ? said.slice(s5).join('').slice(0, 120) : '沒有開口（可能大腦判斷略過）');
    await waitFor(() => state() === 'idle', 60000);
  }

  if (!only) {
  // ── 三、叫他停 ──────────────────────────────────────────────────────
  log('── 叫他停');
  ask('慢慢跟我講一個長一點的故事，大概十句話。');
  await waitFor(() => state() === 'speaking', 60000);
  await sleep(1000);
  const n = decisions.length;
  inject(stop);
  const d4 = await waitFor(() => decisions[n], 20000);
  const stopped = await waitFor(() => state() === 'idle', 8000);
  check('叫他停 → 馬上停', !!d4 && d4.action === 'STOP' && !!stopped, d4 ? `「${d4.text}」→ ${d4.action}，${stopped ? '已回到待命' : '沒有停'}` : '沒有判斷');

  }

  const ok = results.every(Boolean);
  log(ok ? `插話測試 ${results.length} 項全部通過` : `插話測試：${results.filter((x) => !x).length}／${results.length} 項失敗`);
  return ok;
}
