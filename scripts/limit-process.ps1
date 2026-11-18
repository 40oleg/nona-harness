param([Parameter(Mandatory = $true)][int]$ProcessId)
$ErrorActionPreference = 'Stop'
$target = Get-Process -Id $ProcessId -ErrorAction Stop
$target.ProcessorAffinity = [intptr]3
$target.PriorityClass = 'BelowNormal'
$target.Refresh()
if ($target.ProcessorAffinity.ToInt64() -ne 3 -or $target.PriorityClass -ne 'BelowNormal') {
  throw "Nona requires affinity mask 3 and BelowNormal priority (PID $ProcessId)"
}
