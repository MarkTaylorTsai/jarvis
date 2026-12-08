// 手機推播的共用小工具：沿用 apns.mjs 的 Apns（連線、JWT、正式／測試環境自動切換），這裡只負責組不同種類的推播。
//   alert         會跳通知（收件匣新的一件、晨間簡報、主機異常）
//   background    不跳通知，只叫醒 App 更新小工具的數字
//   liveactivity  更新鎖定畫面的即時動態（topic 是 <bundleId>.push-type.liveactivity）
// 每個函式回傳 { status, reason }；410 或 BadDeviceToken 表示權杖不能用了，呼叫的人要丟掉。

export function pushRaw(apns, deviceToken, { type = 'alert', topic, priority, payload, expiration, collapseId }) {
  const body = JSON.stringify(payload);
  const once = (env) => new Promise((resolve, reject) => {
    const h = {
      ':method': 'POST', ':path': '/3/device/' + deviceToken, authorization: 'bearer ' + apns.token(),
      'apns-topic': topic || apns.bundleId, 'apns-push-type': type,
      'apns-priority': String(priority ?? (type === 'background' ? 5 : 10)), 'content-type': 'application/json',
    };
    if (expiration != null) h['apns-expiration'] = String(expiration);
    if (collapseId) h['apns-collapse-id'] = String(collapseId).slice(0, 64);
    let req;
    try { req = apns.conn(env).request(h); } catch (e) { delete apns.sessions?.[env]; reject(e); return; }
    let status = 0, data = '';
    req.setTimeout(15000, () => { req.close(); reject(new Error('推播逾時')); });
    req.on('response', (x) => { status = x[':status']; });
    req.on('data', (d) => { data += d; });
    req.on('end', () => { let reason = ''; try { reason = JSON.parse(data).reason || ''; } catch {} resolve({ status, reason }); });
    req.on('error', reject);
    req.end(body);
  });
  // 權杖屬於另一個環境（Xcode 直接裝的是測試環境）就換邊試一次，跟 apns.mjs 一樣。
  return once(apns.env).then(async (r) => {
    if (r.status !== 400 || r.reason !== 'BadDeviceToken') return r;
    const other = apns.env === 'production' ? 'sandbox' : 'production';
    const r2 = await once(other).catch(() => r);
    if (r2.status === 200 && type !== 'liveactivity') apns.env = other;
    return r2.status === 200 ? r2 : r;
  });
}

const dead = (r) => r.status === 410 || (r.status === 400 && /BadDeviceToken|DeviceTokenNotForTopic/.test(r.reason || ''));

// 推一則會跳出來的通知給每支有開推播的手機。
// n：{ title, body, kind（inbox / briefing / hosts / test…，App 點開時看這個決定打開哪一頁）, id, sound }
export async function alertAll({ phone, apns, log = () => {} }, n) {
  const a = typeof apns === 'function' ? apns() : apns;
  if (!a) { log('手機推播：這台電腦沒有推播金鑰，略過「' + String(n.title).slice(0, 30) + '」'); return { sent: 0, why: '沒有推播金鑰' }; }
  let sent = 0;
  for (const d of phone.devices.values()) {
    if (!d.apnsToken) continue;
    try {
      const r = await pushRaw(a, d.apnsToken, {
        type: 'alert', priority: 10,
        payload: { aps: { alert: { title: n.title, body: String(n.body || '').slice(0, 240) }, sound: n.sound === false ? undefined : 'default', 'thread-id': n.kind || 'jarvis' },
          computerId: phone.id, kind: n.kind || '', id: n.id || '' },
      });
      if (r.status === 200) sent++;
      else if (dead(r)) { d.apnsToken = undefined; phone.saveDevices(); }
      else log(`手機推播失敗 ${r.status} ${r.reason || ''}`);
    } catch (e) { log('手機推播失敗：' + e.message); }
  }
  return { sent };
}

// 不跳通知，只把最新的摘要數字交給 App（App 收到後更新小工具）。Apple 會限制次數，呼叫的人要自己節流。
export async function backgroundAll({ phone, apns, log = () => {} }, data) {
  const a = typeof apns === 'function' ? apns() : apns;
  if (!a) return { sent: 0 };
  let sent = 0;
  for (const d of phone.devices.values()) {
    if (!d.apnsToken) continue;
    try {
      const r = await pushRaw(a, d.apnsToken, { type: 'background', priority: 5, payload: { aps: { 'content-available': 1 }, computerId: phone.id, kind: 'summary', summary: data } });
      if (r.status === 200) sent++;
      else if (dead(r)) { d.apnsToken = undefined; phone.saveDevices(); }
    } catch (e) { log('手機背景推播失敗：' + e.message); }
  }
  return { sent };
}

export { dead as deadToken };
