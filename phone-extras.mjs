// 手機 App 的加值功能，組在一起交給主程式：
//   A. 待你決定收件匣（phone-inbox.mjs）
//   B. 晨間簡報卡（phone-briefing.mjs）
//   C. 主機狀態燈（phone-hosts.mjs）
//   D. 手機遠端看螢幕（phone-remote.mjs）
//   E. 鎖定畫面小工具的摘要、即時動態（phone-glance.mjs）
//   F. 一鍵語音捷徑「問 Jarvis」：POST /phone/ask 送出一句話，最多等一下下，把 Jarvis 的回答直接帶回去給 Siri 唸
// 主程式只要：startExtras(...) 建好，把 extras.routes 接到 Phone 的 routes，再在確認流程裡呼叫 extras.consent(...)。
// 這個檔不引用 Electron（截圖、滑鼠鍵盤、閒置時間由主程式用函式傳進來），單元測試可以直接跑。
import path from 'node:path';
import { Inbox, watchPatrol, textMeaning } from './phone-inbox.mjs';
import { Briefing } from './phone-briefing.mjs';
import { HostWatch } from './phone-hosts.mjs';
import { remoteControl } from './phone-remote.mjs';
import { glance } from './phone-glance.mjs';
import { alertAll } from './phone-push.mjs';

export { textMeaning };

// o：{ phone, apns（Apns 或回傳它的函式）, dataDir, name, log, now,
//      tasks, peer() , planner(), nightCfg() → { logDir }, briefing: { at, enabled }（預設值）,
//      hostsCfg() → 主機狀態的設定（覆蓋 HOST_DEFAULTS）, hostRun（測試用）,
//      screen: { look, click, type, keys, idle, busy, notify }（沒給就沒有遠端看螢幕） }
export function startExtras(o) {
  const { phone, apns, dataDir, log = () => {}, now = Date.now } = o;
  const ctx = { phone, apns, log };
  const inbox = new Inbox({
    dir: dataDir, now, log,
    push: (x) => alertAll(ctx, { title: '需要你決定：' + x.title.slice(0, 60), body: x.background || x.source || '', kind: 'inbox', id: x.id }),
  });
  const briefing = new Briefing({
    dir: dataDir, now, log, tasks: o.tasks, peer: o.peer || (() => null), planner: o.planner || (() => null), inbox,
    nightDir: () => o.nightCfg?.()?.logDir || path.join(dataDir, 'nightshift'),
    nightState: () => path.join(dataDir, 'nightshift-state.json'),
    defaults: o.briefing,
    push: (c) => alertAll(ctx, { title: c.title, body: c.summary, kind: 'briefing', id: c.id }),
  });
  const hosts = new HostWatch({
    dir: dataDir, now, log, cfg: o.hostsCfg, run: o.hostRun,
    push: (n) => alertAll(ctx, { title: n.title, body: n.body, kind: 'hosts', id: n.id }),
  });
  const remote = o.screen ? remoteControl({ ...o.screen, log, name: o.name || '', now }) : null;
  const routeList = [inbox.routes(), briefing.routes(), hosts.routes()];
  if (remote) routeList.push(remote.routes);
  routeList.push(askRoute({ phone, now }));
  const glanceOpts = o.glance || {};
  const look = glance({ phone, apns, tasks: o.tasks, inbox, hosts, log, now, name: o.name || '', ...glanceOpts });
  routeList.push(look.routes);
  const timers = [briefing, hosts];
  const ex = {
    inbox, briefing, hosts, remote, glance: look,
    // 交給 phone.mjs 的 routes：一個一個問，第一個認得這個路徑的回答。
    routes: async (method, p, query, dev, body) => {
      for (const r of routeList) { const out = await r(method, p, query, dev, body); if (out) return out; }
      return null;
    },
    addRoutes: (r) => routeList.push(r),

    // 一件要使用者同意的事開始等回答了：放進收件匣，回傳 done(why)（原本的流程自己結束時呼叫，從待決定移掉）。
    // onAnswer({ yes, text, action })：使用者從手機回覆時呼叫，要讓原本的流程拿到答案。
    consent({ question, detail = '', source = 'voice', what = '' }, onAnswer) {
      const bg = [what || '', detail ? '實際要做的是：' + detail : ''].filter(Boolean).join('。');
      const x = inbox.add({ kind: 'consent', title: question, detail, source, background: bg || 'Jarvis 要先問過你才能做這一步',
        onReply: async ({ action, text }) => {
          const yes = action === 'yes' || (action === 'text' && textMeaning(text) === 'yes');
          await onAnswer({ yes, text: action === 'text' ? text : '', action });
          return yes ? '好，會照做。' : action === 'text' ? '收到，這一步先不做，你的話已經轉過去了。' : '好，這一步不做。';
        } });
      return (why) => inbox.close(x.id, why || '已經在別的地方回答了');
    },
    attachPatrol(patrol) { if (patrol) watchPatrol({ inbox, patrol, log }); },
    // 主程式啟動完、該接的都接好了之後呼叫：重開前留下、已經接不回去的確認標成失效；開始排程。
    ready() { inbox.expireOrphans(); for (const x of timers) x.start?.(); },
    stop() { for (const x of timers) x.stop?.(); look.stop(); },
  };
  return ex;
}

// F. 「問 Jarvis」（Siri、捷徑、動作按鈕）：跟 App 裡打字送出一樣進收件匣、交給大腦，
// 再等最多 wait 秒（預設 20、最多 25：Siri 等不了太久），有回答就一起帶回去；來不及就說好了會推播。
// POST /phone/ask { text, cid, wait } → { seq, answered, reply }
export function askRoute({ phone, now = Date.now, poll = 300 }) {
  return async (method, p, query, dev, body) => {
    if (method !== 'POST' || p !== '/phone/ask') return null;
    let b;
    try { b = JSON.parse(Buffer.from(body || '').toString('utf8') || '{}'); } catch { return { code: 400, body: { error: '格式不對' } }; }
    const text = String(b.text || '').trim().slice(0, 4000);
    if (!text) return { code: 400, body: { error: '沒有內容' } };
    const cid = String(b.cid || '').slice(0, 80);
    let seq = cid && phone.cids.get(cid);
    if (!seq) {
      const msg = phone.post({ from: 'me', device: dev, cid: cid || undefined, text, via: 'shortcut' });
      seq = msg.seq;
      if (cid) phone.cids.set(cid, seq);
      phone.enqueue(() => phone.prepare(dev, text, [], msg));
    }
    const wait = Math.min(25, Math.max(0, Number(b.wait ?? 20))) * 1000;
    const until = now() + wait;
    for (;;) {
      const reply = phone.messages.filter((m) => m.seq > seq && m.from === 'jarvis' && m.text);
      if (reply.length) return { code: 200, body: { seq, answered: true, reply: reply.map((m) => m.text).join('\n\n').slice(0, 4000) } };
      if (now() >= until) return { code: 200, body: { seq, answered: false, reply: '' } };
      await new Promise((r) => setTimeout(r, poll));
    }
  };
}
