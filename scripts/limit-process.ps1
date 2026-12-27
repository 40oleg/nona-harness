param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [ValidateRange(1, 9007199254740991)][long]$AffinityMask = 3
)
$ErrorActionPreference = 'Stop'
$target = Get-Process -Id $ProcessId -ErrorAction Stop
$target.ProcessorAffinity = [intptr]$AffinityMask
$target.PriorityClass = 'BelowNormal'
$target.Refresh()
if ($target.ProcessorAffinity.ToInt64() -ne $AffinityMask -or $target.PriorityClass -ne 'BelowNormal') {
  throw "Nona requires affinity mask $AffinityMask and BelowNormal priority (PID $ProcessId)"
}
