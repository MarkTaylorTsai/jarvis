# 操作 Claude 桌面版：列出左側的對話、切到某個對話送一則訊息，做完把原本的對話和視窗切回來。
# 用 Windows 的 UI Automation 找按鈕和輸入框，不移動滑鼠；只有打字和按 Enter 會送出鍵盤輸入。
# 用法：claude-ui.ps1 list
#       claude-ui.ps1 idle
#       claude-ui.ps1 send <標題 base64(UTF-8)> <訊息 base64(UTF-8)>
# 回傳一行 JSON。使用者途中自己動了滑鼠或鍵盤，就立刻停手，回 {"ok":false,"user":true}。
param([string]$Op = 'list', [string]$TitleB64 = '', [string]$TextB64 = '')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class JUi {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO i);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, IntPtr pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] public static extern uint GetTickCount();
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  public static void Key(ushort vk, ushort scan, uint flags) {
    INPUT[] one = new INPUT[1];
    one[0].type = 1; one[0].u.ki.wVk = vk; one[0].u.ki.wScan = scan; one[0].u.ki.dwFlags = flags;
    SendInput(1, one, Marshal.SizeOf(typeof(INPUT)));
  }
  public static void TypeText(string text) {
    foreach (char c in text) {
      if (c == '\r' || c == '\n') continue;
      Key(0, c, 4); Key(0, c, 4 | 2);
      System.Threading.Thread.Sleep(3);
    }
  }
  public static uint LastInput() { LASTINPUTINFO i = new LASTINPUTINFO(); i.cbSize = 8; GetLastInputInfo(ref i); return i.dwTime; }
  // 把視窗叫到最前面：先跟目前前景視窗的執行緒掛在一起，Windows 才會放行。
  public static bool Front(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);
    IntPtr fg = GetForegroundWindow();
    uint a = GetWindowThreadProcessId(fg, IntPtr.Zero), b = GetCurrentThreadId();
    if (a != b) AttachThreadInput(b, a, true);
    bool ok = SetForegroundWindow(h);
    if (a != b) AttachThreadInput(b, a, false);
    return ok && GetForegroundWindow() == h;
  }
}
"@
$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]

function Out-Json($o) { [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress -Depth 5)); exit 0 }
function From-B64($s) { if (-not $s) { return '' }; [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) }

if ($Op -eq 'idle') {
  $idle = [Math]::Round(([JUi]::GetTickCount() - [JUi]::LastInput()) / 1000)
  Out-Json @{ ok = $true; idleSeconds = $idle; locked = [bool](Get-Process -Name LogonUI -ErrorAction SilentlyContinue) }
}

$proc = Get-Process -Name claude -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.Path -match 'Claude' } | Select-Object -First 1
if (-not $proc) { Out-Json @{ ok = $false; error = 'Claude 桌面版沒有開著' } }
$hwnd = $proc.MainWindowHandle
$root = $AE::FromHandle($hwnd)

function Find-All($type) {
  $c = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, $type)
  return @($root.FindAll($TS::Descendants, $c))
}
# Chromium 第一次被問的時候才打開無障礙樹：找不到就等一下再找。
function Get-Links {
  for ($i = 0; $i -lt 6; $i++) {
    $links = @(Find-All ([System.Windows.Automation.ControlType]::Hyperlink) | Where-Object { $_.Current.BoundingRectangle.X -lt 600 -and $_.Current.Name })
    if ($links.Count -gt 0) { return $links }
    Start-Sleep -Milliseconds 700
  }
  return @()
}
function Page-Title { try { return (Find-All ([System.Windows.Automation.ControlType]::Document) | Where-Object { $_.Current.AutomationId -eq 'RootWebArea' } | Select-Object -First 1).Current.Name } catch { return '' } }
function Get-Prompt { return Find-All ([System.Windows.Automation.ControlType]::Edit) | Where-Object { $_.Current.Name -eq 'Prompt' } | Select-Object -First 1 }
function Value-Of($e) { try { return [string]$e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch { return '' } }
# 左側清單的名稱是「標題 + 狀態」，例如「漁業署案 Unread response」「司法徵信專案 Running Remote Control · Connected」
function Match-Link($links, $title) {
  foreach ($l in $links) { $n = $l.Current.Name; if ($n -eq $title -or $n.StartsWith($title + ' ')) { return $l } }
  return $null
}
function Switch-To-Code {
  $r = Find-All ([System.Windows.Automation.ControlType]::RadioButton) | Where-Object { $_.Current.Name -eq 'Code' } | Select-Object -First 1
  if (-not $r) { return $false }
  try { $r.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() } catch { try { $r.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } catch { return $false } }
  Start-Sleep -Milliseconds 900
  return $true
}

if ($Op -eq 'list') {
  $links = Get-Links
  Out-Json @{ ok = $true; page = (Page-Title); links = @($links | ForEach-Object { $_.Current.Name }) }
}

if ($Op -ne 'send') { Out-Json @{ ok = $false; error = 'unknown op' } }

$title = From-B64 $TitleB64
$text = (From-B64 $TextB64) -replace '\s*[\r\n]+\s*', ' '
if (-not $title -or -not $text) { Out-Json @{ ok = $false; error = '沒有標題或訊息' } }

# ── 記下原本的樣子，之後還原 ──
$origFg = [JUi]::GetForegroundWindow()
$wasMin = [JUi]::IsIconic($hwnd)
$p0 = New-Object JUi+POINT; [void][JUi]::GetCursorPos([ref]$p0)
$script:ourInputAt = [JUi]::LastInput()      # 這之後的輸入，不是我們送的就是使用者
$stage = 'start'
function Touched {
  $p = New-Object JUi+POINT; [void][JUi]::GetCursorPos([ref]$p)
  if ([Math]::Abs($p.X - $p0.X) + [Math]::Abs($p.Y - $p0.Y) -gt 3) { return $true }
  return ([JUi]::LastInput() - $script:ourInputAt) -gt 250 -and ([JUi]::LastInput() -ne $script:ourInputAt)
}
function Mark-Ours { $script:ourInputAt = [JUi]::LastInput() }
function Stop-User { Out-Json @{ ok = $false; user = $true; stage = $stage; error = '使用者自己動了滑鼠或鍵盤，已經停手' } }

$links = Get-Links
$origPage = Page-Title
$origTitle = ($origPage -replace '\s+-\s+Claude( Code)?$', '')
$link = Match-Link $links $title
$switchedMode = $false
if (-not $link) {
  $switchedMode = Switch-To-Code
  $links = Get-Links
  $link = Match-Link $links $title
}
if (-not $link) { Out-Json @{ ok = $false; error = '左側清單找不到這個對話'; page = $origPage } }
if ($link.Current.Name -match ' Running( |$)') { Out-Json @{ ok = $false; running = $true; error = '這個對話正在跑，不送' } }
if ($link.Current.Name -match 'Remote Control') { Out-Json @{ ok = $false; error = '這是另一台電腦的對話，不送' } }
if (Touched) { Stop-User }

# ── 切到那個對話 ──
$stage = 'open'
$link.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke()
$ok = $false
for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 300; if ((Page-Title).StartsWith($title)) { $ok = $true; break } }
if (-not $ok) { Out-Json @{ ok = $false; error = '切不到這個對話'; page = (Page-Title) } }
Start-Sleep -Milliseconds 500
$prompt = Get-Prompt
if (-not $prompt) { Out-Json @{ ok = $false; error = '找不到輸入框' } }
$draft = Value-Of $prompt
if ($draft.Trim()) {
  # 輸入框裡有使用者沒送出的草稿：不動它，切回原本的對話
  if ($origTitle -and $origTitle -ne $title) { $o = Match-Link (Get-Links) $origTitle; if ($o) { $o.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke() } }
  Out-Json @{ ok = $false; draft = $true; error = '輸入框裡有還沒送出的草稿，不送' }
}
if (Touched) { Stop-User }

# ── 打字、送出（要把視窗叫到前面，鍵盤輸入才會進去）──
$stage = 'type'
if (-not [JUi]::Front($hwnd)) { Start-Sleep -Milliseconds 300; if (-not [JUi]::Front($hwnd)) { Out-Json @{ ok = $false; error = '沒辦法把 Claude 視窗叫到前面' } } }
Mark-Ours
$prompt.SetFocus()
Start-Sleep -Milliseconds 300
if (Touched) { Stop-User }
[JUi]::TypeText($text)
Mark-Ours
Start-Sleep -Milliseconds 400
$typed = Value-Of $prompt
$probe = $text.Substring(0, [Math]::Min(12, $text.Length))
if (-not $typed.Contains($probe)) { Out-Json @{ ok = $false; error = '打進去的字不對，沒有送出'; typed = $typed.Substring(0, [Math]::Min(80, $typed.Length)) } }
if (Touched) { Stop-User }
$stage = 'send'
[JUi]::Key(0x0D, 0, 0); [JUi]::Key(0x0D, 0, 2)
Mark-Ours
Start-Sleep -Milliseconds 1500
$sent = -not (Value-Of $prompt).Contains($probe)

# ── 還原：切回原本的對話、原本的視窗 ──
$stage = 'restore'
if (Touched) { Out-Json @{ ok = $sent; sent = $sent; user = $true; restored = $false } }
$restored = $true
if ($origTitle -and $origTitle -ne $title) {
  $o = Match-Link (Get-Links) $origTitle
  if ($o) { $o.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern).Invoke(); Start-Sleep -Milliseconds 600 } else { $restored = $false }
}
if ($switchedMode) {
  $r = Find-All ([System.Windows.Automation.ControlType]::RadioButton) | Where-Object { $_.Current.Name -eq 'Claude' } | Select-Object -First 1
  if ($r) { try { $r.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Select() } catch { $restored = $false } }
}
if ($wasMin) { [void][JUi]::ShowWindow($hwnd, 6) }
elseif ($origFg -ne $hwnd -and [JUi]::IsWindow($origFg)) { if (-not [JUi]::Front($origFg)) { $restored = $false } }
Out-Json @{ ok = $sent; sent = $sent; restored = $restored; error = $(if ($sent) { '' } else { '按了 Enter 但訊息好像沒送出去' }) }
