// 畫面端：收麥克風、判斷你說完了沒、播放 Jarvis 的聲音、畫 HUD。
const $ = (id) => document.getElementById(id);
// hudMode: "orb" → 只顯示圓圈（要在下面量畫布大小之前套上）
if (new URLSearchParams(location.search).get('mode') === 'orb') document.documentElement.classList.add('orb');
const SR = 16000;
const LABEL = {
  idle: ['STANDBY', '待命'], listening: ['LISTENING', '聆聽中，請說話'],
  thinking: ['PROCESSING', '處理中'], speaking: ['SPEAKING', '回報中'],
  working: ['WORKING', '背景工作中'],
};
let state = 'idle';
let stateNote = '';
let bg = [];                   // 背景正在跑的工作（標題）
// 畫面上看到的狀態：他有空、但背景有工作在跑，就顯示 WORKING（麥克風和喚醒詞照樣當作待命）
const look = () => (state === 'idle' && bg.length ? 'working' : state);
let wakeOn = false;

// ── 麥克風 ────────────────────────────────────────────────────────────
let ctx, stream, node, listening = false;
let chunks = [], speechMs = 0, silenceMs = 0, started = false, floor = 0.004, waitTimer = null, skipMs = 0;
let maxMs = 180000;            // 一次最多聽多久（設定檔的 listenMaxSeconds），到了就先送出去
let endMs = 2000;              // 停頓多久才算講完（設定檔的 endSilenceMs）
let micLevel = 0;

async function micReady() {
  if (ctx) return;
  stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  ctx = new AudioContext({ sampleRate: SR });
  await ctx.audioWorklet.addModule('mic-worklet.js');
  node = new AudioWorkletNode(ctx, 'mic');
  ctx.createMediaStreamSource(stream).connect(node);
  node.port.onmessage = (e) => onAudio(e.data);
}

function toPcm(list) {
  const n = list.reduce((a, c) => a + c.length, 0);
  const pcm = new Int16Array(n);
  let o = 0;
  for (const c of list) for (let i = 0; i < c.length; i++) pcm[o++] = Math.max(-32768, Math.min(32767, c[i] * 32768));
  return pcm;
}

function onAudio(f32) {
  let sum = 0;
  for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
  const rms = Math.sqrt(sum / f32.length);
  micLevel = Math.max(rms, micLevel * 0.8);

  // 待命時把聲音交給主程式判斷有沒有人喊「Hey Jarvis」（只在這台電腦上判斷）。
  if (!listening) {
    if (barge) bargeVad(f32, rms);
    if (wakeOn && state === 'idle') window.jarvis.send('audio', new Uint8Array(toPcm([f32]).buffer));
    return;
  }
  const ms = (f32.length / SR) * 1000;
  if (skipMs > 0) { skipMs -= ms; return; }      // 剛被喚醒：先略過「Jarvis」的尾音和提示音
  const loud = rms > Math.max(0.012, floor * 3.5);
  if (!loud) floor = floor * 0.97 + rms * 0.03;   // 背景音量慢慢跟著環境走

  if (!started) {
    chunks.push(f32);
    if (chunks.length > 10) chunks.shift();        // 留一點開口前的聲音，字頭才不會被切掉
    if (loud) {
      speechMs += ms;
      if (speechMs >= 120) { started = true; clearTimeout(waitTimer); newEndpointer(speechMs, 0, chunks.length * ms); }
    } else speechMs = 0;
    return;
  }
  chunks.push(f32);
  const ev = ep.feed(ms, loud);
  speechMs = ep.speechMs; silenceMs = ep.silenceMs;
  if (ev === 'check') {                               // 靜音 2 秒：先送去辨識，看文字像不像講完了
    checkLen = chunks.length;
    window.jarvis.send('end-check', ++checkId, new Uint8Array(toPcm(chunks).buffer));
  } else if (ev === 'finish') finish();
  else if (ev === 'finish-trim') finish(checkLen);
}

// 講完了沒（web/vad.js）。設定檔 endSilenceSeconds / endExtendSeconds / endMaxExtends 由主程式傳過來。
let endOpts = {}, ep = null, checkLen = 0, checkId = 0;
function newEndpointer(speech = 0, silence = 0, total = 0) {
  ep = new JarvisVad.Endpointer({ ...endOpts, maxMs });
  ep.start(speech, silence, total);
  checkLen = 0;
}
window.jarvis.on('end-verdict', (id, unfinished) => {
  if (!listening || !started || !ep || id !== checkId) return;
  if (ep.verdict(!!unfinished) === 'finish-trim') finish(checkLen);
});

// 他在處理或說話時也一直聽：門檻比平常高（他自己的聲音會從喇叭漏進來），
// 聽到一段話就整段送出去，由主程式辨識、認出回音、交給判斷員。
// 講了大約 1 秒就先送一小段出去比對聲紋（再短就分不太出來）：是使用者本人，主程式會馬上叫他閉嘴、改成聽你說（take-over）。
// 他在說話（播放中）時另外用 gate 判斷：門檻跟著他自己的播放音量走（加上回音消除，他自己的聲音不會觸發），
// 你連續講到約 0.4 秒就送 'barge-start'，主程式馬上叫他閉嘴聽你說，不用等聲紋（聲紋常把你認錯成別人）。
let barge = false, bChunks = [], bSpeech = 0, bSilence = 0, bStarted = false, bId = 0, bSent = false;
const gate = new JarvisVad.BargeGate();
let outHold = 0;
const outBuf = new Float32Array(128);
function outRms() {
  if (!analyser || !current) return 0;
  analyser.getFloatTimeDomainData(outBuf);
  let s = 0;
  for (let i = 0; i < outBuf.length; i++) s += outBuf[i] * outBuf[i];
  return Math.sqrt(s / outBuf.length);
}
function bargeReset() { bChunks = []; bSpeech = 0; bSilence = 0; bStarted = false; bSent = false; bId++; gate.reset(); }
function bargeVad(f32, rms) {
  const ms = (f32.length / SR) * 1000;
  let loud;
  if (state === 'speaking') {
    outHold = Math.max(outRms(), outHold * 0.85);   // 喇叭的聲音繞回麥克風會晚一點，保留一下最近的音量
    const g = gate.feed(ms, rms, outHold, floor);
    loud = g.loud;
    if (g.start) window.jarvis.send('barge-start', bId);
  } else loud = rms > Math.max(0.015, floor * 4);
  if (!loud && state !== 'speaking') floor = floor * 0.97 + rms * 0.03;
  bChunks.push(f32);
  if (!bStarted) {
    if (bChunks.length > 10) bChunks.shift();
    if (loud) { bSpeech += ms; if (bSpeech >= 200) bStarted = true; } else bSpeech = 0;
    return;
  }
  if (loud) { bSpeech += ms; bSilence = 0; } else bSilence += ms;
  if (!bSent && bSpeech >= 1000) { bSent = true; window.jarvis.send('barge-voice', bId, new Uint8Array(toPcm(bChunks).buffer)); }
  if (bSilence >= 800 || bChunks.length * ms >= 15000) {
    const enough = bSpeech >= 400;
    const pcm = toPcm(bChunks), id = bId;
    bargeReset();
    if (enough) window.jarvis.send('barge-utterance', new Uint8Array(pcm.buffer), id);
  }
}
// 聲紋說是你：這段話不再當插話，直接接成一般的聆聽，等你講完整句再送出去（開頭已經錄到的不會丟）。
window.jarvis.on('take-over', (id) => {
  if (!barge || id !== bId) return;
  chunks = bChunks; speechMs = bSpeech; silenceMs = bSilence; started = true; skipMs = 0;
  newEndpointer(bSpeech, bSilence, (bChunks.reduce((a, c) => a + c.length, 0) / SR) * 1000);
  bChunks = [];
  listening = true;
  clearTimeout(waitTimer);
});
window.jarvis.on('barge', async (on) => {
  bargeReset();
  barge = !!on;
  if (barge) { try { await micReady(); if (ctx.state === 'suspended') await ctx.resume(); } catch { barge = false; } }
});

// upto：只送到第幾小段（上次送去檢查的那段，後面只是靜音；長度一樣主程式就直接用剛才辨識好的文字）
function finish(upto) {
  listening = false;
  clearTimeout(waitTimer);
  checkId++;
  if (speechMs < 250) { window.jarvis.send('silence'); return; }
  const pcm = toPcm(upto > 0 ? chunks.slice(0, upto) : chunks);
  chunks = [];
  window.jarvis.send('utterance', new Uint8Array(pcm.buffer));
}

window.jarvis.on('listen', async (waitSeconds, afterWake, maxSeconds, endpoint) => {
  if (maxSeconds > 0) maxMs = maxSeconds * 1000;
  if (endpoint) endOpts = endpoint;
  try {
    await micReady();
  } catch (e) {
    $('status-zh').textContent = '麥克風打不開：' + e.message;
    window.jarvis.send('silence');
    return;
  }
  if (ctx.state === 'suspended') await ctx.resume();
  chunks = []; speechMs = 0; silenceMs = 0; started = false;
  skipMs = afterWake ? 250 : 0;
  listening = true;
  clearTimeout(waitTimer);
  waitTimer = setTimeout(() => {
    if (listening && !started) { listening = false; window.jarvis.send('silence'); }
  }, waitSeconds * 1000);
});

window.jarvis.on('stop-listening', () => { listening = false; clearTimeout(waitTimer); chunks = []; });

// ── 播放 ──────────────────────────────────────────────────────────────
let out, analyser, voiceIn, robot = true, current = null, outLevel = 0;
const spectrum = new Uint8Array(64);

function outReady() {
  if (!out) {
    out = new AudioContext();
    analyser = out.createAnalyser();
    analyser.fftSize = 128;
    analyser.smoothingTimeConstant = 0.7;
    analyser.connect(out.destination);
    // 機器人音效：原聲加一點低頻，再疊一層很短的回授延遲（金屬共鳴）和輕微的顫動。
    voiceIn = out.createGain();
    const body = out.createBiquadFilter(); body.type = 'lowshelf'; body.frequency.value = 220; body.gain.value = 4;
    const dry = out.createGain(); dry.gain.value = 0.85;
    voiceIn.connect(body).connect(dry).connect(analyser);
    if (robot) {
      const delay = out.createDelay(0.05); delay.delayTime.value = 0.0075;
      const fb = out.createGain(); fb.gain.value = 0.5;
      const wet = out.createGain(); wet.gain.value = 0.32;
      const tone = out.createBiquadFilter(); tone.type = 'bandpass'; tone.frequency.value = 1500; tone.Q.value = 0.6;
      body.connect(delay); delay.connect(fb).connect(delay); delay.connect(tone).connect(wet).connect(analyser);
      const lfo = out.createOscillator(); lfo.frequency.value = 0.35;
      const depth = out.createGain(); depth.gain.value = 0.0012;
      lfo.connect(depth).connect(delay.delayTime); lfo.start();
    }
  }
  if (out.state === 'suspended') out.resume();
  return out;
}

function fallbackSpeak(text, done) {
  const u = new SpeechSynthesisUtterance(text);
  const v = speechSynthesis.getVoices().find((x) => x.lang === 'zh-TW');
  if (v) u.voice = v;
  u.lang = 'zh-TW';
  u.rate = 1.35;
  u.onend = u.onerror = done;
  current = { stop: () => speechSynthesis.cancel() };
  speechSynthesis.speak(u);
}

let minSeq = 0;   // 這個編號以前的句子都被打斷了，不要再播
window.jarvis.on('play', async (id, b64, text, seq = 0) => {
  let finished = false;
  const done = () => { if (finished) return; finished = true; current = null; window.jarvis.send('played', id); };
  if (seq < minSeq) { done(); return; }
  if (!b64) { fallbackSpeak(text, done); return; }
  try {
    const ac = outReady();
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const buf = await ac.decodeAudioData(bytes.buffer);
    if (seq < minSeq) { done(); return; }      // 解碼期間被打斷了
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.connect(voiceIn);
    src.onended = done;
    current = { stop: () => { src.onended = null; try { src.stop(); } catch {} done(); } };
    src.start();
  } catch (e) {
    fallbackSpeak(text, done);
  }
});

window.jarvis.on('hush', (seq) => { if (seq) minSeq = seq; if (current) current.stop(); });

window.jarvis.on('chime', () => {   // 被喚醒時的兩聲短音
  const ac = outReady();
  [[880, 0], [1320, 0.09]].forEach(([freq, at]) => {
    const o = ac.createOscillator(), g = ac.createGain();
    o.type = 'sine'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, ac.currentTime + at);
    g.gain.exponentialRampToValueAtTime(0.12, ac.currentTime + at + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + at + 0.1);
    o.connect(g).connect(ac.destination);
    o.start(ac.currentTime + at); o.stop(ac.currentTime + at + 0.11);
  });
});

// ── 文字 ──────────────────────────────────────────────────────────────
let replyTurn = '';
function paint() {
  const v = look();
  $('hud').className = v;
  const [en, zh] = LABEL[v] || [v.toUpperCase(), ''];
  $('status-en').textContent = v === 'working' && bg.length > 1 ? en + ' ×' + bg.length : en;
  // 背景有好幾件時輪流顯示標題，每四秒換一件
  $('status-zh').textContent = v === 'working' ? bg[Math.floor(Date.now() / 4000) % bg.length] : (stateNote ? zh + '・' + stateNote : zh);
  // 他在聽、在想、在說話時，背景工作改在右上角顯示
  const tag = $('tag-tasks');
  tag.textContent = bg.length && v !== 'working' ? 'WORKING ×' + bg.length : '';
  tag.title = bg.length ? '背景工作：' + bg.join('、') : '背景工作';
  tag.className = 'tag' + (tag.textContent ? ' on' : '');
}
window.jarvis.on('state', (next, note) => {
  state = next;
  stateNote = note || '';
  paint();
});
window.jarvis.on('caption', (who, text) => {
  if (who === 'detail') { $('user').textContent = text; return; }
  const reply = $('reply');
  if (who === 'user') { $('user').textContent = text; replyTurn = ''; reply.textContent = ''; reply.classList.remove('more'); return; }
  replyTurn = (replyTurn + text).slice(-800);
  reply.textContent = replyTurn;
  reply.scrollTop = reply.scrollHeight;            // 永遠顯示最新的那幾行
  reply.classList.toggle('more', reply.scrollHeight > reply.clientHeight + 2);
});
window.jarvis.on('tasks', (list) => {
  bg = Array.isArray(list) ? list.map(String) : Array.from({ length: Number(list) || 0 }, () => '背景工作');
  paint();
});
window.jarvis.on('activity', (name) => { $('status-zh').textContent = '處理中・' + name; });
window.jarvis.on('engine', (engine) => {
  $('tag-asr').textContent = engine === 'remote' ? 'ASR REMOTE' : 'ASR LOCAL';
  $('tag-asr').title = engine === 'remote' ? '語音辨識：遠端伺服器' : '語音辨識：這台電腦';
});
window.jarvis.on('info', async (info) => {
  $('tag-model').textContent = info.model;
  $('tag-key').textContent = info.hotkey;
  wakeOn = !!info.wake;
  if (info.endpoint) endOpts = info.endpoint;
  if (info.robot !== undefined) robot = !!info.robot;
  $('tag-wake').className = 'tag ' + (wakeOn ? 'on' : 'off');
  if (wakeOn && info.wake !== 'preview') {
    try { await micReady(); } catch (e) { $('status-zh').textContent = '麥克風打不開：' + e.message; $('tag-wake').className = 'tag off'; }
  }
});
setInterval(() => { if (look() === 'working' && bg.length > 1) paint(); }, 4000);
setInterval(() => { $('clock').textContent = new Date().toLocaleTimeString('zh-TW', { hour12: false }); }, 1000);

// ── HUD 動畫 ──────────────────────────────────────────────────────────
const TONE = { idle: [56, 200, 255], listening: [77, 255, 195], thinking: [255, 179, 71], speaking: [90, 169, 255], working: [185, 140, 255] };
const SPIN = { idle: 0.25, listening: 0.6, thinking: 2.2, speaking: 0.9, working: 1.1 };
const reactor = $('reactor'), wave = $('wave');
const dpr = Math.max(1, window.devicePixelRatio || 1);
// 畫布的實際像素跟著顯示大小走；切換外觀時圓圈大小會變，要重新量。
function fit() { for (const c of [reactor, wave]) { if (c.clientWidth) { c.width = c.clientWidth * dpr; c.height = c.clientHeight * dpr; } } }
fit();
window.jarvis.on('look', (mode) => { document.documentElement.classList.toggle('orb', mode === 'orb'); fit(); });
const rc = reactor.getContext('2d'), wc = wave.getContext('2d');
let tone = TONE.idle.slice(), angle = 0, level = 0, last = performance.now();
const history = new Array(96).fill(0);

function rgba(a) { return `rgba(${tone[0] | 0},${tone[1] | 0},${tone[2] | 0},${a})`; }

function arc(r, from, to, width, alpha) {
  rc.beginPath();
  rc.arc(0, 0, r, from, to);
  rc.lineWidth = width;
  rc.strokeStyle = rgba(alpha);
  rc.stroke();
}

function draw(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  const v = look();
  const target = TONE[v] || TONE.idle;
  for (let i = 0; i < 3; i++) tone[i] += (target[i] - tone[i]) * 0.12;

  // 音量：說話時取輸出的頻譜，其餘取麥克風
  let want = 0;
  if (state === 'speaking' && analyser) {
    analyser.getByteFrequencyData(spectrum);
    let s = 0;
    for (let i = 2; i < 40; i++) s += spectrum[i];
    want = Math.min(1, s / 38 / 150);
  } else if (state === 'listening' || state === 'idle') {
    want = Math.min(1, micLevel * (state === 'listening' ? 9 : 4));
  } else if (v === 'working') {
    want = 0.15 + 0.12 * Math.sin(now / 420);   // 背景在跑：慢慢地呼吸
  } else {
    want = 0.25 + 0.2 * Math.sin(now / 160);
  }
  level += (want - level) * 0.3;
  outLevel = level;
  angle += dt * (SPIN[v] || 0.3) * (1 + level * 1.5);

  // ── 反應爐 ──
  const S = reactor.width, R = S / 2;
  rc.setTransform(1, 0, 0, 1, 0, 0);
  rc.clearRect(0, 0, S, S);
  rc.translate(R, R);
  rc.scale(R / 75, R / 75);
  rc.lineCap = 'butt';

  rc.save();                                  // 外圈刻度
  rc.rotate(angle * 0.3);
  for (let i = 0; i < 72; i++) {
    const big = i % 6 === 0;
    rc.rotate((Math.PI * 2) / 72);
    rc.beginPath();
    rc.moveTo(0, -70);
    rc.lineTo(0, big ? -64 : -67);
    rc.lineWidth = big ? 1.4 : 0.7;
    rc.strokeStyle = rgba(big ? 0.75 : 0.35);
    rc.stroke();
  }
  rc.restore();

  rc.save(); rc.rotate(-angle);               // 三段弧
  for (let i = 0; i < 3; i++) arc(58, i * 2.094, i * 2.094 + 1.5, 3, 0.8);
  rc.restore();
  rc.save(); rc.rotate(angle * 1.7);          // 細的雙弧
  arc(50, 0, 2.4, 1.2, 0.55); arc(50, 3.14, 5.2, 1.2, 0.55);
  rc.restore();
  rc.save(); rc.rotate(-angle * 2.4);         // 內圈短弧
  for (let i = 0; i < 6; i++) arc(41, i * 1.047, i * 1.047 + 0.55, 4, 0.3 + level * 0.5);
  rc.restore();

  rc.beginPath();                             // 會隨音量起伏的聲波環
  for (let i = 0; i <= 64; i++) {
    const a = (i / 64) * Math.PI * 2;
    const bin = spectrum[(i % 32) + 2] / 255;
    const wob = state === 'speaking' ? bin * 9 : level * 7 * (0.5 + 0.5 * Math.sin(a * 5 + now / 120));
    const r = 31 + wob;
    if (i === 0) rc.moveTo(Math.cos(a) * r, Math.sin(a) * r); else rc.lineTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  rc.closePath();
  rc.lineWidth = 1.3;
  rc.strokeStyle = rgba(0.85);
  rc.stroke();

  const coreR = 17 + level * 7 + Math.sin(now / 600) * 1.2;   // 核心
  const g = rc.createRadialGradient(0, 0, 0, 0, 0, coreR * 1.9);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.25, rgba(0.9));
  g.addColorStop(0.6, rgba(0.25));
  g.addColorStop(1, rgba(0));
  rc.fillStyle = g;
  rc.beginPath(); rc.arc(0, 0, coreR * 1.9, 0, Math.PI * 2); rc.fill();
  arc(coreR, 0, Math.PI * 2, 1, 0.9);

  // ── 底部波形 ──
  history.push(level); history.shift();
  const W = wave.width, H = wave.height, mid = H / 2, bw = W / history.length;
  wc.clearRect(0, 0, W, H);
  for (let i = 0; i < history.length; i++) {
    const edge = Math.sin((i / (history.length - 1)) * Math.PI);
    const h = Math.max(1 * dpr, history[i] * H * 0.9 * (0.35 + 0.65 * edge));
    wc.fillStyle = rgba(0.25 + 0.6 * (i / history.length));
    wc.fillRect(i * bw + bw * 0.2, mid - h / 2, bw * 0.6, h);
  }
  requestAnimationFrame(draw);
}
requestAnimationFrame(draw);

// ── LINE 傳來的媒體：用 Chromium 解開（在沙箱裡），不寫檔 ──────────────────────
async function decodeVoice(bytes) {
  const buf = await new OfflineAudioContext(1, 1, SR).decodeAudioData(bytes.slice().buffer);   // 會順便轉成 16 kHz
  const pcm = new Int16Array(buf.length);
  const chans = Array.from({ length: buf.numberOfChannels }, (_, i) => buf.getChannelData(i));
  for (let i = 0; i < pcm.length; i++) {
    let v = 0;
    for (const c of chans) v += c[i];
    pcm[i] = Math.max(-32768, Math.min(32767, (v / chans.length) * 32768));
  }
  return new Uint8Array(pcm.buffer);
}

// 縮到長邊 1920 以內、照 EXIF 轉正、重新存成 JPEG（拍攝地點之類的資訊也就不留了）。
async function shrinkImage(bytes, type) {
  const bmp = await createImageBitmap(new Blob([bytes], { type }));
  const k = Math.min(1, 1920 / Math.max(bmp.width, bmp.height));
  const c = new OffscreenCanvas(Math.max(1, Math.round(bmp.width * k)), Math.max(1, Math.round(bmp.height * k)));
  const g = c.getContext('2d');
  g.fillStyle = '#fff';            // 透明的地方補白底
  g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingQuality = 'high';
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality: 0.85 })).arrayBuffer());
}

window.jarvis.on('media-job', async (id, kind, bytes, type) => {
  try { window.jarvis.send('media-done', id, kind === 'voice' ? await decodeVoice(bytes) : await shrinkImage(bytes, type)); }
  catch (e) { window.jarvis.send('media-done', id, null, String(e?.message || e)); }
});
