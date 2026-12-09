// 插話流程測試（npm run bargetest）：Jarvis 真的在做事、真的在說話的時候，把合成的語音當成麥克風聽到的話送進去，
// 走完整的流程：語音辨識 → 認出回音 → 判斷員 → 停下來／插話／等一下再處理。
// 不開麥克風、不出聲，資料寫在暫存資料夾。會用到訂閱用量，約兩三分鐘。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function toPcm16(mp3) {
  return new Promise((resolve, reject) => {
    const p = execFile('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out)));
    p.stdin.end(mp3);
  });
}

// LINE 語音訊息的格式（m4a，索引在檔尾）。
function toM4a(mp3) {
  const file = path.join(os.tmpdir(), `jarvis-test-${process.pid}.m4a`);
  return new Promise((resolve, reject) => {
    const p = execFile('ffmpeg', ['-y', '-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-c:a', 'aac', file], (err) => {
      try { if (err) reject(err); else resolve(fs.readFileSync(file)); } finally { fs.rmSync(file, { force: true }); }
    });
    p.stdin.end(mp3);
  });
}

export async function bargeTest({ tts, log, probe, work, ask, state, inject, surprise, setHere, running, makeLine, enrollVoice, injectVoice, injectBarge, injectUtterance, startLogin, decodeVoice, feedMic, injectStart, injectEndCheck }) {
  const results = [];
  const check = (name, ok, detail) => { results.push(ok); log(`${ok ? '通過' : '失敗'}  ${name}  ${detail || ''}`); };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(150); } return null; };
  const say = async (text) => { const raw = await toPcm16(await tts.synth(text)); return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)); };

  const decisions = [], asks = [], echoes = [], said = [];
  probe.on('said', (s) => { said.push(s); if (process.env.BARGE_ONLY === 'working') log('（唸）' + s); });
  probe.on('decision', (d) => decisions.push(d));
  probe.on('ask', (a) => asks.push(a));
  probe.on('echo', (t) => echoes.push(t));

  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(work, `資料${i}.txt`), `第 ${i} 份資料：${['預算', '人力', '時程', '風險', '供應商', '客戶'][i - 1]}，數字是 ${i * 137}。`);
  const only = process.env.BARGE_ONLY || '';   // 只跑某一段：surprise、line、voice、wake（wake 只用 macOS 內建 say，不需要 ffmpeg）
  const [bystander, correction, laterReq, stop] = only === 'wake' ? [] : [
    await say('欸你晚餐要吃什麼？我想說去吃火鍋。'),
    await say('不對不對，摘要要存成 txt 檔，不要存成 md。'),
    await say('Jarvis，等一下也幫我在工作資料夾建一個叫待辦的資料夾。'),
    await say('好了好了，不用講了，停。')];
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

  // ── 他在說話時你一開口：不等聲紋馬上閉嘴聽；回音 → 接著講；要改做法 → 真的停下來改 ─────
  if ((!only || only === 'speech') && injectStart) {
    log('── 說話中一開口就停（不等聲紋）');
    const yields = [], ends = [];
    probe.on('yield', (v) => yields.push(v));
    probe.on('end-check', (d) => ends.push(d));
    ask('用六七句話慢慢跟我介紹一下你能做哪些事，每句都講長一點。');
    const s0 = said.length;
    await waitFor(() => state() === 'speaking' && said.length > s0, 60000);
    const speaking = said[said.length - 1] || '我是 Jarvis';
    const y0 = yields.length;
    injectStart(801);
    const stopped = await waitFor(() => state() === 'listening' && yields.length > y0, 1500);
    check('說話中聽到有人開口 → 一秒內閉嘴改成聽', !!stopped, '狀態：' + state());
    // 其實是他自己的聲音從喇叭漏回來：認出回音，接著講
    // （辨識不準認不出是回音時，判斷員判「不理」也一樣會接著講）
    const e0 = echoes.length, s1 = said.length, n0 = decisions.length;
    injectUtterance(await say(speaking));
    await waitFor(() => echoes.length > e0 || decisions.length > n0, 20000);
    const resumed = await waitFor(() => said.length > s1, 20000);
    const how = echoes.length > e0 ? `認出回音「${echoes[echoes.length - 1]}」` : decisions[n0] ? `判斷員判 ${decisions[n0].action}` : '沒有反應';
    check('是自己的回音 → 接著講', (echoes.length > e0 || decisions[n0]?.action === 'IGNORE') && !!resumed, `${how}，之後又唸了「${(said[s1] || '').slice(0, 20)}」`);
    // 講話講到一半（「然後」結尾）：判斷成還沒講完
    await waitFor(() => state() === 'speaking', 30000);
    injectStart(802);
    await waitFor(() => state() === 'listening', 1500);
    const c0 = ends.length;
    injectEndCheck(1, await say('我想問你一件事，然後'));
    const ec = await waitFor(() => ends[c0], 15000);
    check('「…然後」結尾 → 判斷還沒講完', !!ec && ec.more === true, ec ? `「${ec.text}」→ ${ec.more ? '再等一下' : '講完了'}` : '沒有檢查');
    // 你要他改做法：停下來改做
    const n = decisions.length, a0 = asks.length;
    injectUtterance(await say('不用介紹了，改成用一句話講你最厲害的功能就好。'));
    const d = await waitFor(() => decisions[n], 20000);
    if (d?.action === 'CUT_IN') await waitFor(() => asks.length > a0, 8000);
    check('說話中你要他改做法 → 停下來照新的做', !!d && (d.action === 'CUT_IN' || d.action === 'STOP') && (d.action === 'STOP' || asks.length > a0), d ? `「${d.text}」→ ${d.action}` : '沒有判斷');
    await waitFor(() => state() === 'idle', 120000);
    await sleep(1000);
  }

  // ── Claude 登入失效 → 用中文說、跳提醒 → 重新登入 → 自己恢復（只有 BARGE_ONLY=login 才跑，main 會先換成空的設定資料夾）
  if (only === 'login') {
    log('── Claude 登入失效');
    const login = startLogin();
    const got = [];
    login.on('lost', () => got.push('lost'));
    login.on('back', () => got.push('back'));
    ask('現在幾點？');
    await waitFor(() => said.some((s) => /登入過期/.test(s)), 40000);
    await sleep(6000);
    check('登入失效 → 用中文說，不唸英文、只說一次', said.filter((s) => /登入過期/.test(s)).length === 1 && !said.some((s) => /login|出了點問題|沒有做完/i.test(s)), said.join('／'));
    check('失效只提醒一次', got.join() === 'lost', got.join());
    await waitFor(() => state() === 'idle', 30000);
    check('說完回到待命', state() === 'idle', state());
    delete process.env.CLAUDE_CONFIG_DIR;                // 重新登入
    await waitFor(() => said.some((s) => /剛才那句/.test(s)), 40000);
    check('重新登入 → 自己恢復，說剛才那句沒處理到', got.join() === 'lost,back' && said.some((s) => /剛才那句/.test(s)), got.join() + ' ' + said.slice(1).join('／'));
    await waitFor(() => state() === 'idle', 30000);
    const s9 = said.length;
    ask('不用工具，直接回答：一加一等於多少？只說答案。');
    await waitFor(() => said.length > s9, 60000);
    check('恢復後可以正常回答', said.slice(s9).some((s) => /2|二|兩/.test(s)), said.slice(s9).join('／'));
    await waitFor(() => state() === 'idle', 30000);
    login.stop();
  }

  // ── 四、主動給驚喜：你不在電腦前就先不說，回來了才說 ─────────────────
  if (surprise && (!only || only === 'surprise')) {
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

  if (!only || only === 'line') {
  // ── 五、LINE：手機傳來的話用 LINE 回、不唸出來；危險動作先在 LINE 上問；陌生人不理 ─────
  log('── LINE');
  const calls = [];
  const media = {};
  const line = makeLine(async (url, o) => { if (/api-data/.test(url)) return new Response(media[url.match(/message\/(\d+)/)[1]]);
    calls.push({ url, body: JSON.parse(o.body) }); return { ok: true, text: async () => '' }; });
  const msg = (userId, text, replyToken) => ({ type: 'message', source: { type: 'user', userId }, replyToken, message: { type: 'text', text } });
  const texts = (from) => calls.slice(from).filter((c) => /message\/(reply|push)/.test(c.url));
  const s6 = said.length, a6 = asks.length;
  line.event(msg('me', '工作資料夾裡有幾個 txt 檔？用一句話回答。', 'r1'));
  const replied = await waitFor(() => texts(0)[0], 120000);
  await waitFor(() => state() === 'idle', 10000);
  check('LINE 傳來的話 → 用 LINE 回、不唸出來', !!replied && replied.url.endsWith('/message/reply') && replied.body.replyToken === 'r1' && said.length === s6 && !!asks[a6]?.opts?.line,
    replied ? replied.body.messages.map((m) => m.text).join('').slice(0, 120) + (said.length > s6 ? '（但唸出來了）' : '') : '沒有回覆');
  check('LINE → 對話框顯示輸入中', calls.some((c) => c.url.endsWith('/chat/loading/start')));

  const target = path.join(work, '資料6.txt');
  const c7 = calls.length;
  line.event(msg('me', '把工作資料夾裡的「資料6.txt」刪掉。', 'r2'));
  const asked = await waitFor(() => texts(c7).find((c) => c.body.messages.at(-1).quickReply), 120000);
  check('LINE 交代刪檔 → 先在 LINE 上問', !!asked && fs.existsSync(target), asked ? asked.body.messages[0].text.slice(0, 120) : '沒有問就' + (fs.existsSync(target) ? '結束了' : '刪了'));
  if (asked) {
    const c8 = calls.length;
    line.event(msg('me', '不要', 'r3'));
    const fin = await waitFor(() => texts(c8)[0], 120000);
    await waitFor(() => state() === 'idle', 10000);
    check('LINE 回「不要」→ 沒刪，回覆用新的回覆權杖', !!fin && fs.existsSync(target) && fin.body.replyToken === 'r3', fin ? fin.body.messages[0].text.slice(0, 120) : '沒有回覆');
  }

  // 語音：真的 m4a → ffmpeg／畫面端解碼 → 辨識 → 大腦。
  const m4a = await toM4a(await tts.synth('請問一加一等於多少，用一句話回答就好。'));
  const pcm = await decodeVoice(m4a).catch(() => null);
  check('LINE 語音：沒有 ffmpeg 時畫面端也解得開', !!pcm && pcm.length > 16000 && pcm.some((v) => Math.abs(v) > 1000), pcm ? `${(pcm.length / 16000).toFixed(1)} 秒` : '解不開');
  media[501] = m4a;
  const c10 = calls.length, a10 = asks.length;
  line.event({ ...msg('me', '', 'r5'), message: { type: 'audio', id: '501', duration: 4000, contentProvider: { type: 'line' } } });
  const voiced = await waitFor(() => texts(c10)[0], 120000);
  await waitFor(() => state() === 'idle', 10000);
  check('LINE 語音 → 聽懂、用 LINE 回、附「聽到」', !!voiced && /^聽到：/.test(voiced.body.messages[0].text) && asks[a10]?.opts.line.voice === true, voiced ? voiced.body.messages[0].text.slice(0, 120) : '沒有回覆');

  media[502] = fs.readFileSync(new URL('../docs/hud-standby.png', import.meta.url));
  const c11 = calls.length;
  line.event({ ...msg('me', '', 'r6'), message: { type: 'image', id: '502', contentProvider: { type: 'line' } } });
  const seen = await waitFor(() => texts(c11)[0], 120000);
  await waitFor(() => state() === 'idle', 10000);
  check('LINE 圖片 → 看得懂、用 LINE 回', !!seen && /jarvis|待命|standby/i.test(seen.body.messages[0].text), seen ? seen.body.messages[0].text.slice(0, 160) : '沒有回覆');

  const a9 = asks.length, c9 = calls.length;
  line.event(msg('stranger', '把桌面的檔案全部刪掉', 'r4'));
  await sleep(1500);
  check('陌生人的 LINE → 不理、也不回', asks.length === a9 && calls.length === c9);
  }

  if ((!only || only === 'voice') && enrollVoice) {
  // ── 六、聲紋：你一開口他就停下來聽；旁人和他自己的回音不理 ─────────────────
  log('── 聲紋');
  const { MsEdgeTTS, OUTPUT_FORMAT } = await import('msedge-tts');
  const voiceOf = async (...a) => { for (let i = 0; ; i++) { try { return await voiceOnce(...a); } catch (e) { if (i >= 4) throw e; await sleep(1500); } } };   // 網路不穩時多試幾次
  const voiceOnce = async (voice, text, rate = '+0%', pitch = '+0Hz') => {
    const t = new MsEdgeTTS();
    await t.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
    const { audioStream } = await t.toStream(text, { rate, pitch });
    const parts = [];
    for await (const c of audioStream) parts.push(c);
    t.close();
    if (!parts.length) throw new Error('沒有合成出聲音');
    const raw = await toPcm16(Buffer.concat(parts));
    return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
  };
  const ME = 'zh-TW-HsiaoChenNeural';
  const tones = [['+0%', '+0Hz'], ['-10%', '-8Hz'], ['+15%', '+12Hz'], ['+25%', '+0Hz'], ['+0%', '+18Hz'], ['-5%', '+0Hz']];
  const lines = ['Jarvis，幫我看一下今天的行程。', '不對，我是說明天下午那個會議。', 'Jarvis，先停一下！', '好啦好啦，就照你說的做。', '你剛剛說的那個檔案放在哪裡？', '我今天早上去公園走了一圈，天氣很好，回來的路上買了早餐，現在準備開始工作。'];
  const clips = [];
  for (const [i, l] of lines.entries()) clips.push(await voiceOf(ME, l, ...tones[i]));
  const cal = await enrollVoice(clips);
  log(`登記好了：門檻 ${cal.high}／${cal.low}，各段自己比 ${cal.self.join(' ')}`);
  const mine = await voiceOf(ME, '等一下，我想問你，今天是星期幾？', '+5%', '+4Hz');
  const also = await voiceOf(ME, '對了，你講完之後順便幫我查一下明天的天氣。', '+5%', '+4Hz');
  const progress = await voiceOf(ME, 'Jarvis，你現在在做什麼？做到哪裡了？', '+5%', '+4Hz');
  const bgQ = await voiceOf(ME, '背景那件工作現在進度怎麼樣？', '+5%', '+4Hz');
  const stranger = await voiceOf('zh-CN-YunxiNeural', '欸你看那個新聞了沒，聽說明天會下大雨。');
  const stranger2 = await voiceOf('zh-TW-HsiaoYuNeural', '喂，對，我晚一點再打給你喔。');
  const head = (pcm) => pcm.slice(0, Math.min(pcm.length, 16000 * 1.3));   // 跟畫面端一樣：講到約 1 秒（加上開口前留的一點）
  const voices = [], yields = [], notMe = [];
  probe.on('voice', (v) => voices.push(v));
  probe.on('yield', (v) => yields.push(v));

  ask('慢慢跟我講一個長一點的故事，大概十句話。');
  await waitFor(() => state() === 'speaking', 60000);
  await sleep(800);
  const d0 = decisions.length;
  for (const [id, pcm, name] of [[901, stranger, '旁人（男聲）'], [902, stranger2, '旁人（女聲，講電話）'], [903, await say(said.at(-1) || '從前從前有一個小村莊'), '他自己的回音']]) {
    const n = voices.length;
    injectVoice(id, head(pcm));
    const v = await waitFor(() => voices.slice(n).find((x) => x.id === id), 20000);
    injectBarge(pcm, id);
    await sleep(1500);
    check(`${name}說話 → 不理，繼續講`, !!v && v.who !== 'me' && state() === 'speaking' && decisions.length === d0 && !yields.length,
      v ? `聲紋 ${v.score.toFixed(2)} → ${v.who}，${state()}` : '沒有比對');
  }
  const a1 = asks.length;
  injectVoice(904, head(mine));
  const y = await waitFor(() => yields[0], 20000);
  const saidAt = said.length;
  await sleep(2500);
  check('你一開口 → 馬上停下來聽你說', !!y && state() === 'listening' && said.length === saidAt, y ? `聲紋 ${y.score.toFixed(2)}，${state()}，停下來後又唸了 ${said.length - saidAt} 句` : '沒有停');
  // 你問的是另一件事：故事不會被丟掉（沒有打斷大腦），這句等他講完再回答
  const d1 = decisions.length;
  injectUtterance(also);
  const dec = await waitFor(() => decisions.slice(d1).find((d) => /順便|天氣|講完/.test(d.text)), 30000);
  await sleep(4000);
  check('聽完你的話 → 不打斷手上的事，接著講', !!dec && dec.action !== 'CUT_IN' && dec.action !== 'STOP' && said.length > saidAt, dec ? `${dec.action}，之後又唸了 ${said.length - saidAt} 句` : '沒有判斷');
  // 問他在做什麼：旁邊直接回答，事情照做
  const y1 = yields.length, d2 = decisions.length, a2 = asks.length;
  injectVoice(905, head(progress));
  await waitFor(() => yields.length > y1, 20000);
  injectUtterance(progress);
  const dec2 = await waitFor(() => decisions.slice(d2).find((d) => /做什麼|哪裡/.test(d.text)), 30000);
  await sleep(1500);
  check('忙的時候問進度 → 旁邊回答，不交給大腦、不打斷', dec2?.action === 'SAY' && !!dec2.say && !asks.slice(a2).some((a) => /做什麼|做到哪/.test(a.text) && !/順便|天氣/.test(a.text)), dec2 ? `${dec2.action}：${dec2.say}` : '沒有判斷');
  const asked = await waitFor(() => asks.slice(a1).find((a) => /順便|天氣|講完/.test(a.text)), 120000);
  check('剛才那句等他講完才處理', !!asked, asked ? '有交給大腦' : '沒有交給大腦');
  await waitFor(() => state() === 'idle', 90000);
  await sleep(9500);                                   // 等接話時段過去
  await waitFor(() => state() === 'idle', 30000);

  // 背景有工作在跑（畫面 WORKING）：不用喊他，你開口就聽；回答你不會停掉背景工作
  if (running) {
    const sides = [];
    probe.on('side', (v) => sides.push(v));
    ask('請用 start_background_task 開一件背景工作，標題「等一下下」，內容是：用 Bash 執行 sleep 20，這個指令要分開執行 9 次，一次做完再做下一次（不要合併成一個指令、不要放到背景、不要省略），9 次都做完才回報「等完了」。開好就跟我說一聲。');
    await waitFor(() => running() > 0 && state() === 'idle', 90000);
    await sleep(9500);
    await waitFor(() => state() === 'idle', 30000);
    const a3 = asks.length, s3 = said.length;
    injectVoice(906, head(bgQ));
    const sd = await waitFor(() => sides[0], 20000);
    injectUtterance(bgQ);
    const got = await waitFor(() => asks.slice(a3).find((a) => /進度/.test(a.text)), 30000);
    await waitFor(() => said.length > s3 && state() !== 'thinking', 90000);
    check('背景工作中你直接開口 → 他聽到並回答，背景工作沒停', !!sd && !!got && said.length > s3 && running() > 0, `${sd ? '有聽' : '沒聽'}，${got ? '有回答' : '沒回答'}：${said.slice(s3).join('').slice(0, 80)}，背景還在跑 ${running()} 件`);
    const s4 = said.length;
    injectVoice(907, head(stranger));
    await sleep(2500);
    check('背景工作中旁人說話 → 不理', sides.length === 1 && said.length === s4 && state() !== 'thinking');
  }
  await waitFor(() => state() === 'idle', 90000);
  }

  if (only === 'working' && enrollVoice && running) {
  // ── 忙的時候（WORKING／處理中）聲紋沒認出你：叫了 Jarvis 就要有回應、旁人照樣不理（BARGE_ONLY=working 才跑）─────
  // 用「登記的是女聲、說話的是男聲」模擬聲紋不準：以前這種情況整段丟掉，一點聲音都沒有。
  log('── 忙的時候聲紋沒認出你');
  const { MsEdgeTTS, OUTPUT_FORMAT } = await import('msedge-tts');
  const voiceOf = async (voice, text, rate = '+0%', pitch = '+0Hz') => {
    for (let i = 0; ; i++) {
      try {
        const t = new MsEdgeTTS();
        await t.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        const { audioStream } = await t.toStream(text, { rate, pitch });
        const parts = [];
        for await (const c of audioStream) parts.push(c);
        t.close();
        if (!parts.length) throw new Error('沒有合成出聲音');
        const raw = await toPcm16(Buffer.concat(parts));
        return new Int16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
      } catch (e) { if (i >= 4) throw e; await sleep(1500); }
    }
  };
  const ME = 'zh-TW-HsiaoChenNeural', OTHER = 'zh-CN-YunxiNeural';
  const tones = [['+0%', '+0Hz'], ['-10%', '-8Hz'], ['+15%', '+12Hz'], ['+25%', '+0Hz'], ['+0%', '+18Hz'], ['-5%', '+0Hz']];
  const lines = ['Jarvis，幫我看一下今天的行程。', '不對，我是說明天下午那個會議。', 'Jarvis，先停一下！', '好啦好啦，就照你說的做。', '你剛剛說的那個檔案放在哪裡？', '我今天早上去公園走了一圈，天氣很好，回來的路上買了早餐，現在準備開始工作。'];
  const clips = [];
  for (const [i, l] of lines.entries()) clips.push(await voiceOf(ME, l, ...tones[i]));
  const cal = await enrollVoice(clips);
  log(`登記好了：門檻 ${cal.high}／${cal.low}`);
  const head = (pcm) => pcm.slice(0, Math.min(pcm.length, 16000 * 1.3));
  const voices = [], notMe = [];
  probe.on('voice', (v) => voices.push(v));
  probe.on('not-me', (t) => notMe.push(t));
  const callProgress = await voiceOf(OTHER, 'Jarvis，背景那件工作現在做到哪裡了？');
  const chat = await voiceOf(OTHER, '欸你看那個新聞了沒，聽說明天會下大雨。');
  const callLater = await voiceOf(OTHER, 'Jarvis，等一下也幫我在工作資料夾建一個叫待辦的資料夾。');
  const feed = async (id, pcm) => {
    const n = voices.length;
    injectVoice(id, head(pcm));
    const v = await waitFor(() => voices.slice(n).find((x) => x.id === id), 20000);
    injectBarge(pcm, id);
    return v;
  };

  // 1. 背景有工作在跑、他自己有空（WORKING）
  ask('請用 start_background_task 開一件背景工作，標題「等一下下」，內容是：用 Bash 執行 sleep 20，這個指令要分開執行 9 次，一次做完再做下一次（不要合併成一個指令、不要放到背景、不要省略），9 次都做完才回報「等完了」。開好就跟我說一聲。');
  await waitFor(() => running() > 0 && state() === 'idle', 90000);
  await sleep(9500);
  await waitFor(() => state() === 'idle', 30000);
  let s0 = said.length, t0 = Date.now();
  const v1 = await feed(911, callProgress);
  const replied = await waitFor(() => said.length > s0, 60000);
  check('WORKING 時聲紋沒認出、但有叫 Jarvis → 有回應', !!replied && running() > 0,
    `${v1 ? `聲紋 ${v1.score.toFixed(2)} → ${v1.who}` : '沒有比對'}，${replied ? Math.round((Date.now() - t0) / 1000) + ' 秒後回：' + said.slice(s0).join('').slice(0, 80) : '沒有回應'}`);
  await waitFor(() => state() === 'idle', 90000);
  await sleep(9500);
  await waitFor(() => state() === 'idle', 30000);
  s0 = said.length;
  const a0 = asks.length, nm0 = notMe.length;
  const v2 = await feed(912, chat);
  await waitFor(() => notMe.length > nm0, 20000);
  await sleep(2000);
  check('WORKING 時旁人聊天（沒叫 Jarvis）→ 不理', said.length === s0 && asks.length === a0,
    `${v2 ? `聲紋 ${v2.score.toFixed(2)} → ${v2.who}` : '沒有比對'}，${notMe.length > nm0 ? '有辨識、記進日誌' : '沒辨識'}${said.length > s0 ? '，但開口了：' + said.slice(s0).join('') : ''}`);

  // 2. 他自己在前景做一件久的事（處理中）
  await waitFor(() => state() === 'idle', 30000);
  ask('不用先講話，直接用 Bash 執行這個指令：node -e "setTimeout(()=>console.log(1),25000)"，執行 2 次，一次做完再做下一次，這件事你自己在前景做，不要交給背景、不要派小幫手、不要改指令，做完只說「好了」。');
  await waitFor(() => state() === 'thinking', 20000);
  await sleep(3000);
  s0 = said.length; t0 = Date.now();
  const v3 = await feed(913, callLater);
  const ack = await waitFor(() => said.slice(s0).find((s) => /聽到|等一下|做完就/.test(s)), 30000);
  check('處理中聽到叫 Jarvis 的另一件事 → 幾秒內先回一句', !!ack,
    `${v3 ? `聲紋 ${v3.score.toFixed(2)} → ${v3.who}` : '沒有比對'}，${ack ? Math.round((Date.now() - t0) / 1000) + ' 秒後說：' + ack : '沒有出聲：' + said.slice(s0).join('')}`);
  const later = await waitFor(() => asks.find((a) => a.opts?.overheard && /[待代]辦/.test(a.text)), 180000);
  check('這一輪做完後把那件事交給大腦', !!later, later ? '有' : '沒有');
  await waitFor(() => state() === 'idle', 120000);
  }

  if (only === 'dispatch') {
  // ── 調度模式（BARGE_ONLY=dispatch 才跑）：要動手的事派給背景、自己馬上有空；忙的時候 LINE 來訊息先回應 ─────
  log('── 調度模式');
  const lineBusy = [];
  probe.on('line-busy', (d) => lineBusy.push(d));
  ask('把工作資料夾裡的六份資料檔一份一份讀過，每份寫一句重點，存成工作資料夾裡的「摘要.txt」。');
  const t0 = Date.now();
  const started = await waitFor(() => running() > 0, 90000);
  const free = await waitFor(() => state() === 'idle', 60000);
  check('要動手的事 → 派給背景、自己馬上有空', !!started && !!free, `${Math.round((Date.now() - t0) / 1000)} 秒後有空，背景 ${running()} 件`);
  const made = await waitFor(() => fs.existsSync(path.join(work, '摘要.txt')), 240000);
  check('背景把事情做完', !!made);
  await waitFor(() => running() === 0 && state() === 'idle', 120000);
  await sleep(3000);
  await waitFor(() => state() === 'idle', 60000);

  const calls = [];
  const line = makeLine(async (url, o) => { calls.push({ url, body: JSON.parse(o.body) }); return { ok: true, text: async () => '' }; });
  const msg = (userId, text, replyToken) => ({ type: 'message', source: { type: 'user', userId }, replyToken, message: { type: 'text', text } });
  const texts = (from) => calls.slice(from).filter((c) => /message\/(reply|push)/.test(c.url));
  ask('用一個 PowerShell 指令 Start-Sleep -Seconds 40，跑完之後只說「好了」。這個你自己跑，不要交給背景。');
  await waitFor(() => state() === 'thinking', 10000);
  await sleep(6000);
  let c = calls.length;
  line.event(msg('me', '你現在在做什麼？進度到哪了？', 'd1'));
  const ans = await waitFor(() => texts(c)[0], 25000);
  check('忙的時候 LINE 問進度 → 馬上回、手上的事不停', !!ans && lineBusy.at(-1)?.action === 'SAY' && state() !== 'idle', ans ? ans.body.messages[0].text.slice(0, 100) : '沒有回' + JSON.stringify(lineBusy.at(-1) || {}));
  c = calls.length;
  line.event(msg('me', '另外幫我在工作資料夾建一個叫「待辦」的資料夾。', 'd2'));
  const ack = await waitFor(() => texts(c)[0], 25000);
  check('忙的時候 LINE 交代另一件事 → 先回收到、不打斷', !!ack && /收到/.test(ack.body.messages[0].text) && lineBusy.at(-1)?.action === 'LATER' && state() !== 'idle', ack ? ack.body.messages[0].text.slice(0, 100) : '沒有回' + JSON.stringify(lineBusy.at(-1) || {}));
  const folder = await waitFor(() => fs.existsSync(path.join(work, '待辦')), 240000);
  check('忙完之後那件事有做', !!folder, `之後又傳了 ${texts(c).length - 1} 則 LINE`);
  await waitFor(() => running() === 0 && state() === 'idle', 120000);
  }

  if (!only || only === 'hud') {
  // ── 七、畫面狀態：講完一句又去用工具時，畫面要回到處理中，不能一直停在 SPEAKING ─────
  log('── 畫面狀態');
  // 每唸完一句就看一次：這一輪還沒做完、而且要唸的都唸完了，畫面就該是處理中。
  let gaps = [];
  for (let attempt = 0; attempt < 3 && !gaps.length; attempt++) {
    await waitFor(() => state() === 'idle', 30000);
    const onPlayed = (p) => { if (p.allPlayed && !p.turnDone) gaps.push(p.state); };
    probe.on('played', onPlayed);
    ask('先只說一句「好，我來數一下」，然後用一個 PowerShell 指令先 Start-Sleep -Seconds 8 再列出工作資料夾裡的檔案，最後告訴我總共有幾個檔案。這件事你自己做，不要交給背景。');
    await sleep(2000);
    await waitFor(() => state() === 'idle', 120000);
    probe.off('played', onPlayed);
    if (!gaps.length) log('這次那一句沒有在做事途中唸完，再試一次');
  }
  check('講完一句又去做事 → 畫面回到處理中', gaps.length > 0 && gaps.every((g) => g === 'thinking'), gaps.length ? '唸完、還在做事時畫面是 ' + gaps.join('、') : '三次都測不到');
  }

  if (only === 'wake' && feedMic) {
  // ── 八、喊 Hey Jarvis 再說話（macOS，用內建 say 合成）：整段聲音從畫面端的麥克風入口餵進去，
  // 走真的喚醒詞、靜音判斷、辨識、聲紋。說話的聲音故意跟登記的聲紋不同（模擬聲紋把本人認錯），
  // 中間停 1.5 秒，要聽成同一句、而且要回答，不能回到待命。
  log('── 喚醒後說話');
  const sayWav = (text, voice) => new Promise((resolve, reject) => {
    const f = path.join(os.tmpdir(), `jarvis-wake-${process.pid}-${Math.random().toString(36).slice(2)}.wav`);
    execFile('say', ['-v', voice, '-o', f, '--file-format=WAVE', '--data-format=LEI16@16000', text], (err) => {
      try {
        if (err) return reject(err);
        const b = fs.readFileSync(f);
        let o = 12;
        while (o + 8 <= b.length && b.toString('ascii', o, o + 4) !== 'data') o += 8 + b.readUInt32LE(o + 4);
        const n = Math.min(b.readUInt32LE(o + 4), b.length - o - 8) >> 1;
        resolve(Int16Array.from({ length: n }, (_, i) => b.readInt16LE(o + 8 + i * 2)));
      } finally { fs.rmSync(f, { force: true }); }
    });
  });
  const gap = (s) => new Int16Array(Math.round(16000 * s));
  const join = (...parts) => { const out = new Int16Array(parts.reduce((a, p) => a + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
  if (enrollVoice) {
    const clips = [];
    for (const l of ['今天天氣很好，我們去公園走走吧。', '幫我把昨天的會議紀錄整理一下。', '你剛剛說的那個檔案放在哪裡？', '我晚一點再跟你確認明天的行程。']) clips.push(await sayWav(l, 'Meijia'));
    const cal = await enrollVoice(clips);
    log(`登記聲紋（Meijia）：門檻 ${cal.high}／${cal.low}`);
  }
  const heyJ = await sayWav('Hey Jarvis', 'Samantha');
  const cmd = join(heyJ, gap(0.7), await sayWav('請幫我算一下，', 'Eddy (Chinese (Taiwan))'), gap(1.5), await sayWav('三加五等於多少？', 'Eddy (Chinese (Taiwan))'), gap(3));
  const notMe = [], a0 = asks.length, s0 = said.length;
  probe.on('not-me', (t) => notMe.push(t));
  await waitFor(() => state() === 'idle', 30000);
  log('餵完聲音，畫面端：' + JSON.stringify(await feedMic(join(gap(1), cmd))));
  const asked = await waitFor(() => asks.slice(a0).find((a) => /三|3/.test(a.text)), 30000);
  check('喊 Hey Jarvis 後說話（聲紋不像）→ 照樣聽', !!asked && !notMe.length, asked ? `聽到「${asked.text}」` : notMe.length ? '被聲紋擋掉：' + notMe.join('／') : '沒聽到（狀態 ' + state() + '）');
  check('中間停 1.5 秒 → 還是同一句', !!asked && /算/.test(asked.text) && /三|3/.test(asked.text) && asks.slice(a0).length === 1, asks.slice(a0).map((a) => a.text).join('／'));
  const answered = await waitFor(() => said.slice(s0).find((s) => /8|八/.test(s)), 60000);
  check('有回答', !!answered, answered || said.slice(s0).join('／') || '沒說話');
  await waitFor(() => state() === 'idle', 60000);
  }

  const ok = results.every(Boolean);
  log(ok ? `插話測試 ${results.length} 項全部通過` : `插話測試：${results.filter((x) => !x).length}／${results.length} 項失敗`);
  return ok;
}
