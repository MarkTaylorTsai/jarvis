# 夜班的畫面記錄與還原（nightshift.mjs 用）。
#   save <檔案>：記下現在最前面的視窗、還有哪些 Chrome 視窗是本來就開著的。
#   close <檔案>：收工。跟 restore 一樣只縮到最小、不關（YouTube 可能還在上傳，關掉會中斷）；工作者自己會關掉用完的分頁。
#   restore <檔案>：夜班自己開的 Chrome 視窗縮到最小（不關，裡面的東西都還在），把原本最前面的視窗拉回來。
param([string]$Mode = 'save', [string]$File = '')
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class NightWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  public static List<long> Chrome() {
    var list = new List<long>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(256); GetClassName(h, sb, 256);
      if (sb.ToString() != "Chrome_WidgetWin_1") return true;
      uint pid; GetWindowThreadProcessId(h, out pid);
      try { var p = System.Diagnostics.Process.GetProcessById((int)pid); if (p.ProcessName.ToLower() == "chrome") list.Add(h.ToInt64()); } catch {}
      return true;
    }, IntPtr.Zero);
    return list;
  }
  public static void Front(IntPtr h) {
    if (!IsWindow(h)) return;
    if (IsIconic(h)) ShowWindowAsync(h, 9);
    uint pid; uint fgThread = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    uint me = GetCurrentThreadId();
    AttachThreadInput(me, fgThread, true);
    BringWindowToTop(h); SetForegroundWindow(h);
    AttachThreadInput(me, fgThread, false);
  }
}
'@
if ($Mode -eq 'save') {
  $o = @{ fg = [NightWin]::GetForegroundWindow().ToInt64(); chrome = @([NightWin]::Chrome()); at = (Get-Date).ToString('s') }
  $o | ConvertTo-Json -Compress | Out-File -Encoding utf8 $File
  "saved fg=$($o.fg) chrome=$($o.chrome.Count)"
  exit 0
}
if ($Mode -eq 'restore' -or $Mode -eq 'close') {
  if (-not (Test-Path $File)) { 'no saved state'; exit 0 }
  $o = Get-Content $File -Raw -Encoding utf8 | ConvertFrom-Json
  $before = @($o.chrome | ForEach-Object { [long]$_ })
  $mini = 0
  foreach ($h in [NightWin]::Chrome()) { if ($before -notcontains $h) { [void][NightWin]::ShowWindowAsync([IntPtr]$h, 6); $mini++ } }
  Start-Sleep -Milliseconds 300
  if ($o.fg) { [NightWin]::Front([IntPtr][long]$o.fg) }
  "$Mode fg=$($o.fg) chrome-windows=$mini"
  exit 0
}
"unknown mode $Mode"; exit 1
