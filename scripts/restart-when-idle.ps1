# 等 Jarvis 沒有背景工作在跑了才重開（換上新版程式用）。
# 要用 Windows 排程器或獨立程序執行，不能是 Jarvis 的子程序（重開會把自己一起關掉）。
# 每分鐘檢查一次；背景工作全部做完、而且安靜了一陣子（讓結果先傳回 LINE）才重開。等太久（預設 8 小時）就放棄，只留紀錄。
# 背景工作的狀態只存在 Jarvis 的記憶體裡，所以從程序來看：每件背景工作是 Jarvis 底下一個 claude.exe，
# 它的工具清單裡沒有 start_background_task（只有主對話才有）。判斷員、觀察員的工作階段沒有 --allowedTools，不算。
param(
  [double]$MaxHours = 8,
  [int]$IdleSeconds = 120,        # 背景工作都結束後，至少再等這麼久（結果唸完、傳完 LINE）
  [int]$QuietSeconds = 60,        # Jarvis 的紀錄檔這段時間沒有新內容（沒人在跟他講話）才重開
  [string]$TaskName = '',         # 排程工作的名字，做完把它刪掉
  [switch]$Check                  # 只印出現在看到幾個 Jarvis、幾件背景工作，不重開
)
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $repo 'node_modules\electron\dist\electron.exe'
$data = Join-Path $env:USERPROFILE '.jarvis'
$liveLog = Join-Path $data 'jarvis.log'
$errLog = Join-Path $data 'jarvis.err.log'
$logDir = Join-Path $repo 'logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'restart-when-idle.log'
function Write-Step($m) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') $m" | Out-File $log -Append -Encoding utf8 }

function Get-JarvisMain {
  @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.ExecutablePath -eq $exe -and $_.CommandLine -notmatch '--type=|--\w+-test|--night-run' })
}
function Get-Workers($mains) {
  $ids = @($mains | ForEach-Object { $_.ProcessId })
  if (-not $ids.Count) { return @() }
  @(Get-CimInstance Win32_Process -Filter "Name='claude.exe'" | Where-Object {
    $ids -contains $_.ParentProcessId -and $_.CommandLine -match '--allowedTools=' -and $_.CommandLine -notmatch 'start_background_task'
  })
}
function Remove-Self {
  if ($TaskName) { try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop; Write-Step "已刪除排程 $TaskName" } catch { Write-Step "刪除排程失敗：$($_.Exception.Message)" } }
}
function Start-Jarvis {
  Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  Remove-Item Env:CLAUDECODE -ErrorAction SilentlyContinue
  Start-Process $exe -ArgumentList "`"$repo`"" -WorkingDirectory $repo -RedirectStandardOutput $liveLog -RedirectStandardError $errLog
}
function Test-Ready {
  try {
    $fs = [IO.File]::Open($liveLog, 'Open', 'Read', 'ReadWrite'); $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)
    $t = $sr.ReadToEnd(); $sr.Close(); return $t -match '就緒'
  } catch { return $false }
}

if ($Check) {
  $m = @(Get-JarvisMain); $w = @(Get-Workers $m)
  "Jarvis 程序：$(@($m | ForEach-Object { $_.ProcessId }) -join ', ')；進行中的背景工作：$($w.Count) 件（$(@($w | ForEach-Object { $_.ProcessId }) -join ', ')）"
  exit 0
}
Write-Step "開始等待：最多 $MaxHours 小時，每分鐘檢查一次（repo $repo）"
$deadline = (Get-Date).AddHours($MaxHours)
$idleSince = $null
$lastCount = -1
while ($true) {
  if ((Get-Date) -gt $deadline) { Write-Step "等了 $MaxHours 小時還有背景工作在跑，這次不重開。"; Remove-Self; exit 0 }
  $mains = @(Get-JarvisMain)
  $workers = @(Get-Workers $mains)
  if ($workers.Count -ne $lastCount) { Write-Step "Jarvis 程序 $($mains.Count) 個，進行中的背景工作 $($workers.Count) 件"; $lastCount = $workers.Count }
  if ($workers.Count -gt 0) { $idleSince = $null; Start-Sleep 60; continue }
  if (-not $idleSince) { $idleSince = Get-Date }
  $quiet = $true
  if (Test-Path $liveLog) { $quiet = ((Get-Date) - (Get-Item $liveLog).LastWriteTime).TotalSeconds -ge $QuietSeconds }
  if (((Get-Date) - $idleSince).TotalSeconds -lt $IdleSeconds -or -not $quiet) { Start-Sleep 60; continue }
  Start-Sleep 5
  if (@(Get-Workers @(Get-JarvisMain)).Count) { Write-Step '最後一刻又有背景工作開始了，繼續等'; $idleSince = $null; continue }
  break
}

# ── 重開 ──
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if (Test-Path $liveLog) {
  try { $fs = [IO.File]::Open($liveLog, 'Open', 'Read', 'ReadWrite'); $out = [IO.File]::Create((Join-Path $logDir "jarvis-before-restart-$stamp.log")); $fs.CopyTo($out); $out.Close(); $fs.Close() } catch { Write-Step "備份舊紀錄失敗：$($_.Exception.Message)" }
}
$mains = @(Get-JarvisMain)
foreach ($p in $mains) {
  $kids = @(Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq $p.ProcessId -and ($_.Name -eq 'cloudflared.exe' -or $_.Name -eq 'claude.exe') })
  Write-Step "關閉 Jarvis $($p.ProcessId)（連同底下 $($kids.Count) 個 cloudflared/claude）"
  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  foreach ($k in $kids) { Stop-Process -Id $k.ProcessId -Force -ErrorAction SilentlyContinue }
}
Start-Sleep 5
$ok = $false
for ($i = 1; $i -le 2 -and -not $ok; $i++) {
  if (-not @(Get-JarvisMain).Count) { Start-Jarvis }   # 第一次起來了只是還沒就緒，就不再開第二個
  for ($w = 0; $w -lt 18 -and -not $ok; $w++) { Start-Sleep 5; $ok = @(Get-JarvisMain).Count -gt 0 -and (Test-Ready) }
  Write-Step "第 $i 次啟動：程序 $(@(Get-JarvisMain).Count) 個，就緒 $ok"
}
Start-Sleep 10
$line = [bool](Get-NetTCPConnection -LocalPort 28790 -State Listen -ErrorAction SilentlyContinue)
Write-Step "重開$(if ($ok) { '完成' } else { '可能失敗，請手動檢查' })；LINE 埠 28790 在聽：$line"
Remove-Self
