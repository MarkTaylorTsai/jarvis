// 文字訊息自動分段測試（npm run textfmttest）：textfmt.mjs 的 paragraphize，以及 LINE、手機 App、提示詞有沒有接上。
// 不需要 Electron、麥克風或網路。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { paragraphize, sentences, LONG } from '../textfmt.mjs';
import { Line } from '../line.mjs';
import { Phone } from '../phone.mjs';
import { persona, workerPersona, turnStamp, TEXT_FORMAT_RULE, TEXT_FORMAT_BRIEF, RELAY_RULE } from '../brain.mjs';
import { SentenceSplitter } from '../tts.mjs';

let passed = 0;
const t = async (name, fn) => { await fn(); passed++; console.log('通過  ' + name); };
const paras = (s) => s.split(/\n\s*\n/);
const same = (a, b) => assert.equal(a.replace(/\s+/g, ''), b.replace(/\s+/g, ''), '只能加換行，不能改字');

await t('一大段沒換行的中文：每兩到三句空一行，「另外」「還有」另起一段，字一個都沒少', () => {
  const src = '我已經把報告整理好了，放在桌面的報告資料夾裡。這次一共比較了三家廠商的報價，最便宜的是甲公司。不過甲公司的保固只有一年，乙公司有三年。另外，丙公司今天沒有回覆，我明天早上會再追一次。還有一件事，合約草稿裡的付款條件寫錯了，我已經標出來了。整體來說我建議選乙公司，雖然貴一點但比較安心！你覺得呢？';
  assert.ok(src.length > LONG);
  const out = paragraphize(src);
  same(out, src);
  const ps = paras(out);
  assert.ok(ps.length >= 3, out);
  for (const p of ps) assert.ok(sentences(p).length <= 3, '一段最多三句：' + p);
  assert.ok(ps.some((p) => p.startsWith('另外')), out);
  assert.ok(ps.some((p) => p.startsWith('還有')), out);
  assert.equal(paragraphize(out), out, '再跑一次不會變');
});

await t('本來就分好段、或不長的文字：一個字都不動', () => {
  for (const s of [
    '第一段已經分好了。\n\n第二段也是，這樣就好。',
    '報告寫好了。\n放在桌面的報告資料夾。\n明天再補圖表。',
    '好，五分鐘後提醒你。',
    '結果：\n1. 登入修好了\n2. 測試全部通過\n\n明天再處理推播。',
    '這一行有程式碼：\n    const a = 1。b = 2。c = 3。d = 4。e = 5。f = 6。g = 7。h = 8。i = 9。j = 10。k = 11。l = 12。m = 13。n = 14。o = 15。p = 16。q = 17。',
  ]) assert.equal(paragraphize(s), s.trim(), s);
  assert.equal(paragraphize(''), '');
  assert.equal(paragraphize(null), '');
  assert.equal(paragraphize('a\r\nb'), 'a\nb');
});

await t('含網址、小數點、版本號、縮寫、檔名、路徑、程式碼：不會被切斷', () => {
  const url = 'https://example.com/a/b?x=1&y=2.5!#top';
  const src = `詳細內容請看 ${url} 這個網址。版本是 v1.2.3，檔案是 report.v2.final.pdf，放在 /Users/apple/Desktop/報告/a.txt。Node 要 18.17 以上，價格是 NT$1,234.56 元，比上個月便宜 12.5%。我測過 e.g. Mr. Smith 的範例也沒問題。執行 \`npm test -- --grep "a. b。c"\` 就好。信寄到 someone@example.com.tw 也可以。Windows 那台的路徑是 C:\\Users\\me\\a.b.txt。最後提醒一下，這樣應該就可以了。`;
  const out = paragraphize(src);
  same(out, src);
  assert.ok(out.includes('\n\n'), '還是有分段');
  for (const keep of [url, 'v1.2.3', 'report.v2.final.pdf', '/Users/apple/Desktop/報告/a.txt', '18.17', 'NT$1,234.56', '12.5%', 'e.g. Mr. Smith', '`npm test -- --grep "a. b。c"`', 'someone@example.com.tw', 'C:\\Users\\me\\a.b.txt']) {
    assert.ok(out.split('\n').some((l) => l.includes(keep)), '被切斷了：' + keep + '\n' + out);
  }
  assert.equal(paragraphize(out), out);
  // 網址後面直接接句號：句號不算網址的一部分，網址也不會被切
  const o2 = paragraphize('請打開 https://example.com/x.html. 然後登入。'.repeat(1));
  assert.ok(o2.includes('https://example.com/x.html'), o2);
  // ``` 程式碼區塊 ``` 整塊不動
  const code = '```\n' + 'x = 1。'.repeat(40) + '\n```';
  assert.equal(paragraphize(code), code);
});

await t('列舉：「1. 2. 3.」一點一行；「第一」「另外」另起一段；1.5、3、4 個這類數字不算列舉', () => {
  assert.equal(paragraphize('要注意三件事：1. 先備份資料庫 2. 跑完全部測試 3. 再推到 main。'),
    '要注意三件事：\n1. 先備份資料庫\n2. 跑完全部測試\n3. 再推到 main。');
  assert.equal(paragraphize('今天做了：1、修好登入；2、加上分段；3、推上 GitHub。明天要處理手機推播。'),
    '今天做了：\n1、修好登入；\n2、加上分段；\n3、推上 GitHub。\n\n明天要處理手機推播。');
  const ord = '這次的問題有幾個方面需要說明一下，我整理如下，請你有空的時候看一下就好。第一，登入的 token 過期了，所以手機收不到訊息。第二，LINE 的回覆權杖逾時，所以改用推播。第三，通知的文字太長，被系統截掉了。';
  const o = paragraphize(ord);
  same(o, ord);
  for (const w of ['第一', '第二', '第三']) assert.ok(paras(o).some((p) => p.startsWith(w)), w + '\n' + o);
  for (const s of ['版本 1.5 和 2.0 都可以用。', '大概要 3、4 個小時。', '第一次用的話要先登入。', '共有 2. 那就這樣。']) assert.equal(paragraphize(s), s, s);
  const o3 = paragraphize('結果：1. 好 2. 好');
  assert.equal(paragraphize(o3), o3, '再跑一次不會變');
});

await t('接上了：LINE 送出前自動分段；手機 App 文字訊息分段，通話中要唸的不動', async () => {
  const long = '報告寫好了，放在桌面的報告資料夾裡，總共十二頁。這次比較了三家廠商，最便宜的是甲公司，每台三萬五千元。乙公司的保固比較長，有三年。另外丙公司還沒回覆，我明天早上會再追一次，有消息再跟你說。合約草稿的付款條件也有寫錯的地方，我已經用紅字標出來了，你有空的時候再看一下就好。';
  assert.ok(long.length > LONG);
  const line = new Line({ channelSecret: 's', channelAccessToken: 'tok', port: 0, fetch: async () => ({ ok: true }) });
  const msgs = line.build(long);
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].text, paragraphize(long));
  assert.ok(msgs[0].text.includes('\n\n'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-fmt-'));
  try {
    const phone = new Phone({ dir, name: 'Mac', port: 0 });
    await phone.answer({ userId: 'phone:*' }, long);
    assert.equal(phone.messages.at(-1).text, paragraphize(long));
    await phone.answer({ userId: 'phone:*', call: true }, long);
    assert.equal(phone.messages.at(-1).text, long, '通話中的回答是要唸的，不加換行');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

await t('提示詞：Jarvis、背景工作者、LINE／App 那一輪都寫了分段規則；傳話規則還在', () => {
  for (const r of ['不同主題之間空一行', '「1. 」「2. 」「3. 」', '一段不要超過三、四句', '不要用星號、井號、表格']) assert.ok(TEXT_FORMAT_RULE.includes(r), r);
  for (const p of [persona({}, null, {}, null), persona({ dispatch: false }, null, {}, null), persona({ dispatch: false }, null, null, null, 'basic'), workerPersona(null), workerPersona(null, 'basic')]) {
    assert.ok(p.includes(TEXT_FORMAT_RULE));
    assert.ok(p.includes(RELAY_RULE), '傳話規則不能不見');
  }
  assert.ok(!/不要 markdown、條列/.test(workerPersona(null)), '背景工作者不能再被叫說不要條列');
  for (const via of ['line', 'phone']) {
    const s = turnStamp({ line: { via } });
    assert.ok(s.includes(TEXT_FORMAT_BRIEF), via);
    assert.ok(!s.includes('需要時可以分行條列'), via);
  }
  assert.ok(!turnStamp({ line: { via: 'phone', call: true } }).includes(TEXT_FORMAT_BRIEF), '通話是唸的，不用分段規則');
});

await t('語音：列舉記號「1. 」跟那一點一起唸，不會單獨唸出「1.」', () => {
  const out = [];
  const sp = new SentenceSplitter((s) => out.push(s));
  sp.push('今天做了幾件事：\n1. 修好登入\n2. 加上分段\n\n明天再處理推播。Done. OK');
  sp.flush();
  assert.deepEqual(out, ['今天做了幾件事：', '1. 修好登入', '2. 加上分段', '明天再處理推播。', 'Done.', 'OK']);
});

console.log(`\n文字訊息分段測試 ${passed} 項全部通過`);
process.exit(0);
