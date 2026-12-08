# 換上手機加值功能：等 Jarvis 沒有背景工作了再重開（用 restart-when-idle.ps1），重開後檢查新功能有沒有起來。
# 檢查結果寫到 -Report 指定的檔案，並在右下角跳通知。只看不改：不動任何設定、不刪任何檔案（排程本身除外）。
# 用法（要用 Windows 排程器跑，不能是 Jarvis 的子程序）：
#   powershell -File scripts\extras-restart-and-verify.ps1 -TaskName <排程名稱> -Report <報告檔>
param(
  [string]$TaskName = '',
  [string]$Report = (Join-Path $env:USERPROFILE 'Source\Repo\jarvis-ios\docs\新功能上線檢查_20261209.txt'),
  [double]$MaxHours = 12,
  [switch]$NoRestart            # 已經有別的排程會重開（例如 JarvisRestartPhoneTasks）：只等它重開完再檢查，不自己重開
)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
$data = Join-Path $env:USERPROFILE '.jarvis'
$started = Get-Date
$lines = New-Object System.Collections.Generic.List[string]
function Add-Line($m) { $lines.Add("$(Get-Date -Format 'HH:mm:ss') $m") }

$exe = Join-Path $repo 'node_modules\electron\dist\electron.exe'
function Get-StartedAt {
  $m = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.ExecutablePath -eq $exe -and $_.CommandLine -notmatch '--type=|--\w+-test|--night-run' })
  if ($m.Count) { ($m | ForEach-Object { $_.CreationDate } | Sort-Object -Descending | Select-Object -First 1) } else { $null }
}
if ($NoRestart) {
  Add-Line "等別的排程把 Jarvis 重開（最多 $MaxHours 小時），重開後再檢查"
  $deadline = $started.AddHours($MaxHours)
  while ((Get-Date) -lt $deadline) { $s = Get-StartedAt; if ($s -and $s -gt $started) { break }; Start-Sleep 60 }
  Start-Sleep 30
} else {
  Add-Line "開始等待 Jarvis 閒下來重開（最多 $MaxHours 小時）"
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $repo 'scripts\restart-when-idle.ps1') -MaxHours $MaxHours
}
$restartedAt = Get-StartedAt
if (-not $restartedAt -or $restartedAt -lt $started) {
  Add-Line "Jarvis 沒有重開（可能等太久還有背景工作，或重開失敗），新功能還沒上線。見 $repo\logs\restart-when-idle.log"
} else {
  Add-Line "Jarvis 已重開：$($restartedAt.ToString('MM-dd HH:mm:ss'))"
  Start-Sleep 90                       # 主機狀態第一次檢查在啟動後 20 秒，晨間簡報 5 秒
  $hosts = Join-Path $data 'phone\hosts.json'
  if ((Test-Path $hosts) -and (Get-Item $hosts).LastWriteTime -gt $restartedAt) {
    $h = Get-Content $hosts -Raw -Encoding utf8 | ConvertFrom-Json
    $bad = @($h.last | Where-Object { $_.state -eq 'bad' })
    Add-Line "主機狀態燈：有在跑，$(@($h.last).Count) 項，異常 $($bad.Count) 項"
  } else { Add-Line '主機狀態燈：重開後還沒寫出檢查結果（可能沒起來，看 jarvis.log）' }
  foreach ($u in @('https://jarvis.marktsai.uk/phone/inbox', 'https://jarvis.marktsai.uk/phone/hosts')) {
    try { $r = Invoke-WebRequest -Uri $u -UseBasicParsing -TimeoutSec 15; $code = $r.StatusCode } catch { $code = $_.Exception.Response.StatusCode.value__ }
    Add-Line "$u 沒簽章 → $code（401 才對：要配對過的手機才看得到）"
  }
  $log = Join-Path $data 'jarvis.log'
  if (Test-Path $log) {
    $t = Get-Content $log -Encoding utf8 -ErrorAction SilentlyContinue
    $err = @($t | Select-String -Pattern '加值|收件匣|晨間簡報|主機狀態|即時動態' | Where-Object { $_ -match '出錯|失敗|錯誤' })
    Add-Line "紀錄裡跟新功能有關的錯誤：$($err.Count) 行"
    foreach ($e in $err | Select-Object -First 5) { Add-Line "  $e" }
    $ready = [bool]($t | Select-String -Pattern '就緒')
    Add-Line "Jarvis 就緒：$ready"
  }
}
New-Item -ItemType Directory -Force (Split-Path $Report) | Out-Null
$lines | Out-File $Report -Encoding utf8
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  $x = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
  $n = $x.GetElementsByTagName('text'); $n.Item(0).AppendChild($x.CreateTextNode('Jarvis 手機新功能')) | Out-Null
  $n.Item(1).AppendChild($x.CreateTextNode(($lines | Select-Object -Last 4) -join ' / ')) | Out-Null
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Windows PowerShell').Show([Windows.UI.Notifications.ToastNotification]::new($x))
} catch {}
if ($TaskName) { try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop } catch {} }
