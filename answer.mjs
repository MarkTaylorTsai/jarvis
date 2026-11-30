// 判斷使用者對「可以嗎？」的口頭回答。
// 只有整句話就是明確的同意才算 yes；「好，等一下」「可以先等一下嗎」「是哪個檔案」都不算，
// 咳嗽或雜音常被辨識成的「嗯」也不算。
const YES = /^(好|好的|好啊|好喔|好吧|可以|可以的|可以啊|對|對的|是|是的|沒錯|確定|同意|行|沒問題|做吧|去做|執行|請執行|ok|okay|yes|sure|好可以|可以好|好的可以|對可以|好請執行|可以執行|確定執行)$/;
const NO = /^(不|別|否|取消|算了|停|先不|no)/;

// 回傳 'yes'、'no' 或 'unclear'。
export function readAnswer(text) {
  const t = String(text || '').replace(/[\s，。,.!！、~～「」"'?？]/g, '').toLowerCase();
  if (!t) return 'unclear';
  if (YES.test(t)) return 'yes';
  if (NO.test(t)) return 'no';
  return 'unclear';
}
