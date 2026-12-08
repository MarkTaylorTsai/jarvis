# 手機 App 加值功能：同步到 Mac 的 Jarvis

Windows 這台在 2026-12-09 加了六個功能（待你決定、晨間簡報、主機狀態、遠端看螢幕、小工具與即時動態、問 Jarvis）。
iPhone 一支手機可以配對兩台電腦，Mac 那台也要有同樣的 API，手機上才看得到 Mac 的待決定事項、Mac 的螢幕，也才能用 Siri 問 Mac。

Mac 的 `main.mjs`、`phone.mjs` 跟 Windows 不完全一樣，**這兩個檔不要整份覆蓋**，照下面手動加。
Windows 這兩個檔加了哪些行，完整的差異在 `docs/phone-extras-integration.diff`（可以對照）。

## 1. 整份複製的新檔

`phone-extras.mjs`、`phone-inbox.mjs`、`phone-briefing.mjs`、`phone-hosts.mjs`、`phone-remote.mjs`、`phone-glance.mjs`、`phone-push.mjs`、
`test/phoneextrastest.mjs`、`scripts/extras-live-check.mjs`、`scripts/extras-screen-check.mjs`

先決條件：Mac 已經有 `phone-tasks.mjs`（見 `docs/phone-tasks-mac.md`），`tasks.mjs` 有 `step` 事件。

## 2. phone.mjs：routes 多傳 body

`handle()` 裡加掛路徑那一行，最後多一個 `body`：

```js
const extra = await this.o.routes?.(req.method, p, query, dev, body);
```

## 3. main.mjs

1. import 區加：`import { startExtras } from './phone-extras.mjs';`
2. `let phone = null;` 下一行加：`let extras = null;`
3. `startPhone()` 裡把 `routes: board.routes` 改成下面這樣，並在 `phone = new Phone(...)` 後面建 extras：

```js
    routes: async (...a) => board.routes(...a) || (extras ? await extras.routes(...a) : null) });
  extras = startExtras({ phone, apns: getApns, dataDir, name, log, tasks, peer: () => peer, planner: () => assist?.planner,
    nightCfg: () => ({}),                       // Mac 沒有夜班
    briefing: { enabled: false },               // 晨間簡報由 Windows 那台送（夜班紀錄在 Windows）
    hostsCfg: () => ({ enabled: false }),       // 主機狀態由 Windows 那台檢查，Mac 不重複推播
    screen: {
      look: (w) => control.look(w), click: (x, y, b, n) => control.click(x, y, b, n), type: (t) => control.type(t), keys: (k) => control.keys(k),
      idle: () => ({ seconds: powerMonitor.getSystemIdleTime(), locked: powerMonitor.getSystemIdleState(60) === 'locked', own: !!control && (control.inflight > 0 || Date.now() - (control.ownAt || 0) < 3000) }),
      busy: () => (!control ? '這台電腦沒有滑鼠鍵盤控制' : control.hold ? '現在先別動手（' + control.hold + '）' : ''),
      notify: (t, b) => notify(t, b),
    } });
```

   Mac 的 `control.mjs` 沒有 `inflight`、`ownAt`、`hold` 的話，上面的寫法會當成沒有，不會出錯。
4. 啟動流程裡 `startPatrol()`（Mac 沒有巡檢就略過這行）和其他 start 之後加：

```js
  extras?.attachPatrol(patrol);
  extras?.ready();
```

5. 三個確認流程（`askConsent`、`backgroundConsent`、`lineConsent`）各加幾行，讓確認也進「待你決定」。
   照 `docs/phone-extras-integration.diff` 裡那三段改；Mac 版的這三個函式如果跟 Windows 不一樣，至少做 `askConsent` 和 `lineConsent`。
   重點：等回答開始時呼叫 `extras?.consent({ question, detail, source }, onAnswer)`，拿到的 `done` 在原本流程結束時呼叫一次。

## 4. 檢查與重開

```sh
cd ~/Source/Repo/jarvis
node test/phoneextrastest.mjs        # 21 項通過
node test/phonetest.mjs              # 原本的手機測試照樣通過
node scripts/check-syntax.mjs
```

等沒有背景工作在跑再重開：`launchctl kickstart -k gui/$(id -u)/com.jarvis.assistant`

驗證：`curl -s https://jarvis-mac-line.belult.app/phone/inbox` 要回 401「沒有簽章」。
macOS 第一次被手機要截圖時，可能要在「系統設定 → 隱私權與安全性 → 螢幕錄製」允許 Jarvis（Electron）。

## API 一覽（都要手機簽章）

| 路徑 | 用途 |
|---|---|
| `GET /phone/inbox`、`POST /phone/inbox/<id>/reply {action: yes/no/text, text}` | 待你決定 |
| `GET /phone/briefing`、`/phone/briefing/list`、`/phone/briefing/<日期>`；`POST /phone/briefing/now {push}`、`/phone/briefing/settings {at, enabled}` | 晨間簡報 |
| `GET /phone/hosts`、`POST /phone/hosts/check` | 主機狀態 |
| `GET /phone/screen?display=1`；`POST /phone/screen/click`、`/type`、`/key` | 遠端看螢幕 |
| `GET /phone/summary`、`POST /phone/activity {kind: start-token/update-token/ended, token, task}` | 小工具、即時動態 |
| `POST /phone/ask {text, cid, wait}` | Siri「問 Jarvis」 |
