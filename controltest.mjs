// 操作測試（npm run controltest）：開一個自己的測試視窗，真的移動滑鼠去點、打字、捲動，再檢查頁面有沒有收到。
// 第二段叫大腦自己看螢幕完成同樣的任務。測試期間請不要動滑鼠。
import { BrowserWindow, screen } from 'electron';
import path from 'node:path';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

export async function controlTest({ cfg, control, Brain, log, here, withBrain }) {
  const results = [];
  const check = (name, ok, detail) => { results.push(ok); log(`${ok ? '通過' : '失敗'}  ${name}  ${detail || ''}`); };
  const area = screen.getPrimaryDisplay().workArea;
  const tw = new BrowserWindow({ width: 560, height: 460, x: area.x + 120, y: area.y + 100, title: 'Jarvis 控制測試', alwaysOnTop: true });
  await tw.loadFile(path.join(here, 'test', 'control-page.html'));
  tw.focus();
  await wait(1200);
  const page = (code) => tw.webContents.executeJavaScript(code);

  // 頁面上某個元素的中心 → 截圖上的像素
  const shot = (await control.look('1')).shots[0];
  const d = screen.getPrimaryDisplay();
  const onShot = async (id) => {
    const r = await page(`rectOf('${id}')`);
    const c = tw.getContentBounds();
    return { x: ((c.x + r.x - d.bounds.x) / d.bounds.width) * shot.width, y: ((c.y + r.y - d.bounds.y) / d.bounds.height) * shot.height };
  };
  check('截圖', !!shot, shot ? `${shot.width}×${shot.height}` : '');

  let p = await onShot('btn');
  await control.click(p.x, p.y);
  await wait(300);
  check('點擊', (await page('readState()')).count === 1, `按鈕被按了 ${(await page('readState()')).count} 次`);

  await control.click(p.x, p.y, 'left', 2);
  await wait(300);
  check('連點兩下', (await page('readState()')).count === 3, `累計 ${(await page('readState()')).count} 次`);

  p = await onShot('box');
  await control.click(p.x, p.y);
  await control.type('哈囉 Jarvis 123');
  await wait(300);
  check('打字', (await page('readState()')).text === '哈囉 Jarvis 123', `輸入框內容「${(await page('readState()')).text}」`);

  await control.keys('ctrl+a');
  await control.keys('backspace');
  await wait(300);
  check('組合鍵', (await page('readState()')).text === '', `全選後刪除，剩「${(await page('readState()')).text}」`);

  p = await onShot('scroller');
  await control.scroll(p.x, p.y, 'down', 3);
  await wait(500);
  check('捲動', (await page('readState()')).scroll > 0, `捲了 ${(await page('readState()')).scroll} 像素`);

  if (withBrain) {
    await page('resetState()');
    control.placed = null;
    const brain = new Brain(cfg);
    brain.control = control;
    const used = [];
    let reply = '';
    const t0 = Date.now();
    const done = new Promise((resolve) => {
      brain.on('tool', (name) => used.push(name.replace('mcp__jarvis__', '')));
      brain.on('text', (t) => { reply += t; });
      brain.on('done', resolve);
      brain.on('error', (e) => resolve({ ok: false, error: e.message }));
      setTimeout(() => resolve({ ok: false, error: '240 秒沒有完成' }), 240000);
    });
    brain.start();
    brain.send('螢幕上有一個標題是「Jarvis 控制測試」的視窗。請用滑鼠按一下裡面的「測試按鈕」，然後點一下輸入框，打上「任務完成」這四個字。');
    const r = await done;
    brain.stop();
    const s = await page('readState()');
    check('大腦自己操作', r.ok && s.count === 1 && s.text === '任務完成',
      `${Math.round((Date.now() - t0) / 1000)} 秒，用了 ${used.join('、')}；按鈕 ${s.count} 次，輸入框「${s.text}」；回覆「${reply.trim().slice(-60)}」`);
  }
  tw.destroy();
  const ok = results.every(Boolean);
  log(ok ? '操作測試全部通過' : '操作測試有項目失敗');
  return ok;
}
