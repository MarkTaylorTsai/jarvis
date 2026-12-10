// 手機遠端看螢幕：手機 App 看這台電腦目前的螢幕截圖，可以在圖上點一下、打字、按幾個常用鍵。
// 沿用 Jarvis 自己的截圖（screen.mjs）和滑鼠鍵盤小幫手（control.mjs），由主程式用函式傳進來。
//   - 電腦前有人在用（最近 60 秒動過滑鼠鍵盤，而且不是 Jarvis 自己動的）：先擋下來，手機要再按一次「還是要送」才做；
//     夜班正在操作畫面、電腦鎖定時一律擋。
//   - 每次遠端動作都在電腦上跳通知，坐在電腦前的人看得到。
//   - 打的字只拿來送出去，不寫進任何紀錄（log 只記「打了字」）。
//
// API：GET  /phone/screen?display=1                         → { total, display, width, height, jpeg(base64), user }
//      POST /phone/screen/click { display, x, y, shotWidth, shotHeight, button, double, force } → 點完的新截圖
//      POST /phone/screen/type  { display, text, enter, force }                             → 打完的新截圖
//      POST /phone/screen/key   { display, keys, force }                                    → 按完的新截圖
const ACTIVE_SECONDS = 60;
const MIN_GAP = 400;                 // 兩個動作之間至少隔多久（毫秒）
const KEYS_OK = /^(enter|esc|tab|backspace|delete|space|up|down|left|right|home|end|pageup|pagedown|f5|ctrl\+[a-z0-9]|ctrl\+shift\+[a-z0-9]|alt\+tab|alt\+f4|win|cmd\+[a-z0-9])$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function remoteControl({ look, click, type, keys, idle, busy = () => '', notify = () => {}, log = () => {}, name = '', now = Date.now, settle = 700 }) {
  let lastAct = 0, lastViewNote = 0, chain = Promise.resolve();

  const who = () => {
    let s = {};
    try { s = idle() || {}; } catch {}
    const sec = Number.isFinite(s.seconds) ? Math.round(s.seconds) : null;
    const active = !s.own && sec != null && sec < ACTIVE_SECONDS && !s.locked;
    return { active, idleSeconds: sec, locked: !!s.locked,
      text: s.locked ? '電腦鎖定中' : active ? `電腦前有人在用（${sec} 秒前動過滑鼠鍵盤）` : sec == null ? '不知道有沒有人在用' : `電腦前沒人在用（閒置 ${sec >= 120 ? Math.round(sec / 60) + ' 分鐘' : sec + ' 秒'}）` };
  };

  const shot = async (display) => {
    const r = await look(String(display));
    const s = r.shots?.[0];
    if (!s) throw Object.assign(new Error('截不到這個螢幕（可能拔掉了，或電腦鎖定中）'), { code: 503 });
    return { computer: name, total: r.total, display: s.index || Number(display), width: s.width, height: s.height, jpeg: s.jpeg, at: now(), user: who() };
  };

  // 能不能動手：回傳 null 可以；不然回傳 { code, body }。
  const gate = (force) => {
    const b = busy();
    if (b) return { code: 409, body: { error: b + '，先不動手。', blocked: true } };
    const u = who();
    if (u.locked) return { code: 409, body: { error: '電腦鎖定中，沒辦法操作。', blocked: true, user: u } };
    if (u.active && !force) return { code: 409, body: { error: u.text + '，先不送。確定要送的話按「還是要送」。', userActive: true, user: u } };
    const t = now();
    if (t - lastAct < MIN_GAP) return { code: 429, body: { error: '太快了，等一下再按。' } };
    lastAct = t;
    return null;
  };

  const parse = (body) => { try { return JSON.parse(Buffer.from(body || '').toString('utf8') || '{}'); } catch { return null; } };
  const display = (v) => (/^\d{1,2}$/.test(String(v ?? '1')) ? String(v ?? '1') : '1');

  // 一次只做一個遠端動作（截圖、點、打字照順序）。
  const serial = (fn) => { const job = chain.then(fn, fn); chain = job.catch(() => {}); return job; };

  const act = async (b, what, fn) => {
    const g = gate(!!b.force);
    if (g) return g;
    const d = display(b.display);
    try {
      await fn(d);
    } catch (e) {
      const moved = /自己動了滑鼠|先別動手|UserMoved/.test(e.message + e.constructor?.name);
      return { code: moved ? 409 : 500, body: { error: moved ? '電腦前有人動了滑鼠，這一步沒有做。' : what + '失敗：' + e.message } };
    }
    try { notify('Jarvis：手機遠端操作', `${what}（螢幕 ${d}）`); } catch {}
    await sleep(settle);
    try { return { code: 200, body: { ok: true, done: what, ...(await shot(d)) } }; }
    catch { return { code: 200, body: { ok: true, done: what } }; }
  };

  const routes = (method, p, query, dev, body) => {
    if (!p.startsWith('/phone/screen')) return null;
    return serial(async () => {
      if (method === 'GET' && p === '/phone/screen') {
        try {
          const s = await shot(display(query.get('display')));
          if (now() - lastViewNote > 5 * 60000) { lastViewNote = now(); try { notify('Jarvis：手機在看螢幕', '手機 App 正在看這台電腦的畫面'); } catch {} }
          return { code: 200, body: s };
        } catch (e) { return { code: e.code || 500, body: { error: e.message } }; }
      }
      if (method !== 'POST') return null;
      const b = parse(body);
      if (!b) return { code: 400, body: { error: '格式不對' } };
      if (p === '/phone/screen/click') {
        const x = Number(b.x), y = Number(b.y), sw = Number(b.shotWidth), sh = Number(b.shotHeight);
        if (![x, y, sw, sh].every(Number.isFinite) || sw <= 0 || sh <= 0 || x < 0 || y < 0 || x > sw || y > sh) return { code: 400, body: { error: '點的位置不對' } };
        const button = ['left', 'right'].includes(b.button) ? b.button : 'left';
        return act(b, `點了一下${button === 'right' ? '（右鍵）' : b.double ? '（連點兩下）' : ''}`, async (d) => {
          // 先重新截一次（換算座標用最新的那張），再把手機圖上的位置換算過去。
          const now2 = await shot(d);
          await click(Math.round((x / sw) * now2.width), Math.round((y / sh) * now2.height), button, b.double ? 2 : 1);
          log(`手機遠端：點擊螢幕 ${d}`);
        });
      }
      if (p === '/phone/screen/type') {
        const text = String(b.text ?? '');
        if (!text && !b.enter) return { code: 400, body: { error: '沒有要打的字' } };
        if (text.length > 2000) return { code: 400, body: { error: '一次最多 2000 個字' } };
        return act(b, '打了字' + (b.enter ? '並按 Enter' : ''), async () => {
          if (text) await type(text);
          if (b.enter) await keys('enter');
          log('手機遠端：打字' + (b.enter ? '並按 Enter' : ''));       // 內容不記
        });
      }
      if (p === '/phone/screen/key') {
        const k = String(b.keys || '').trim().toLowerCase();
        if (!KEYS_OK.test(k)) return { code: 400, body: { error: '這個按鍵不能從手機送' } };
        return act(b, '按了 ' + k, async () => { await keys(k); log('手機遠端：按鍵 ' + k); });
      }
      return null;
    });
  };
  return { routes, who };
}
