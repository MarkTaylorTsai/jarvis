// 通道卡住檢查（node test/tunnelwatchtest.mjs）：從設定檔找公開網址、連續兩次 530 才重開通道、
// 其他狀態碼或本機斷網不算、剛接上的 90 秒內不檢查、停止後不再檢查。不開 cloudflared、不連網路。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Line, probeUrl } from '../line.mjs';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('通過  ' + name); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-tunnelwatch-'));
const yml = path.join(dir, 'tunnel.yml');
fs.writeFileSync(yml, [
  'protocol: http2', 'tunnel: x', 'credentials-file: C:\\x.json', '', 'ingress:',
  '  - hostname: jarvis.example.test', '    path: ^/line/webhook$', '    service: http://127.0.0.1:28790',
  '  - service: http_status:404', ''].join('\n'));

// 假的 Line：不開伺服器、不跑 cloudflared；fetch 依序回傳給定的狀態碼（'down' = 本機網路不通）。
function rig(statuses, { started = 0, nowAt = 200000 } = {}) {
  const logs = [], urls = [];
  let killed = 0, i = 0;
  const line = new Line({
    channelSecret: 's', channelAccessToken: 't', cloudflaredConfig: yml,
    log: (m) => logs.push(m), now: () => nowAt,
    fetch: async (u) => { urls.push(u); const s = statuses[i++]; if (s === 'down') throw new Error('offline'); return { status: s }; },
  });
  line.tunnel = { kill: () => { killed++; } };
  line.tunnelStarted = started;
  line.probeUrl = probeUrl(yml);
  line.probeBad = 0;
  return { line, logs, urls, killed: () => killed };
}

await t('從 cloudflared 設定檔找出公開網址', () => {
  assert.equal(probeUrl(yml), 'https://jarvis.example.test/line/webhook');
  assert.equal(probeUrl(path.join(dir, 'missing.yml')), '');
});

await t('連續兩次 530 才重開通道，並寫一行紀錄', async () => {
  const r = rig([530, 530]);
  assert.equal(await r.line.checkTunnel(), 'bad');
  assert.equal(r.killed(), 0);
  assert.equal(await r.line.checkTunnel(), 'restart');
  assert.equal(r.killed(), 1);
  assert.match(r.logs.join('\n'), /530.*重開通道/);
  assert.match(r.urls[0], /^https:\/\/jarvis\.example\.test\/line\/webhook\?probe=\d+$/);
});

await t('中間有一次正常就重新算', async () => {
  const r = rig([530, 404, 530]);
  assert.equal(await r.line.checkTunnel(), 'bad');
  assert.equal(await r.line.checkTunnel(), 'ok');
  assert.equal(await r.line.checkTunnel(), 'bad');
  assert.equal(r.killed(), 0);
});

await t('本機斷網或其他錯誤（502）不重開', async () => {
  const r = rig(['down', 'down', 502, 502]);
  for (let k = 0; k < 4; k++) await r.line.checkTunnel();
  assert.equal(r.killed(), 0);
});

await t('通道剛接上的 90 秒內不檢查', async () => {
  const r = rig([530, 530], { started: 150000, nowAt: 200000 });
  assert.equal(await r.line.checkTunnel(), 'skip');
  assert.equal(await r.line.checkTunnel(), 'skip');
  assert.equal(r.urls.length, 0);
  assert.equal(r.killed(), 0);
});

await t('停止之後不再檢查，計時器也清掉', async () => {
  const r = rig([530, 530]);
  r.line.watchTunnel();
  assert.ok(r.line.tunnelTimer);
  r.line.stop();
  assert.equal(await r.line.checkTunnel(), 'skip');
  assert.equal(r.urls.length, 0);
});

fs.rmSync(dir, { recursive: true, force: true });
console.log(`\n全部 ${passed} 項通過`);
