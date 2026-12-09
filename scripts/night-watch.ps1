# 夜班保險：每晚 20:50 由 Windows 工作排程器執行（工作名稱 JarvisNightWatch）。
# Jarvis 沒在跑（當機、被關掉）就把它開起來，21:00 的夜班才會照常開始。已經在跑就什麼都不做。
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $repo 'node_modules\electron\dist\electron.exe'
$data = Join-Path $env:USERPROFILE '.jarvis'
$logDir = Join-Path $repo 'logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'night-watch.log'
$main = @(Get-CimInstance Win32_Process -Filter "Name='electron.exe'" | Where-Object { $_.ExecutablePath -eq $exe -and $_.CommandLine -notmatch '--type=|--\w+-test|--night-run' })
if ($main.Count) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') Jarvis 在跑（$($main[0].ProcessId)），不用動" | Out-File $log -Append -Encoding utf8; exit 0 }
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
Remove-Item Env:CLAUDECODE -ErrorAction SilentlyContinue
Start-Process $exe -ArgumentList "`"$repo`"" -WorkingDirectory $repo -RedirectStandardOutput (Join-Path $data 'jarvis.log') -RedirectStandardError (Join-Path $data 'jarvis.err.log')
"$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') Jarvis 沒在跑，已經開起來" | Out-File $log -Append -Encoding utf8
