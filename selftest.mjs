// 自我測試（npm run selftest）：不用麥克風，把整條路走一遍。
// 合成一句話 → 轉成 16 kHz → 語音辨識 → 丟給大腦 → 把回覆合成語音。
import { execFile } from 'node:child_process';

function toPcm16(mp3) {
  return new Promise((resolve, reject) => {
    const p = execFile('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out)));
    p.stdin.end(mp3);
  });
}

export async function selfTest({ cfg, stt, tts, Brain, log, control }) {
  const results = [];
  const check = (name, ok, detail) => { results.push(ok); log(`${ok ? '通過' : '失敗'}  ${name}  ${detail || ''}`); };

  const phrase = '請幫我看一下現在幾點';
  const mp3 = await tts.synth(phrase);
  check('語音合成', !!mp3, mp3 ? `${mp3.length} bytes` : '沒有聲音');

  let heard = { text: '' };
  if (mp3) {
    const engine = await stt.start();
    const raw = await toPcm16(mp3);
    const pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.byteLength >> 1);
    try {
      heard = await stt.transcribe(pcm);
      check('語音辨識', /幫我看/.test(heard.text), `引擎 ${heard.engine}（啟動時 ${engine}），${heard.ms} ms，聽到「${heard.text}」`);
    } catch (e) {
      check('語音辨識', false, e.message);
    }
  }

  const brain = new Brain(cfg);
  let reply = '', firstMs = 0;
  const t0 = Date.now();
  const done = new Promise((resolve) => {
    brain.on('text', (d) => { if (!firstMs) firstMs = Date.now() - t0; reply += d; });
    brain.on('done', resolve);
    brain.on('error', (e) => resolve({ ok: false, error: e.message }));
    setTimeout(() => resolve({ ok: false, error: '90 秒沒有回應' }), 90000);
  });
  brain.control = control;
  brain.start();
  brain.send(heard.text || phrase);
  const r = await done;
  check('大腦回覆', r.ok && reply.length > 0, r.ok ? `第一個字 ${firstMs} ms，全部 ${Date.now() - t0} ms，回覆「${reply.trim().slice(0, 80)}」` : String(r.error));

  // 看螢幕：要真的呼叫到截圖工具，而且講得出畫面上的東西。
  let looked = false, seen = '';
  const t1 = Date.now();
  const done2 = new Promise((resolve) => {
    brain.removeAllListeners('text'); brain.removeAllListeners('done');
    brain.on('tool', (name) => { if (name === 'mcp__jarvis__look_at_screen') looked = true; });
    brain.on('text', (d) => { seen += d; });
    brain.on('done', resolve);
    setTimeout(() => resolve({ ok: false, error: '120 秒沒有回應' }), 120000);
  });
  brain.send('你看一下我的螢幕，用一句話告訴我現在畫面上開著什麼。');
  const r2 = await done2;
  brain.stop();
  check('看螢幕', r2.ok && looked && seen.length > 0, (looked ? '有截圖' : '沒有呼叫截圖工具') + '，' + (Date.now() - t1) + ' ms，回覆「' + seen.trim().slice(0, 100) + '」');

  // 定時觀察：真的截一張螢幕給小模型看，記一句話；再用幾筆觀察整理一次工作習慣。資料寫在暫存資料夾。
  {
    const { Observer } = await import('./observer.mjs');
    const { captureScreens } = await import('./screen.mjs');
    const { Memory } = await import('./memory.mjs');
    const fs = await import('node:fs'), os = await import('node:os'), path = await import('node:path');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-observe-'));
    const memory = new Memory(path.join(tmp, 'memory'));
    const ob = new Observer({ cfg, env: brain.env(), dir: path.join(tmp, 'obs'), memory, log: () => {},
      host: { capture: async () => (await captureScreens('cursor')).shots[0]?.jpeg, isFree: () => true, userActive: () => true, onSurprise: () => {} } });
    const t2 = Date.now();
    const o = await ob.observe().catch((e) => ({ error: e.message }));
    check('定時觀察：看螢幕記一句話', !!o?.activity, o?.activity ? `${Date.now() - t2} ms，「${o.activity}」${o.surprise ? '，驚喜點子「' + o.surprise + '」' : ''}` : String(o?.error || '沒有結果'));
    const f = path.join(tmp, 'obs', fs.readdirSync(path.join(tmp, 'obs')).find((x) => x.endsWith('.jsonl')) || 'none');
    const base = Date.now() - 3 * 3600000;
    const fake = ['在 VS Code 改 Jarvis 的語音程式', '在 Claude 桌面版跟 AI 討論插話功能', '在 GitHub 看 Jarvis 的 repo', '在 YouTube 看 AI 新聞', '在 VS Code 寫測試', '在 Chrome 查 Electron 文件'];
    fs.appendFileSync(f, fake.map((a, i) => JSON.stringify({ at: base + i * 1200000, activity: a })).join('\n') + '\n');
    const sum = await ob.maybeReflect(true).catch((e) => 'ERR ' + e.message);
    check('定時觀察：整理工作習慣存進記憶', !!sum && !/^ERR/.test(sum) && !!memory.get('工作習慣（觀察）'), String(sum).slice(0, 100));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  }

  if (reply) {
    const out = await tts.synth(reply);
    check('回覆轉語音', !!out, out ? `${out.length} bytes` : '沒有聲音');
  }
  const ok = results.length >= 7 && results.every(Boolean);
  log(ok ? '自我測試全部通過' : '自我測試有項目失敗');
  return ok;
}
