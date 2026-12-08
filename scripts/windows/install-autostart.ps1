<#
.SYNOPSIS
  Registers Agent Hub to start automatically (hub + runner, optionally cloudflared) when you log on to Windows.

.DESCRIPTION
  Creates a Task Scheduler task "Agent Hub" that runs scripts/supervisor.mjs hidden (no console, no browser)
  in YOUR user session. The supervisor restarts crashed processes, health-checks the hub and writes logs to
  data\logs.

  Why "at log on" and not a Windows service: the official codex / claude CLIs keep their logins in your user
  profile (and Windows Credential Manager). A service account (LocalSystem, or a task that runs while nobody
  is logged on) does not have them, so agents would fail to authenticate. To make the workstation fully
  unattended, enable automatic logon for this account (e.g. Sysinternals Autologon) and lock the screen -
  the task then starts after every reboot. The CLI login mechanism itself is not changed.

.PARAMETER WithTunnel
  Also supervise cloudflared (needs TUNNEL_TOKEN or CLOUDFLARED_TUNNEL in .env, see REMOTE_ACCESS.md).

.PARAMETER DryRun
  Only print what would be registered.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\windows\install-autostart.ps1
#>
param(
  [switch]$WithTunnel,
  [switch]$DryRun,
  [string]$TaskName = 'Agent Hub'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'node.exe not found in PATH - install Node.js 22+ first.' }
if (-not (Test-Path (Join-Path $root '.env'))) { Write-Warning '.env not found - copy .env.example to .env and set the tokens before starting.' }

$only = if ($WithTunnel) { 'hub,runner,tunnel' } else { 'hub,runner' }
# Hidden PowerShell host -> node supervisor (the supervisor hides its own child consoles).
$command = "Set-Location -LiteralPath '$root'; & '$node' scripts/supervisor.mjs run --only $only"
$arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command `"$command`""
$user = "$env:USERDOMAIN\$env:USERNAME"

Write-Host "Task:      $TaskName"
Write-Host "User:      $user (interactive logon - CLI logins of this user are available)"
Write-Host "Trigger:   at log on of $user"
Write-Host "Action:    powershell.exe $arguments"
Write-Host "Restart:   on failure every 1 min (supervisor restarts the components itself)"
Write-Host "Logs:      $root\data\logs"
if ($DryRun) { Write-Host 'DryRun: nothing registered.'; exit 0 }

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arguments -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
  -Description 'Agent Hub: hub + runner (+ cloudflared) under scripts/supervisor.mjs' -Force | Out-Null
Write-Host "Registered. Start now: Start-ScheduledTask -TaskName '$TaskName'   Status: scripts\windows\status.ps1"
