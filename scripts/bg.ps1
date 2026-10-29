# Run the harness in the background with no console window.
#   npm run bg              start (hidden)      npm run bg -- -Parallel 2
#   npm run bg:stop         stop it and every agent it started
#   npm run bg:status       is it running + last log lines
# Output goes to .nona/logs/nona.log as usual (follow with: npm run logs).
param(
  [ValidateSet("start", "stop", "status", "restart")] [string]$Action = "start",
  [int]$Parallel = 0
)
$root = Split-Path -Parent $PSScriptRoot
$log = Join-Path $root ".nona\logs\nona.log"
# stderr of the hidden process: crashes that never reach nona.log
$err = Join-Path $root ".nona\logs\bg-stderr.log"

# only this checkout's harness: another clone (e.g. a branch checkout elsewhere)
# may run its own instance and must not count as, or be stopped as, this one
$rootRx = [regex]::Escape($root)

function Get-Harness {
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'src[\\/]main\.ts' -and $_.CommandLine -notmatch '--once' -and $_.CommandLine -match $rootRx }
}

function Stop-Harness {
  $procs = @(Get-Harness)
  foreach ($p in $procs) { taskkill /T /F /PID $p.ProcessId 2>&1 | Out-Null }
  # agents re-parented away from the tree (taskkill /T misses them)
  $wt = [regex]::Escape((Join-Path $root ".nona\repos"))
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $wt } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  # a visible "nona-harness" console from an earlier manual start
  Get-Process powershell, pwsh -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -eq "nona-harness" } |
    Stop-Process -Force -ErrorAction SilentlyContinue
  if ($procs.Count) { "stopped (pid $($procs.ProcessId -join ', ')); wip issues are resumed on the next start" } else { "not running" }
}

function Start-Harness {
  if (@(Get-Harness).Count) { "already running (pid $((Get-Harness).ProcessId -join ', '))"; return }
  $envSet = if ($Parallel -gt 0) { "`$env:NONA_MAX_PARALLEL='$Parallel'; " } else { "" }
  $cmd = "${envSet}Set-Location '$root'; npm start 1> `$null 2>> '$err'"
  Start-Process powershell -WindowStyle Hidden -ArgumentList "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", $cmd
  Start-Sleep 8
  if (@(Get-Harness).Count) { "started in background (pid $((Get-Harness).ProcessId -join ', ')); logs: npm run logs" }
  else { "failed to start, see $log" }
}

switch ($Action) {
  "start"   { Start-Harness }
  "stop"    { Stop-Harness }
  "restart" { Stop-Harness; Start-Sleep 2; Start-Harness }
  "status"  {
    $p = @(Get-Harness)
    if ($p.Count) { "running (pid $($p.ProcessId -join ', '))" } else { "not running" }
    if (Test-Path $log) { Get-Content $log -Tail 5 -Encoding UTF8 }
    if ((Test-Path $err) -and (Get-Item $err).Length) { "--- $err (last lines)"; Get-Content $err -Tail 5 }
  }
}
