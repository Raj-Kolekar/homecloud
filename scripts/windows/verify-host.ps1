<#
.SYNOPSIS
  HomeCloud Phase 0 exit checks for the Windows side (ADR-0005). Read-only; changes nothing.

.DESCRIPTION
  Prints PASS / FAIL / INFO per check and exits with the number of failures (0 = all good).
  Works without admin. A few INFO lines need admin to say more.
  -SkipSmoke skips the checks that need the smoke stack running (stacks/smoke.yml).

.EXAMPLE
  .\scripts\windows\verify-host.ps1
#>
[CmdletBinding()]
param(
  [string]$Distro = 'Ubuntu-24.04',
  [switch]$SkipSmoke
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Continue'
$env:WSL_UTF8 = '1'

$script:pass = 0; $script:fail = 0

function Invoke-Quiet([string]$Exe, [string[]]$Arguments) {
  $out = & $Exe @Arguments 2>&1
  [pscustomobject]@{ Code = $LASTEXITCODE; Out = @($out | ForEach-Object { ("$_" -replace "`0", '').Trim() } | Where-Object { $_ }) }
}

function Check([string]$Desc, [scriptblock]$Test) {
  $ok = $false
  try { $ok = [bool](& $Test) } catch { $ok = $false }
  if ($ok) { Write-Host "PASS  $Desc" -ForegroundColor Green; $script:pass++ }
  else { Write-Host "FAIL  $Desc" -ForegroundColor Red; $script:fail++ }
}
function Info([string]$Text) { Write-Host "INFO  $Text" -ForegroundColor Gray }

# Power setting GUIDs (the powercfg aliases don't exist in the registry).
$PowerGuids = @{
  SUB_SLEEP = '238c9fa8-0aad-41ed-83f4-97be242c8f20'; STANDBYIDLE = '29f6c1db-86da-48c5-9fdb-f2b67b1f44da'
  HIBERNATEIDLE = '9d7815a6-7ee4-497e-8888-515a05f02364'
  SUB_BUTTONS = '4f971e89-eebd-4455-a8de-9e59040e7347'; LIDACTION = '5ca83367-6e45-459f-a27b-476b1d01c936'
}

# Reads "Current AC/DC Power Setting Index: 0x..." from powercfg /q. Some OEM schemes (e.g. HP Recommended) hide
# settings such as LIDACTION from /q, so fall back to the value powercfg stores in the registry once it's set.
function Get-PowerIndex([string]$Sub, [string]$Setting, [ValidateSet('AC', 'DC')][string]$Kind) {
  $txt = (Invoke-Quiet 'powercfg.exe' @('/q', 'SCHEME_CURRENT', $Sub, $Setting)).Out -join "`n"
  $m = [regex]::Match($txt, "Current $Kind Power Setting Index:\s*0x([0-9a-fA-F]+)")
  if ($m.Success) { return [Convert]::ToInt32($m.Groups[1].Value, 16) }
  $scheme = [regex]::Match(((Invoke-Quiet 'powercfg.exe' @('/getactivescheme')).Out -join ' '), '[0-9a-fA-F-]{36}').Value
  if (-not $scheme) { return $null }
  $key = "HKLM:\SYSTEM\CurrentControlSet\Control\Power\User\PowerSchemes\$scheme\$($PowerGuids[$Sub])\$($PowerGuids[$Setting])"
  $name = "${Kind}SettingIndex"
  $v = Get-ItemProperty -Path $key -Name $name -ErrorAction SilentlyContinue
  if ($v) { return [int]$v.$name }
  return $null
}

Write-Host "`nHomeCloud Phase 0: Windows host checks`n" -ForegroundColor White

# --- OS / WSL
Check 'Windows 11 build 22621+ (mirrored networking)' {
  [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber -ge 22621
}
$wslStatus = Invoke-Quiet 'wsl.exe' @('--status')
Check 'WSL is installed' { $wslStatus.Code -eq 0 }
$ver = Invoke-Quiet 'wsl.exe' @('--version')
$wslVer = ($ver.Out | Select-String -Pattern 'WSL[^:]*:\s*([\d.]+)' | Select-Object -First 1)
if ($wslVer) { Info "WSL version $($wslVer.Matches[0].Groups[1].Value)" }
Check "Distro $Distro installed as WSL 2" {
  $l = (Invoke-Quiet 'wsl.exe' @('--list', '--verbose')).Out
  [bool]($l | Where-Object { $_ -match ([regex]::Escape($Distro) + '\s+\S+\s+2\s*$') })
}

# --- .wslconfig
$wslConfigPath = Join-Path $env:USERPROFILE '.wslconfig'
$cfg = if (Test-Path $wslConfigPath) { Get-Content $wslConfigPath -Raw } else { '' }
Check '.wslconfig has a memory cap'          { $cfg -match '(?m)^\s*memory\s*=\s*\d+' }
Check '.wslconfig uses mirrored networking'  { $cfg -match '(?m)^\s*networkingMode\s*=\s*mirrored' }

# --- power
Check 'Never sleep on AC'           { (Get-PowerIndex 'SUB_SLEEP' 'STANDBYIDLE' 'AC') -eq 0 }
Check 'Never hibernate on AC'       { (Get-PowerIndex 'SUB_SLEEP' 'HIBERNATEIDLE' 'AC') -eq 0 }
Check 'Lid close does nothing (AC)' { (Get-PowerIndex 'SUB_BUTTONS' 'LIDACTION' 'AC') -eq 0 }
Check 'Lid close does nothing (battery)' { (Get-PowerIndex 'SUB_BUTTONS' 'LIDACTION' 'DC') -eq 0 }
Check 'Hibernation / fast startup off' {
  (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Power' -Name HibernateEnabled).HibernateEnabled -eq 0
}
Check 'Windows Update active hours set (manual)' {
  $wu = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings'
  $wu.SmartActiveHoursState -eq 0 -and $null -ne $wu.ActiveHoursStart
}

# --- boot task
$task = Get-ScheduledTask -TaskName 'HomeCloud-WSL' -ErrorAction SilentlyContinue
Check 'Scheduled task HomeCloud-WSL exists and is enabled' { $task -and $task.State -ne 'Disabled' }
Check 'HomeCloud-WSL is running (keeps the distro alive)' { $task -and $task.State -eq 'Running' }
if ($task) { Info "HomeCloud-WSL logon type: $($task.Principal.LogonType) (S4U = runs without sign-in)" }
Check "Distro $Distro is running" {
  $l = (Invoke-Quiet 'wsl.exe' @('--list', '--running', '--quiet')).Out
  $l -contains $Distro
}

# --- Tailscale
Check 'Tailscale service is running' { (Get-Service -Name Tailscale -ErrorAction Stop).Status -eq 'Running' }
$tsExe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
Check 'Tailscale is logged in (BackendState Running)' {
  $j = (Invoke-Quiet $tsExe @('status', '--json')).Out -join "`n" | ConvertFrom-Json
  $j.BackendState -eq 'Running'
}

# --- firewall / exposure
Check 'Windows Firewall on for all profiles' { -not (Get-NetFirewallProfile | Where-Object { -not $_.Enabled }) }
Check 'No inbound allow rule for HomeCloud ports (3000, 8080)' {
  $rules = Get-NetFirewallRule -Direction Inbound -Action Allow -Enabled True -ErrorAction Stop |
    Get-NetFirewallPortFilter | Where-Object { $_.LocalPort -in @('3000', '8080') }
  -not $rules
}

# --- smoke page (needs stacks/smoke.yml up inside WSL)
if ($SkipSmoke) {
  Info 'Smoke checks skipped (-SkipSmoke)'
} else {
  Check 'Smoke page answers on http://127.0.0.1:8080 (Windows -> WSL)' {
    (Invoke-WebRequest -Uri 'http://127.0.0.1:8080/' -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200
  }
  Check 'Console answers on http://127.0.0.1:3000 (Windows -> WSL, loopback exception)' {
    (Invoke-WebRequest -Uri 'http://127.0.0.1:3000/healthz' -UseBasicParsing -TimeoutSec 5).StatusCode -eq 200
  }
  Check 'Console published to the tailnet (tailscale serve -> 127.0.0.1:3000)' {
    ((Invoke-Quiet $tsExe @('serve', 'status')).Out -join "`n") -match '127\.0\.0\.1:3000'
  }
  Check 'Load balancer answers on http://127.0.0.1:8088 (Phase 3; 404 for an unknown service is fine)' {
    try { (Invoke-WebRequest -Uri 'http://127.0.0.1:8088/svc/' -UseBasicParsing -TimeoutSec 5).StatusCode -gt 0 }
    catch { [int]$_.Exception.Response.StatusCode -eq 404 }
  }
  Check 'Alarm push published to the tailnet (tailscale serve :10443 -> 127.0.0.1:2586)' {
    ((Invoke-Quiet $tsExe @('serve', 'status')).Out -join "`n") -match '127\.0\.0\.1:2586'
  }
  Check 'Services published to the tailnet (tailscale serve :8443 -> 127.0.0.1:8088)' {
    ((Invoke-Quiet $tsExe @('serve', 'status')).Out -join "`n") -match '127\.0\.0\.1:8088'
  }
}

# --- info only
$enc = Invoke-Quiet 'manage-bde.exe' @('-status', 'C:')
if ($enc.Code -eq 0) {
  if (($enc.Out -join "`n") -match 'Protection On') { Info 'C: is encrypted' } else { Info 'C: is not encrypted (Device encryption is optional)' }
} else { Info 'Run as admin to see the disk encryption status' }

Write-Host "----"
Write-Host "$script:pass passed, $script:fail failed"
exit $script:fail
