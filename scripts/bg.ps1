# Manage the one recorded background controller belonging to this checkout.
param(
  [ValidateSet("start", "stop", "status", "restart")] [string]$Action = "start",
  [int]$Parallel,
  [int]$IdlePid,
  [string]$IdleStartedUtc
)
$ErrorActionPreference = "Stop"
if (($PSBoundParameters.ContainsKey("IdlePid") -or $PSBoundParameters.ContainsKey("IdleStartedUtc")) -and
    ($Action -ne "restart" -or $IdlePid -le 0 -or !$IdleStartedUtc)) { throw "Invalid idle switch identity" }
$root = Split-Path -Parent $PSScriptRoot
$main = Join-Path $root "src\main.ts"
# Also used by the external Codex launcher and owned-claim recovery tooling.
$recordPath = Join-Path $root ".nona\harness-process.json"
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source

function Get-OwnedProcess {
  if (-not (Test-Path -LiteralPath $recordPath)) { return }
  $record = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json
  if (-not $record.checkout -or [IO.Path]::GetFullPath($record.checkout) -ne $root -or
      -not $record.executable -or -not $record.startedUtc -or [int]$record.pid -le 0) {
    throw "Unverified process record in $recordPath"
  }
  $live = Get-Process -Id $record.pid -ErrorAction SilentlyContinue
  if ($record.stoppedUtc -and -not $live) { return }
  if (-not $live) { throw "Recorded PID $($record.pid) is not visible. Verify PID and exact UTC start on the host before recovery." }
  # Keep a handle to the verified process object through taskkill to guard against PID reuse.
  $null = $live.Handle
  if ($live.StartTime.ToUniversalTime().Ticks -ne ([datetime]$record.startedUtc).ToUniversalTime().Ticks) {
    if ($record.stoppedUtc) { return }
    throw "Recorded PID has a different start time. Check $recordPath on the host."
  }
  $info = Get-CimInstance Win32_Process -Filter "ProcessId=$($live.Id)"
  $scriptArg = [regex]::Escape($main)
  $controllerCommand = '^(?:"[^"]+"|\S+)\s+--import\s+tsx\s+(?:"' + $scriptArg + '"|' + $scriptArg + ')\s*$'
  if (-not $info.ExecutablePath -or $info.Name -ne 'node.exe' -or
      [IO.Path]::GetFullPath($info.ExecutablePath) -ne [IO.Path]::GetFullPath($record.executable) -or
      $info.CommandLine -notmatch $controllerCommand) {
    throw "Recorded PID is not this checkout's controller. Check $recordPath on the host."
  }
  return $live
}

function Save-Record($record) {
  $temp = "$recordPath.$PID.tmp"
  try {
    [IO.File]::WriteAllText($temp, ($record | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($recordPath)) {
      Move-Item -LiteralPath $temp -Destination $recordPath -Force
    } else { [IO.File]::Move($temp, $recordPath) }
  } finally { if (Test-Path -LiteralPath $temp) { Remove-Item -LiteralPath $temp } }
}

function Stop-Harness {
  $live = Get-OwnedProcess
  if ($IdlePid -and !$live) { throw "Idle switch requires the original live controller" }
  if (-not $live) { "No recorded running controller"; return }
  $record = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json
  if ($IdlePid) {
    if ($Action -ne "restart" -or $live.Id -ne $IdlePid -or
        $live.StartTime.ToUniversalTime().ToString("o") -cne $IdleStartedUtc -or
        $settings.workDir -ne (Join-Path $root ".nona") -or !$settings.isNona) { throw "Idle switch identity changed" }
    $listener = @(Get-NetTCPConnection -State Listen -LocalPort 8765 -LocalAddress 127.0.0.1)
    if ($listener.Count -ne 1 -or $listener[0].OwningProcess -ne $IdlePid) { throw "Controller listener changed" }
    $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$IdlePid" | Where-Object Name -ne 'conhost.exe')
    if ($children.Count) { throw "Controller has active children" }
    $s = Invoke-RestMethod http://127.0.0.1:8765/api/status -TimeoutSec 4
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($s.repo -ne "nona-friends/nona" -or $s.phase -ne 'running' -or $s.running -ne 0 -or
        $null -eq $s.workers -or $s.workers.Count -or $s.pollError -or $s.maintenanceError -or
        $s.inventoryStale -or $s.inventoryError -or !$s.pollAt -or [Math]::Abs($now-$s.now) -gt 3000 -or
        $s.nextPollAt - $now -lt 15000 -or $s.nextPollAt - $s.pollAt -gt 65000 -or
        (Test-Path -LiteralPath "$root/.nona/operator-hold.json")) { throw "Controller is not safely idle" }
    # Only the pinned, sleeping controller. Never kill a worker tree for an idle upgrade.
    $live.Kill()
    if (!$live.WaitForExit(5000)) { throw "Idle controller has not exited" }
  } else {
    & taskkill.exe /T /F /PID $live.Id | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not $live.WaitForExit(5000)) { throw "Could not stop the recorded process tree (PID $($live.Id))" }
  }
  # Retain the identity needed for explicit claim recovery.
  $record | Add-Member -Name stoppedUtc -MemberType NoteProperty -Value ([datetime]::UtcNow.ToString("o")) -Force
  Save-Record $record
  "Stopped recorded controller (PID $($live.Id))"
}

function Start-Harness {
  $live = Get-OwnedProcess
  if ($live) { "Controller already running (PID $($live.Id))"; return }
  if ($settings.isNona) { & (Join-Path $PSScriptRoot "limit-process.ps1") -ProcessId $PID -AffinityMask $settings.cpuAffinityMask }
  $null = [IO.Directory]::CreateDirectory($logDirectory)
  $null = [IO.Directory]::CreateDirectory((Split-Path -Parent $recordPath))
  $runner = Start-Process -FilePath $node -WindowStyle Hidden -WorkingDirectory $root -ArgumentList @('--import', 'tsx', ('"' + $main + '"')) -PassThru `
    -RedirectStandardOutput (Join-Path $logDirectory 'bg-stdout.log') -RedirectStandardError $err
  try {
    $null = $runner.Handle
    if ($settings.isNona) { & (Join-Path $PSScriptRoot "limit-process.ps1") -ProcessId $runner.Id -AffinityMask $settings.cpuAffinityMask }
    $record = [ordered]@{ pid = $runner.Id; startedUtc = $runner.StartTime.ToUniversalTime().ToString("o");
      executable = $node; checkout = $root; parallel = $settings.parallel; provider = $settings.provider }
    if ($settings.isNona) { $record.processorAffinity = $settings.cpuAffinityMask }
    Save-Record $record
  } catch {
    if (-not $runner.HasExited) { & taskkill.exe /T /F /PID $runner.Id | Out-Null }
    throw
  }
  Start-Sleep -Milliseconds 750
  if ($runner.HasExited) { throw "Controller exited during startup ($($runner.ExitCode)); see $err" }
  "Controller process started (PID $($runner.Id)); logs: $logDirectory"
}

Push-Location -LiteralPath $root
$mutex = $null
$locked = $false
try {
  if ($PSBoundParameters.ContainsKey('Parallel')) { $env:NONA_MAX_PARALLEL = [string]$Parallel }
  $hash = [Security.Cryptography.SHA256]::Create()
  try { $key = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($root.ToLowerInvariant()))) }
  finally { $hash.Dispose() }
  $mutex = [Threading.Mutex]::new($false, "Local\nona-harness-$key")
  try { $locked = $mutex.WaitOne(10000) } catch [Threading.AbandonedMutexException] { $locked = $true }
  if (-not $locked) { throw "Another background operation is in progress for $root" }
  $json = & $node --import tsx (Join-Path $PSScriptRoot "background-config.mjs") $Action
  if ($LASTEXITCODE -ne 0) { throw "Background configuration check failed" }
  $settings = $json | ConvertFrom-Json
  $logDirectory = Join-Path $settings.workDir "logs"
  $log = Join-Path $logDirectory "nona.log"
  $err = Join-Path $logDirectory "bg-stderr.log"
  switch ($Action) {
    "start"   { Start-Harness }
    "stop"    { Stop-Harness }
    "restart" { Stop-Harness; Start-Harness }
    "status"  {
      $live = Get-OwnedProcess
      if ($live) { "Recorded controller running (PID $($live.Id))" } else { "No recorded running controller" }
      if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 5 -Encoding UTF8 }
      if ((Test-Path -LiteralPath $err) -and (Get-Item -LiteralPath $err).Length) { Get-Content -LiteralPath $err -Tail 5 }
    }
  }
} finally {
  if ($locked) { $mutex.ReleaseMutex() }
  if ($mutex) { $mutex.Dispose() }
  Pop-Location
}
