<#
.SYNOPSIS
  Stops Agent Hub gracefully and removes the autostart task.
#>
param([string]$TaskName = 'Agent Hub')
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Push-Location $root
try {
  node scripts/supervisor.mjs stop
} finally {
  Pop-Location
}
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
  Write-Host "Task '$TaskName' removed."
} else {
  Write-Host "Task '$TaskName' is not registered."
}
