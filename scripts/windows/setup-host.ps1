<#
.SYNOPSIS
  HomeCloud: prepare the Windows 11 host for running HomeCloud inside WSL2 (ADR-0005).

.DESCRIPTION
  Idempotent. Safe to run again: it only changes what's missing or different.
  Run it in an *elevated* PowerShell (Run as administrator), as the Windows user who will own WSL.
  Use -DryRun first to see what it would change; that works without admin rights.

  What it does
    1. Enables WSL2 (wsl --install --no-distribution), or updates it if it's already present
    2. Writes %USERPROFILE%\.wslconfig (memory cap, mirrored networking, ...), keeping a backup of the old one
    3. Power: never sleep or hibernate, lid close = do nothing (on AC and on battery), hibernation and fast startup off
    4. Windows Update active hours (default 07:00 to 01:00, the 18 h maximum)
    5. Scheduled task "HomeCloud-WSL": starts the Ubuntu distro at boot and keeps it running
    6. Installs Tailscale and Node.js LTS with winget if they're missing (winget shows its own licence prompts)
    7. Creates %ProgramData%\HomeCloud\logs (used by hc-agent)
    8. Reports Windows Firewall and Device encryption status (does not change them)

  It never opens a firewall port, and never stores a password.

.EXAMPLE
  .\scripts\windows\setup-host.ps1 -DryRun
.EXAMPLE
  .\scripts\windows\setup-host.ps1
#>
[CmdletBinding()]
param(
  [switch]$DryRun,
  [string]$Distro = 'Ubuntu-24.04',
  [int]$WslMemoryMB = 4608,          # 4.5 GB (ADR-0005)
  [int]$WslSwapMB = 2048,
  [ValidateRange(0, 23)][int]$ActiveHoursStart = 7,
  [ValidateRange(0, 23)][int]$ActiveHoursEnd = 1,
  # S4U = run at boot without anyone logged in (no stored password). Logon = run when you sign in (fallback).
  [ValidateSet('S4U', 'Logon')][string]$BootMode = 'S4U',
  [switch]$SkipWinget
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'   # make wsl.exe print UTF-8 instead of UTF-16

$script:changes = 0
$script:rebootNeeded = $false
$script:nextSteps = New-Object System.Collections.Generic.List[string]

function Write-Step([string]$Status, [string]$Text) {
  $color = @{ OK = 'Green'; CHANGE = 'Yellow'; WOULD = 'Cyan'; INFO = 'Gray'; WARN = 'Magenta'; FAIL = 'Red' }[$Status]
  Write-Host ('[{0,-6}] {1}' -f $Status, $Text) -ForegroundColor $color
}

# Runs $Action unless -DryRun. Use for every change.
function Invoke-Change([string]$Text, [scriptblock]$Action) {
  if ($DryRun) { Write-Step WOULD $Text; return }
  & $Action
  Write-Step CHANGE $Text
  $script:changes++
}

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  (New-Object Security.Principal.WindowsPrincipal $id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# Runs a native command and captures output + exit code. Windows PowerShell 5.1 turns redirected stderr into
# errors, which would stop the script under ErrorActionPreference=Stop, so relax it locally.
function Invoke-Quiet([string]$Exe, [string[]]$Arguments) {
  $ErrorActionPreference = 'Continue'
  $out = & $Exe @Arguments 2>&1
  [pscustomobject]@{ Code = $LASTEXITCODE; Out = @($out | ForEach-Object { ("$_" -replace "`0", '').Trim() } | Where-Object { $_ }) }
}

function Test-WslInstalled { (Invoke-Quiet 'wsl.exe' @('--status')).Code -eq 0 }

function Get-WslDistros {
  if (-not (Test-WslInstalled)) { return @() }
  $r = Invoke-Quiet 'wsl.exe' @('--list', '--quiet')
  if ($r.Code -ne 0) { return @() }
  return $r.Out
}

# ---------------------------------------------------------------- 0. preflight
Write-Host "`nHomeCloud: Windows host setup $(if ($DryRun) { '(dry run, nothing is changed)' })`n" -ForegroundColor White

$isAdmin = Test-Admin
if (-not $isAdmin -and -not $DryRun) {
  Write-Step FAIL 'Run this in an elevated PowerShell (right-click > Run as administrator), or use -DryRun.'
  exit 1
}

$build = [int](Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').CurrentBuildNumber
if ($build -lt 22621) {
  Write-Step FAIL "Windows build $build is too old for WSL mirrored networking (needs 22621+ / Windows 11 22H2)."
  exit 1
}
Write-Step OK "Windows build $build (mirrored networking supported)"

# ---------------------------------------------------------------- 1. WSL
if (Test-WslInstalled) {
  Write-Step OK 'WSL is installed'
  Invoke-Change 'Update WSL to the latest version (wsl --update)' { & wsl.exe --update | Out-Null }
} else {
  Invoke-Change 'Install WSL2 without a distro (wsl --install --no-distribution)' {
    & wsl.exe --install --no-distribution
    if ($LASTEXITCODE -ne 0) { throw "wsl --install failed with exit code $LASTEXITCODE" }
  }
  $script:rebootNeeded = $true
}

$distros = @(Get-WslDistros)   # @() keeps an empty result an array
if ($distros -contains $Distro) {
  Write-Step OK "WSL distro $Distro exists"
} else {
  Write-Step INFO "WSL distro $Distro not installed yet (manual step: it asks you to create a Linux user)"
  $script:nextSteps.Add("wsl --install -d $Distro    # create your Linux user (any name)")
}

# ---------------------------------------------------------------- 2. .wslconfig
$wslConfigPath = Join-Path $env:USERPROFILE '.wslconfig'
$wslConfig = @"
# Managed by homecloud/scripts/windows/setup-host.ps1 (ADR-0005). Edit the script, not this file.
[wsl2]
memory=${WslMemoryMB}MB
swap=${WslSwapMB}MB
networkingMode=mirrored
guiApplications=false

[experimental]
autoMemoryReclaim=gradual
sparseVhd=true
hostAddressLoopback=true
"@
$current = if (Test-Path $wslConfigPath) { (Get-Content $wslConfigPath -Raw) } else { $null }
if ($current -and ($current.Trim() -replace "`r", '') -eq ($wslConfig.Trim() -replace "`r", '')) {
  Write-Step OK ".wslconfig is up to date ($wslConfigPath)"
} else {
  Invoke-Change ".wslconfig written: memory ${WslMemoryMB} MB, swap ${WslSwapMB} MB, mirrored networking" {
    if ($current) { Copy-Item $wslConfigPath "$wslConfigPath.bak-$(Get-Date -Format yyyyMMdd-HHmmss)" }
    Set-Content -Path $wslConfigPath -Value $wslConfig -Encoding ASCII
  }
  if ($distros.Count -gt 0) { $script:nextSteps.Add('wsl --shutdown    # applies the new .wslconfig') }
}
# guiApplications=false: HomeCloud has no Linux windows, and WSLg's desktop helper crashed every ~105 s, writing a
# 139 MB dump each time (about 110 GB a day on the SSD, 2026-12-18 to 23).

# ---------------------------------------------------------------- 2b. Docker waits for WSL's name server
$dropIn = '/etc/systemd/system/docker.service.d/10-homecloud-wait-dns.conf'
if ($distros -contains $Distro) {
  $dropInText = (Get-Content (Join-Path $PSScriptRoot '..\..\config\wsl\docker-wait-dns.conf') -Raw) -replace "`r", ''
  $installed = (Invoke-Quiet 'wsl.exe' @('-d', $Distro, '-u', 'root', '--exec', 'cat', $dropIn))
  $wanted = @($dropInText -split "`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ }) -join "`n"
  if ($installed.Code -eq 0 -and ($installed.Out -join "`n") -eq $wanted) {
    Write-Step OK 'Docker waits for the WSL name server before starting containers'
  } else {
    Invoke-Change 'Docker waits for the WSL name server before starting containers (from the next WSL start)' {
      # Base64 keeps the quotes and $ signs intact on the way through wsl.exe.
      $b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dropInText))
      $r = Invoke-Quiet 'wsl.exe' @('-d', $Distro, '-u', 'root', '--exec', 'sh', '-c', "mkdir -p /etc/systemd/system/docker.service.d && echo $b64 | base64 -d > $dropIn && systemctl daemon-reload")
      if ($r.Code -ne 0) { throw "could not install ${dropIn}: $($r.Out -join ' ')" }
    }
  }
}

# ---------------------------------------------------------------- 3. power
# Each value is read first and only set when it differs, so a re-run reports OK instead of CHANGE.
# Some OEM schemes (HP Recommended) hide settings such as LIDACTION from `powercfg /q`, so the reader falls back
# to the value powercfg stores in the registry. The same logic is in verify-host.ps1.
$PowerGuids = @{
  SUB_SLEEP = '238c9fa8-0aad-41ed-83f4-97be242c8f20'; STANDBYIDLE = '29f6c1db-86da-48c5-9fdb-f2b67b1f44da'
  HIBERNATEIDLE = '9d7815a6-7ee4-497e-8888-515a05f02364'
  SUB_VIDEO = '7516b95f-f776-4464-8c53-06167f40cc99'; VIDEOIDLE = '3c0bc021-c8a8-4e07-a973-6b14cbcb2b7e'
  SUB_BUTTONS = '4f971e89-eebd-4455-a8de-9e59040e7347'; LIDACTION = '5ca83367-6e45-459f-a27b-476b1d01c936'
}
function Get-PowerIndex([string]$Sub, [string]$Setting, [string]$Kind) {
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

# Values are in seconds (timeouts) or an action index (LIDACTION 0 = do nothing).
$powerSettings = @(
  @{ Text = 'Never sleep on AC';                Sub = 'SUB_SLEEP';   Setting = 'STANDBYIDLE';   Kind = 'AC'; Value = 0 },
  @{ Text = 'Never sleep on battery';           Sub = 'SUB_SLEEP';   Setting = 'STANDBYIDLE';   Kind = 'DC'; Value = 0 },
  @{ Text = 'Never hibernate on AC';            Sub = 'SUB_SLEEP';   Setting = 'HIBERNATEIDLE'; Kind = 'AC'; Value = 0 },
  @{ Text = 'Never hibernate on battery';       Sub = 'SUB_SLEEP';   Setting = 'HIBERNATEIDLE'; Kind = 'DC'; Value = 0 },
  @{ Text = 'Screen off after 5 min on AC';     Sub = 'SUB_VIDEO';   Setting = 'VIDEOIDLE';     Kind = 'AC'; Value = 300 },
  @{ Text = 'Lid close does nothing (AC)';      Sub = 'SUB_BUTTONS'; Setting = 'LIDACTION';     Kind = 'AC'; Value = 0 },
  @{ Text = 'Lid close does nothing (battery)'; Sub = 'SUB_BUTTONS'; Setting = 'LIDACTION';     Kind = 'DC'; Value = 0 }
)
$powerChanged = $false
foreach ($p in $powerSettings) {
  if ((Get-PowerIndex $p.Sub $p.Setting $p.Kind) -eq $p.Value) { Write-Step OK "Power: $($p.Text)"; continue }
  $verb = if ($p.Kind -eq 'AC') { '/setacvalueindex' } else { '/setdcvalueindex' }
  $a = @($verb, 'SCHEME_CURRENT', $p.Sub, $p.Setting, [string]$p.Value)
  Invoke-Change "Power: $($p.Text)" {
    & powercfg.exe @a
    if ($LASTEXITCODE -ne 0) { throw "powercfg $($a -join ' ') failed" }
  }
  $powerChanged = $true
}
if ($powerChanged) { Invoke-Change 'Power: apply the current scheme' { & powercfg.exe /setactive SCHEME_CURRENT } }

$hib = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Power' -Name HibernateEnabled -ErrorAction SilentlyContinue)
if ($hib -and $hib.HibernateEnabled -eq 0) {
  Write-Step OK 'Hibernation and fast startup are off'
} else {
  Invoke-Change 'Turn off hibernation and fast startup (clean boots for a server)' { & powercfg.exe /hibernate off }
}

# ---------------------------------------------------------------- 4. Windows Update active hours
$wuKey = 'HKLM:\SOFTWARE\Microsoft\WindowsUpdate\UX\Settings'
$wu = Get-ItemProperty $wuKey -ErrorAction SilentlyContinue
$wuOk = $wu -and ($wu.PSObject.Properties.Name -contains 'ActiveHoursStart') -and
        $wu.ActiveHoursStart -eq $ActiveHoursStart -and $wu.ActiveHoursEnd -eq $ActiveHoursEnd
if ($wuOk) {
  Write-Step OK ("Windows Update active hours {0:00}:00 to {1:00}:00" -f $ActiveHoursStart, $ActiveHoursEnd)
} else {
  Invoke-Change ("Windows Update active hours {0:00}:00 to {1:00}:00 (no automatic restarts then)" -f $ActiveHoursStart, $ActiveHoursEnd) {
    if (-not (Test-Path $wuKey)) { New-Item -Path $wuKey -Force | Out-Null }
    Set-ItemProperty $wuKey -Name SmartActiveHoursState -Value 0 -Type DWord
    Set-ItemProperty $wuKey -Name ActiveHoursStart -Value $ActiveHoursStart -Type DWord
    Set-ItemProperty $wuKey -Name ActiveHoursEnd -Value $ActiveHoursEnd -Type DWord
  }
}

# ---------------------------------------------------------------- 5. boot task
$taskName = 'HomeCloud-WSL'
$taskArgs = "-d $Distro -u root --exec /bin/sleep infinity"
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
$wantLogon = if ($BootMode -eq 'S4U') { 'S4U' } else { 'Interactive' }
$taskOk = $false
if ($existing) {
  $act = $existing.Actions | Select-Object -First 1
  $taskOk = $act.Execute -like '*wsl.exe' -and $act.Arguments -eq $taskArgs -and
            [string]$existing.Principal.LogonType -eq $wantLogon -and $existing.State -ne 'Disabled'
}
if ($taskOk) {
  Write-Step OK "Scheduled task $taskName ($BootMode) keeps $Distro running"
} else {
  Invoke-Change "Scheduled task $taskName ($BootMode): start $Distro at $(if ($BootMode -eq 'S4U') {'boot'} else {'sign-in'}) and keep it running" {
    $user = "$env:USERDOMAIN\$env:USERNAME"
    $action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\wsl.exe" -Argument $taskArgs
    $trigger = if ($BootMode -eq 'S4U') { New-ScheduledTaskTrigger -AtStartup } else { New-ScheduledTaskTrigger -AtLogOn -User $user }
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType $wantLogon -RunLevel Limited
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
      -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
      -Description 'HomeCloud (ADR-0005): starts the WSL2 distro so systemd + Docker run, and keeps it alive.' -Force | Out-Null
  }
  if ($distros -contains $Distro) { $script:nextSteps.Add("Start-ScheduledTask $taskName    # or reboot") }
}

# ---------------------------------------------------------------- 6. winget packages
if ($SkipWinget) {
  Write-Step INFO 'Skipping winget installs (-SkipWinget)'
} elseif (-not (Get-Command winget.exe -ErrorAction SilentlyContinue)) {
  Write-Step WARN 'winget not found; install Tailscale and Node.js LTS by hand'
} else {
  foreach ($pkg in @(@{ Id = 'Tailscale.Tailscale'; Name = 'Tailscale' }, @{ Id = 'OpenJS.NodeJS.LTS'; Name = 'Node.js LTS (for hc-agent)' })) {
    if ((Invoke-Quiet 'winget.exe' @('list', '--id', $pkg.Id, '--exact', '--disable-interactivity')).Code -eq 0) {
      Write-Step OK "$($pkg.Name) is installed"
    } else {
      $id = $pkg.Id
      Invoke-Change "Install $($pkg.Name) with winget ($id)" {
        & winget.exe install --id $id --exact --source winget
        if ($LASTEXITCODE -ne 0) { throw "winget install $id failed ($LASTEXITCODE)" }
      }
    }
  }
}
$script:nextSteps.Add('Tailscale tray icon > log in > Preferences > "Run unattended"  (keeps the tailnet up when nobody is signed in)')

# Publish the Console (:443), the load balancer for services (:8443) and alarm push (:10443) to the tailnet only.
# Both stay on 127.0.0.1 locally; `tailscale serve` is the only way in from other devices.
$tsExe = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
if (-not (Test-Path $tsExe)) {
  Write-Step WARN 'Tailscale not installed yet; run this script again after logging in to publish the Console'
} else {
  $serve = (Invoke-Quiet $tsExe @('serve', 'status')).Out -join "`n"
  foreach ($pub in @(@{ Port = 443; Target = 'http://127.0.0.1:3000'; Name = 'Console' }, @{ Port = 8443; Target = 'http://127.0.0.1:8088'; Name = 'services (load balancer)' }, @{ Port = 10443; Target = 'http://127.0.0.1:2586'; Name = 'alarm push (ntfy)' })) {
    $suffix = if ($pub.Port -eq 443) { '' } else { ":$($pub.Port)" }
    if ($serve -match [regex]::Escape($pub.Target) -and ($pub.Port -eq 443 -or $serve -match ":$($pub.Port)")) {
      Write-Step OK "$($pub.Name) is published to the tailnet (https$suffix -> $($pub.Target))"
    } else {
      $port = $pub.Port; $target = $pub.Target
      Invoke-Change "Publish $($pub.Name) to the tailnet: tailscale serve --bg --https=$port $target" {
        $r = Invoke-Quiet $tsExe @('serve', '--bg', "--https=$port", $target)
        if ($r.Code -ne 0) { throw "tailscale serve --https=$port failed: $($r.Out -join ' ')" }
      }
    }
  }
}

# ---------------------------------------------------------------- 7. folders
$dataDir = Join-Path $env:ProgramData 'HomeCloud\logs'
if (Test-Path $dataDir) { Write-Step OK "$dataDir exists" }
else { Invoke-Change "Create $dataDir" { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null } }

# ---------------------------------------------------------------- 7b. hc-agent
# Reads the real hardware on Windows and pushes it to hc-api in WSL (ADR-0005). Runs from this repo folder.
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$npm = Join-Path $env:ProgramFiles 'nodejs\npm.cmd'
$agentDir = Join-Path $repo 'apps\hc-agent'
$agentToken = Join-Path $env:LOCALAPPDATA 'HomeCloud\agent.token'
$agentLog = Join-Path $dataDir 'hc-agent.log'
$agentArgs = "`"$agentDir\src\main.ts`" --token-file `"$agentToken`" --log-file `"$agentLog`""
$agentTask = 'HomeCloud-Agent'

if (-not (Test-Path $node)) {
  Write-Step WARN 'Node.js not found; hc-agent needs it (re-run without -SkipWinget)'
} else {
  if (Test-Path (Join-Path $repo 'node_modules\zod')) {
    Write-Step OK 'hc-agent dependencies are installed'
  } else {
    Invoke-Change 'Install hc-agent dependencies (npm ci, production only)' {
      Push-Location $repo
      try { & $npm ci --omit=dev --workspace '@homecloud/hc-agent' --no-audit --no-fund; if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' } }
      finally { Pop-Location }
    }
  }

  $existingAgent = Get-ScheduledTask -TaskName $agentTask -ErrorAction SilentlyContinue
  $agentOk = $false
  if ($existingAgent) {
    $a = $existingAgent.Actions | Select-Object -First 1
    $agentOk = $a.Execute -eq $node -and $a.Arguments -eq $agentArgs -and
               [string]$existingAgent.Principal.LogonType -eq $wantLogon -and $existingAgent.State -ne 'Disabled'
  }
  if ($agentOk) {
    Write-Step OK "Scheduled task $agentTask ($BootMode) runs hc-agent"
  } else {
    Invoke-Change "Scheduled task $agentTask ($BootMode): run hc-agent at $(if ($BootMode -eq 'S4U') {'boot'} else {'sign-in'}), restart it if it stops" {
      $user = "$env:USERDOMAIN\$env:USERNAME"
      $action = New-ScheduledTaskAction -Execute $node -Argument $agentArgs -WorkingDirectory $agentDir
      $trigger = if ($BootMode -eq 'S4U') { New-ScheduledTaskTrigger -AtStartup } else { New-ScheduledTaskTrigger -AtLogOn -User $user }
      $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType $wantLogon -RunLevel Limited
      $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
      Register-ScheduledTask -TaskName $agentTask -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
        -Description 'HomeCloud (ADR-0005): hc-agent reads the real hardware and reports it to hc-api in WSL.' -Force | Out-Null
    }
  }
  if (-not (Test-Path $agentToken)) {
    $script:nextSteps.Add('In WSL: cd ~/homecloud && ./scripts/setup-secrets.sh    # creates the hc-agent token')
  }
  $script:nextSteps.Add("Start-ScheduledTask $agentTask    # after the console stack is up (log: $agentLog)")
}

# ---------------------------------------------------------------- 8. report only
try {
  $fw = Get-NetFirewallProfile | Where-Object { -not $_.Enabled }
  if ($fw) { Write-Step WARN "Windows Firewall is OFF for: $($fw.Name -join ', '). Turn it on (Settings > Windows Security)." }
  else { Write-Step OK 'Windows Firewall is on for all profiles (inbound blocked by default)' }
} catch { Write-Step INFO 'Could not read the Windows Firewall status' }

if ($isAdmin) {
  $bde = (Invoke-Quiet 'manage-bde.exe' @('-status', 'C:')).Out -join "`n"
  if ($bde -match 'Protection On') { Write-Step OK 'C: is encrypted (Device encryption / BitLocker on)' }
  else { Write-Step INFO 'C: is not encrypted. If Settings > Privacy & security shows "Device encryption", consider turning it on.' }
}

# ---------------------------------------------------------------- summary
Write-Host ''
if ($DryRun) { Write-Host 'Dry run finished. Nothing was changed. Run again without -DryRun (as admin) to apply.' -ForegroundColor Cyan }
else { Write-Host "Done. $script:changes change(s) applied." -ForegroundColor Green }
if ($script:rebootNeeded) {
  Write-Host 'A REBOOT is needed to finish installing WSL. Reboot, then run this script again.' -ForegroundColor Yellow
}
if ($script:nextSteps.Count -gt 0) {
  Write-Host "`nNext steps (by hand):" -ForegroundColor White
  $script:nextSteps | ForEach-Object { Write-Host "  - $_" }
}
Write-Host "`nThen check everything with: .\scripts\windows\verify-host.ps1`n"
