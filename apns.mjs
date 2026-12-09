// Apple 推播（APNs）：手機 App 關著時，Jarvis 回話了就推一則通知。
// 要用 Apple 開發者帳號建立的「APNs 金鑰」（.p8 檔，Certificates, Identifiers & Profiles → Keys），放在資料目錄、不在專案裡。
// 設定（config.json 的 phone.apns）：{ keyFile, keyId, teamId, bundleId, sandbox }。沒有設定就不推播，訊息照樣留在收件匣。
import http2 from 'node:http2';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 把 config 的 phone.apns 補齊：keyFile / keyId 沒寫就去資料目錄的 phone/ 找 AuthKey_<KEYID>.p8。
// 缺東西就回傳 null（不推播）。
export function resolveApnsConfig(c, dataDir) {
  if (!c) return null;
  let { keyFile, keyId } = c;
  if (!keyFile) {
    const dir = path.join(dataDir, 'phone');
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /^AuthKey_[A-Z0-9]+\.p8$/i.test(f)); } catch {}
    const pick = (keyId && files.find((f) => f.toUpperCase() === ('AUTHKEY_' + keyId + '.P8').toUpperCase())) || files.sort()[0];
    if (pick) keyFile = path.join(dir, pick);
  }
  if (keyFile && !keyId) keyId = /AuthKey_([A-Z0-9]+)\.p8$/i.exec(keyFile)?.[1];
  if (!keyFile || !keyId || !c.teamId || !c.bundleId) return null;
  return { ...c, keyFile, keyId };
}

// 用 .p8 私鑰簽一張 JWT（ES256），Apple 規定一小時內要換新的，這裡 50 分鐘換一次。
export function apnsJwt({ key, keyId, teamId }, now = Date.now()) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = enc({ alg: 'ES256', kid: keyId }) + '.' + enc({ iss: teamId, iat: Math.floor(now / 1000) });
  const sig = crypto.sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
  return data + '.' + sig.toString('base64url');
}

export class Apns {
  constructor({ keyFile, keyPem, keyId, teamId, bundleId, sandbox = false, log = () => {}, connect = http2.connect }) {
    this.key = crypto.createPrivateKey(keyPem || fs.readFileSync(keyFile, 'utf8'));
    Object.assign(this, { keyId, teamId, bundleId, log, connect });
    this.hosts = { prod: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };
    this.env = sandbox ? 'sandbox' : 'prod';
    this.host = this.hosts[this.env];
    this.tokenEnv = new Map();          // 權杖 → 試成功的環境（開發版 App 的權杖要走 sandbox）
    this.jwt = null;
    this.jwtAt = 0;
    this.sessions = {};
  }
  get session() { return this.sessions[this.env]; }
  set session(v) { this.sessions[this.env] = v; }
  token() {
    if (!this.jwt || Date.now() - this.jwtAt > 50 * 60000) { this.jwt = apnsJwt({ key: this.key, keyId: this.keyId, teamId: this.teamId }); this.jwtAt = Date.now(); }
    return this.jwt;
  }
  conn(env = this.env) {
    const cur = this.sessions[env];
    if (cur && !cur.closed && !cur.destroyed) return cur;
    const s = this.connect(this.hosts[env]);
    this.sessions[env] = s;
    const drop = () => { if (this.sessions[env] === s) this.sessions[env] = null; };
    s.on('error', (e) => { this.log('推播連線出錯：' + e.message); drop(); });
    s.on('goaway', drop);
    s.setTimeout?.(10 * 60000, () => { try { s.close(); } catch {} drop(); });
    return s;
  }
  // 回傳 { status, reason }。410 表示這個權杖不能用了（App 刪了），呼叫的人要把它丟掉。
  // BadDeviceToken 常常只是環境不對（開發版 App 拿到的是 sandbox 權杖），先改試另一個環境，兩邊都不行才回報。
  async send(deviceToken, n) {
    const first = this.tokenEnv.get(deviceToken) || this.env;
    const r = await this.sendTo(first, deviceToken, n);
    if (r.status === 400 && /BadDeviceToken/.test(r.reason || '')) {
      const other = first === 'prod' ? 'sandbox' : 'prod';
      const r2 = await this.sendTo(other, deviceToken, n).catch(() => r);
      if (r2.status === 200) { this.tokenEnv.set(deviceToken, other); this.log(`推播：這支手機的權杖要走 ${other} 環境`); }
      return r2.status === 200 ? r2 : r;
    }
    if (r.status === 200) this.tokenEnv.set(deviceToken, first);
    return r;
  }
  sendTo(env, deviceToken, { title, body, seq, computerId }) {
    const payload = JSON.stringify({ aps: { alert: { title, body }, sound: 'default', 'thread-id': computerId || 'jarvis' }, seq, computerId });
    return new Promise((resolve, reject) => {
      let req;
      try {
        req = this.conn(env).request({ ':method': 'POST', ':path': '/3/device/' + deviceToken, authorization: 'bearer ' + this.token(),
          'apns-topic': this.bundleId, 'apns-push-type': 'alert', 'apns-priority': '10', 'content-type': 'application/json' });
      } catch (e) { this.sessions[env] = null; reject(e); return; }
      let status = 0, data = '';
      req.setTimeout(15000, () => { req.close(); reject(new Error('推播逾時')); });
      req.on('response', (h) => { status = h[':status']; });
      req.on('data', (d) => { data += d; });
      req.on('end', () => { let reason = ''; try { reason = JSON.parse(data).reason || ''; } catch {} resolve({ status, reason }); });
      req.on('error', reject);
      req.end(payload);
    });
  }
}
