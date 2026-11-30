# Jarvis 的滑鼠鍵盤小幫手：從標準輸入一行一個指令，做完回一行 OK／ERR。
# 只用 Windows 內建的 user32，不需要另外安裝東西。座標是實體像素。
# 每個欄位都轉成數字或查表後才使用，不會把收到的文字當成指令執行。
$src = @"
using System;
using System.Runtime.InteropServices;
public static class JIn {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
  public struct POINT { public int X; public int Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT { public uint type; public INPUTUNION u; }

  static void Key(ushort vk, ushort scan, uint flags) {
    INPUT[] one = new INPUT[1];
    one[0].type = 1;
    one[0].u.ki.wVk = vk; one[0].u.ki.wScan = scan; one[0].u.ki.dwFlags = flags;
    SendInput(1, one, Marshal.SizeOf(typeof(INPUT)));
  }

  // 直接把文字當成鍵盤輸入送出去（Unicode），不經過剪貼簿，也不受輸入法影響。
  public static void TypeText(string text) {
    foreach (char c in text) {
      if (c == '\r') continue;
      if (c == '\n') { Key(0x0D, 0, 0); Key(0x0D, 0, 2); }
      else if (c == '\t') { Key(0x09, 0, 0); Key(0x09, 0, 2); }
      else { Key(0, c, 4); Key(0, c, 4 | 2); }
      System.Threading.Thread.Sleep(4);
    }
  }
}
"@
Add-Type -TypeDefinition $src
[void][JIn]::SetProcessDpiAwarenessContext([IntPtr](-4))
$Z = [UIntPtr]::Zero
$DOWN = @{ left = 0x0002; right = 0x0008; middle = 0x0020 }
$UP = @{ left = 0x0004; right = 0x0010; middle = 0x0040 }

[Console]::Out.WriteLine('READY')
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $a = $line.Trim().Split(' ')
  $out = 'OK'
  try {
    switch ($a[0]) {
      'pos' {
        $p = New-Object JIn+POINT
        [void][JIn]::GetCursorPos([ref]$p)
        $out = "OK $($p.X) $($p.Y)"
      }
      'move' { [void][JIn]::SetCursorPos([int]$a[1], [int]$a[2]) }
      'click' {
        if (-not $DOWN.ContainsKey($a[3])) { throw 'unknown button' }
        [void][JIn]::SetCursorPos([int]$a[1], [int]$a[2])
        Start-Sleep -Milliseconds 80
        for ($i = 0; $i -lt [Math]::Min([int]$a[4], 3); $i++) {
          [JIn]::mouse_event($DOWN[$a[3]], 0, 0, 0, $Z)
          Start-Sleep -Milliseconds 30
          [JIn]::mouse_event($UP[$a[3]], 0, 0, 0, $Z)
          Start-Sleep -Milliseconds 70
        }
      }
      'drag' {
        $x1 = [int]$a[1]; $y1 = [int]$a[2]; $x2 = [int]$a[3]; $y2 = [int]$a[4]
        [void][JIn]::SetCursorPos($x1, $y1)
        Start-Sleep -Milliseconds 80
        [JIn]::mouse_event(0x0002, 0, 0, 0, $Z)
        try {
          for ($i = 1; $i -le 15; $i++) {
            [void][JIn]::SetCursorPos([int]($x1 + ($x2 - $x1) * $i / 15), [int]($y1 + ($y2 - $y1) * $i / 15))
            Start-Sleep -Milliseconds 15
          }
          Start-Sleep -Milliseconds 60
        } finally {
          [JIn]::mouse_event(0x0004, 0, 0, 0, $Z)
        }
      }
      'scroll' {
        [void][JIn]::SetCursorPos([int]$a[1], [int]$a[2])
        Start-Sleep -Milliseconds 60
        [JIn]::mouse_event(0x0800, 0, 0, [int]$a[3] * 120, $Z)
      }
      'key' {
        $vks = @($a[1].Split('+') | ForEach-Object { [byte][int]$_ })
        try {
          foreach ($vk in $vks) { [JIn]::keybd_event($vk, 0, 0, $Z); Start-Sleep -Milliseconds 20 }
        } finally {
          [array]::Reverse($vks)
          foreach ($vk in $vks) { [JIn]::keybd_event($vk, 0, 2, $Z); Start-Sleep -Milliseconds 20 }
        }
      }
      'text' {
        # 文字用 base64（UTF-16LE）傳進來，不會被空白或換行切斷
        [JIn]::TypeText([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($a[1])))
      }
      default { $out = 'ERR unknown command' }
    }
  } catch {
    $out = 'ERR ' + ($_.Exception.Message -replace '\s+', ' ')
  }
  [Console]::Out.WriteLine($out)
}
