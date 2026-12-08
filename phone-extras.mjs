// 手機 App 的加值功能，組在一起交給主程式：
//   A. 待你決定收件匣（phone-inbox.mjs）
// 主程式只要：startExtras(...) 建好，把 extras.routes 接到 Phone 的 routes，再在確認流程裡呼叫 extras.consent(...)。
// 這個檔不引用 Electron（截圖、滑鼠鍵盤、閒置時間由主程式用函式傳進來），單元測試可以直接跑。
import { Inbox, watchPatrol, textMeaning } from './phone-inbox.mjs';
import { alertAll } from './phone-push.mjs';

export { textMeaning };

export function startExtras(o) {
  const { phone, apns, dataDir, log = () => {}, now = Date.now } = o;
  const ctx = { phone, apns, log };
  const inbox = new Inbox({
    dir: dataDir, now, log,
    push: (x) => alertAll(ctx, { title: '待你決定：' + x.title.slice(0, 60), body: x.background || x.source || '', kind: 'inbox', id: x.id }),
  });
  const routeList = [inbox.routes()];
  const ex = {
    inbox,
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
    // 主程式啟動完、該接的都接好了之後呼叫：重開前留下、已經接不回去的確認標成失效。
    ready() { inbox.expireOrphans(); },
  };
  return ex;
}
