// 判斷使用者對「可以嗎？」的口頭回答。
// 只有整句話就是明確的同意才算 yes；「好，等一下」「可以先等一下嗎」「是哪個檔案」都不算，
// 咳嗽或雜音常被辨識成的「嗯」也不算。
const YES = /^(好|好的|好啊|好喔|好吧|可以|可以的|可以啊|對|對的|是|是的|沒錯|確定|同意|行|沒問題|做吧|去做|執行|請執行|ok|okay|yes|sure|好可以|可以好|好的可以|對可以|好請執行|可以執行|確定執行)$/;
const NO = /^(不|別|否|取消|算了|停|先不|no)/;

// 使用者叫 Jarvis 待機：整句話就是這個意思才算（「待機」「Jarvis 你先待機吧」「沒事了」「先這樣」），
// 這樣不用等大腦，馬上停。句子裡只是提到「待機」（「把電腦設成待機」）不算。
const STANDBY = /^(?:hey)?(?:jarvis|賈維斯)?(?:那|好|好了|好的|ok|okay)?(?:你|妳)?(?:就|先|可以)?(?:去|回去|進入|回到)?(?:待機|待命|休息|睡覺|退下|安靜|閉嘴|別聽了|不用聽了|不要聽了|停止聆聽)(?:模式)?(?:了|吧|啦|囉|喔|一下|就好)?(?:謝謝|謝啦)?$|^(?:好|好了|ok|okay)?(?:沒事了?|先這樣|就這樣|先這樣就好|不用了)(?:吧|啦|囉|喔)?(?:謝謝|謝啦)?$/;

export function isStandby(text) {
  const t = String(text || '').replace(/[\s，。,.!！、~～「」"'?？]/g, '').toLowerCase();
  return !!t && STANDBY.test(t);
}

// 句子裡有叫 Jarvis（含語音辨識常見的同音字）：一定是對他說的，不管聲紋怎麼說。
const NAMED = /jarvis|jervis|賈維斯|佳維斯|加維斯|嘉維斯|家維斯|甲維斯|查維斯|賈維|價維斯/i;
export function callsJarvis(text) {
  return NAMED.test(String(text || '').replace(/\s+/g, ''));
}

// 回傳 'yes'、'no' 或 'unclear'。
export function readAnswer(text) {
  const t = String(text || '').replace(/[\s，。,.!！、~～「」"'?？]/g, '').toLowerCase();
  if (!t) return 'unclear';
  if (YES.test(t)) return 'yes';
  if (NO.test(t)) return 'no';
  return 'unclear';
}
