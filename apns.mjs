// Apple 推播（APNs）：手機 App 關著時，Jarvis 回話了就推一則通知。
// 要用 Apple 開發者帳號建立的「APNs 金鑰」（.p8 檔，Certificates, Identifiers & Profiles → Keys），放在資料目錄、不在專案裡。
// 設定（config.json 的 phone.apns）：{ keyFile, keyId, teamId, bundleId, sandbox }。沒有設定就不推播，訊息照樣留在收件匣。
import http2 from 'node:http2';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 用 .p8 私鑰簽一張 JWT（ES256），Apple 規定一小時內要換新的，這裡 50 分鐘換一次。
export function apnsJwt({ key, keyId, teamId }, now = Date.now()) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const data = enc({ alg: 'ES256', kid: keyId }) + '.' + enc({ iss: teamId, iat: Math.floor(now / 1000) });
  const sig = crypto.sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
  return data + '.' + sig.toString('base64url');
}

// 設定裡沒寫 keyFile / keyId 時，到資料夾找 Apple 下載下來的 AuthKey_<金鑰編號>.p8（檔名就帶著金鑰編號）。
// 回傳完整設定，或缺東西時回傳 { missing: '缺什麼' }。
export function resolveApnsConfig(c = {}, dirs = []) {
  let { keyFile, keyId } = c;
  if (!keyFile) {
    for (const d of dirs) {
      let names = [];
      try { names = fs.readdirSync(d); } catch { continue; }
      const f = names.find((n) => /^AuthKey_[A-Z0-9]{10}\.p8$/i.test(n));
      if (f) { keyFile = path.join(d, f); keyId = keyId || f.slice(8, 18).toUpperCase(); break; }
    }
  }
  if (!keyFile) return { missing: '推播金鑰 AuthKey_XXXXXXXXXX.p8' };
  if (!keyId) return { missing: 'keyId（金鑰編號）' };
  if (!c.teamId) return { missing: 'teamId（開發者團隊編號）' };
  if (!c.bundleId) return { missing: 'bundleId' };
  return { ...c, keyFile, keyId };
}

const HOSTS = { production: 'https://api.push.apple.com', sandbox: 'https://api.sandbox.push.apple.com' };

export class Apns {
  constructor({ keyFile, keyPem, keyId, teamId, bundleId, sandbox = false, log = () => {}, connect = http2.connect }) {
    this.key = crypto.createPrivateKey(keyPem || fs.readFileSync(keyFile, 'utf8'));
    Object.assign(this, { keyId, teamId, bundleId, log, connect });
    this.env = sandbox ? 'sandbox' : 'production';
    this.jwt = null;
    this.jwtAt = 0;
    this.sessions = {};
  }
  token() {
    if (!this.jwt || Date.now() - this.jwtAt > 50 * 60000) { this.jwt = apnsJwt({ key: this.key, keyId: this.keyId, teamId: this.teamId }); this.jwtAt = Date.now(); }
    return this.jwt;
  }
  get host() { return HOSTS[this.env]; }
  conn(env) {
    const old = this.sessions[env];
    if (old && !old.closed && !old.destroyed) return old;
    const s = this.sessions[env] = this.connect(HOSTS[env]);
    const drop = () => { if (this.sessions[env] === s) delete this.sessions[env]; };
    s.on('error', (e) => { this.log('推播連線出錯：' + e.message); drop(); });
    s.on('goaway', drop);
    s.setTimeout?.(10 * 60000, () => { try { s.close(); } catch {} drop(); });
    return s;
  }
  // 回傳 { status, reason }。410 表示這個權杖不能用了（App 刪了），呼叫的人要把它丟掉。
  // 權杖是測試版（Xcode 直接裝）還是正式版（ad hoc 安裝）要送到不同的 Apple 伺服器：
  // 一邊回 BadDeviceToken 就換另一邊試一次，成功了以後都用那一邊。
  async send(deviceToken, n) {
    const r = await this.sendTo(this.env, deviceToken, n);
    if (r.status !== 400 || r.reason !== 'BadDeviceToken') return r;
    const other = this.env === 'production' ? 'sandbox' : 'production';
    const r2 = await this.sendTo(other, deviceToken, n).catch(() => r);
    if (r2.status === 200) { this.log(`推播：這支手機的權杖屬於 ${other}，之後改送那邊`); this.env = other; }
    return r2.status === 200 ? r2 : r;
  }
  sendTo(env, deviceToken, { title, body, seq, computerId }) {
    const payload = JSON.stringify({ aps: { alert: { title, body }, sound: 'default', 'thread-id': computerId || 'jarvis' }, seq, computerId });
    return new Promise((resolve, reject) => {
      let req;
      try {
        req = this.conn(env).request({ ':method': 'POST', ':path': '/3/device/' + deviceToken, authorization: 'bearer ' + this.token(),
          'apns-topic': this.bundleId, 'apns-push-type': 'alert', 'apns-priority': '10', 'content-type': 'application/json' });
      } catch (e) { delete this.sessions[env]; reject(e); return; }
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
