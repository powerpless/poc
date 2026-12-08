<#
.SYNOPSIS
  Agent Hub health: autostart task, supervisor, components, hub health, runner heartbeat, recent log lines.
#>
param([string]$TaskName = 'Agent Hub', [int]$LogLines = 10)
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($task) {
  $info = $task | Get-ScheduledTaskInfo
  Write-Host "Task '$TaskName': $($task.State) · last run $($info.LastRunTime) (result $($info.LastTaskResult))"
} else {
  Write-Host "Task '$TaskName': not registered (scripts\windows\install-autostart.ps1)"
}
Push-Location $root
try {
  node scripts/supervisor.mjs status
  $code = $LASTEXITCODE
} finally {
  Pop-Location
}
foreach ($c in 'supervisor', 'hub', 'runner', 'tunnel') {
  $log = Join-Path $root "data\logs\$c.log"
  if (Test-Path $log) {
    Write-Host "--- $c.log (last $LogLines lines)"
    Get-Content $log -Tail $LogLines
  }
}
exit $code
