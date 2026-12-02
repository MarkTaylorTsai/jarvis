// 讓 Jarvis 看螢幕：截一張目前的畫面交給大腦。只在大腦要求時才截，不會自動一直截。
import { desktopCapturer, screen, systemPreferences } from 'electron';
import { NEED } from './mac.mjs';

const MAX_WIDTH = 1920;   // 縮到這個寬度以內，字還看得清楚，又不會太耗用量

// which：'cursor'（滑鼠所在的螢幕，預設）、'all'（每個螢幕各一張）、或螢幕編號 1、2…
export async function captureScreens(which = 'cursor') {
  const displays = screen.getAllDisplays();
  let wanted;
  if (which === 'all') wanted = displays;
  else if (/^\d+$/.test(String(which))) wanted = [displays[Number(which) - 1] || screen.getPrimaryDisplay()];
  else wanted = [screen.getDisplayNearestPoint(screen.getCursorScreenPoint())];

  // macOS：沒有螢幕錄製權限時，截到的只有桌布，看起來像成功其實什麼都沒有。先問清楚。
  if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    try { await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 16, height: 16 } }); } catch {}   // 讓系統跳出授權視窗、把他列進設定裡
    if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') throw new Error(NEED.screen);
  }

  const shots = [];
  for (const d of wanted) {
    const scale = Math.min(1, MAX_WIDTH / (d.size.width * d.scaleFactor));
    const size = { width: Math.round(d.size.width * d.scaleFactor * scale), height: Math.round(d.size.height * d.scaleFactor * scale) };
    const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: size });
    // 只有一個螢幕時不會認錯；多螢幕一定要對得上 display_id，對不上就失敗，不要拿別個螢幕的圖來點。
    const src = sources.find((s) => String(s.display_id) === String(d.id)) || (displays.length === 1 ? sources[0] : null);
    if (!src || src.thumbnail.isEmpty()) continue;
    shots.push({
      index: displays.indexOf(d) + 1,
      displayId: d.id,
      width: src.thumbnail.getSize().width,
      height: src.thumbnail.getSize().height,
      jpeg: src.thumbnail.toJPEG(80).toString('base64'),
    });
  }
  return { total: displays.length, shots };
}
