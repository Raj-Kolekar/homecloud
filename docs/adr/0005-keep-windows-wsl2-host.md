# ADR-0005: Keep Windows 11 Home and run HomeCloud inside WSL2

- **Status:** Accepted
- **Date:** 2026-12-08
- **Phase:** 0 (affects all)
- **Supersedes:** ADR-0001 (wipe Windows → Ubuntu Server)
- **Amends:** ADR-0002 (capacity profile)

## Context
The owner wants to keep Windows on the laptop and accepts lower performance to avoid a reinstall. The laptop
has Windows 11 Home Single Language (build 26300), a hypervisor is already active (VBS), and WSL is not installed yet.

## Options considered
1. **Docker Desktop (WSL2 backend)**: easy GUI, but an extra ≈ 0.5–1 GB, its own VM and update cycle, and licence terms to watch.
2. **WSL2 Ubuntu 24.04 + Docker Engine installed inside it (no Docker Desktop)**: the same Linux Docker as the design, lighter, provisioned by
   the existing Ansible roles in local mode.
3. **Hyper-V VM**: not available on Home edition.

## Decision
Option 2.
- **WSL2** distro `Ubuntu-24.04` with `systemd=true` (`/etc/wsl.conf`). Docker Engine + Compose v2 inside it.
- **`.wslconfig`**: `memory=4.5GB`, `swap=2GB`, `networkingMode=mirrored`, `autoMemoryReclaim=gradual`,
  `sparseVhd=true`, `hostAddressLoopback=true` (written by `scripts/windows/setup-host.ps1`). The VM is kept alive by the boot task, not by an idle-timeout setting.
- **Keep-alive and boot:** the Task Scheduler task `HomeCloud-WSL` (S4U logon, so no stored password) runs `wsl -d Ubuntu-24.04 -u root --exec /bin/sleep infinity` at boot, which starts systemd + Docker and keeps the VM running. Fallback if boot-without-login
  doesn't work: Windows auto-sign-in + lock screen (a trade-off the owner must accept explicitly).
- **Power:** `powercfg` on AC and battery: never sleep, never hibernate, lid close = do nothing. Windows Update active hours set to the max window.
- **Network access:** **Tailscale for Windows** runs on the host in unattended mode. The Console listens on `127.0.0.1` inside WSL
  (mirrored mode makes it Windows' localhost) and is published to the tailnet with **`tailscale serve`** (HTTPS,
  MagicDNS name). Windows Firewall keeps blocking inbound traffic, and there are no port forwards.
- **Hardware data:** WSL2 only sees its own VM, so **hc-agent** (Node, on Windows, started by Task Scheduler) reports
  the real CPU/RAM/disk/battery/network (as built: `node:os` + PowerShell CIM/WMI in one long-lived session; no npm dependencies), GPU via `nvidia-smi.exe`, and SSD health via
  `Get-PhysicalDisk`. CPU temperature is not shown (Windows exposes it poorly; LibreHardwareMonitor was not added). Actions are allow-listed:
  power mode, reboot/shutdown. hc-agent pushes to hc-api on `127.0.0.1:3001` and long-polls for commands, with a shared token (it listens on nothing).
- **Setup as code:** `scripts/windows/setup-host.ps1` (idempotent, run as admin) for the Windows parts. Ansible (`local` mode inside
  WSL) for Ubuntu: roles `base` and `docker`. *Update 2026-12-15:* the unused bare-metal option (`host_profile=ubuntu` with
  the `power`, `firewall` and `tailscale` roles, ADR-0001) was removed, and the playbook refuses to run outside WSL. To go
  bare metal one day, restore them from git: `git log --diff-filter=D -- ansible/roles`.

## RAM budget (amends ADR-0002; 7.36 GB usable)
| Part | GB |
|---|---|
| Windows 11 + hc-agent (outside WSL) | ≈ 2.9 |
| WSL2 VM limit | 4.5 |
| ↳ Ubuntu + Docker | 0.4 |
| ↳ hc-api + Console + Traefik + socket proxy | 0.3 |
| ↳ Garage | 0.15 |
| ↳ Monitoring (VictoriaLogs, VictoriaMetrics, ntfy, Vector; alarms run inside hc-api) | 0.35 (caps add up to ~0.55) |
| ↳ **Workload limit (default)** | **2.5** |
| ↳ Buffer | 0.8 |

cAdvisor is dropped (per-container stats come from `docker stats` via hc-api). A 16 GB RAM upgrade lets the WSL limit go to ≈ 12 GB.

## Consequences
- **We lose** LUKS (Windows Home may offer "Device encryption". Turn it on if it's listed), UFW (replaced by Windows Firewall + Tailscale),
  logind lid handling (replaced by powercfg), and unattended-upgrades on the host (Windows Update + apt inside WSL).
- **Risk: Windows Update restarts.** After a restart, the boot task must bring WSL + Docker back. This is tested in Phase 0.
- **Risk: the WSL disk only grows.** `sparseVhd` + `docker system prune` (the Console's Clean up) keep it in check.
- Docker draws its own networks only from `172.18.0.0/15` (`default-address-pools`), so it never clashes with the LAN in mirrored mode. Docker networks, custom subnets, `internal` networks and iptables `DOCKER-USER` rules all live inside the WSL kernel, so the VPC
  design is unchanged. Checked in Phase 2.
- GPU workloads (Phase 8): NVIDIA's Windows driver + `nvidia-container-toolkit` in WSL.
- The Hardware page shows "Windows 11 + WSL2 (Ubuntu 24.04)" instead of "Ubuntu 24.04". The battery charge limit is an HP BIOS setting,
  shown read-only.
- If the owner later wipes Windows, ADR-0001 can be revived. Only Phase 0 changes.

## Incident note: localhost blocked after a reboot (2026-12-09)
After a restart (the battery ran flat), every container was healthy, but `127.0.0.1:3000/3001` timed out from Windows and WSL.
Cause: with mirrored networking, WSL delivers localhost traffic on the **`loopback0`** interface. Docker 28+ (1) drops traffic to
127.0.0.1-published ports unless it arrives on `lo` (raw PREROUTING), and (2) DNATs it straight to the container with source
127.0.0.1, so replies are lost. Fix: `hc-loopback-fix` (script + service + 1-minute timer, Ansible docker role) keeps two narrow
exceptions at the top of raw and nat PREROUTING, only for `-i loopback0 -d 127.0.0.1`. Traffic from the LAN still hits Docker's
protections. `verify-host.sh` checks the rules are on top.

## Update 2026-12-12: memory, as built
The budget table above is the plan. As built, the platform's `mem_limit`s add up to about 1.4 GB without the optional
Assistant: hc-netd (64 MB), hc-kms and hc-sqs (~180 MB), hc-updater and Vector were added after this ADR. hc-ai (Phase 9)
uses about 0.5 GB of real memory while a model is loaded, with a 3 GB cap (ADR-0010 updates). The 4.5 GB VM cap and the 2.5 GB workload default are unchanged.

## Update 2026-12-23: two host fixes, found live
- **`guiApplications=false`** in `.wslconfig`. HomeCloud opens no Linux windows, and WSLg's desktop helper (weston) crashed
  about every 105 s, writing a 139 MB dump each time. Cost: Linux apps with windows no longer open from WSL.
- **Docker waits for WSL's name server.** A container copies the host's name server when it starts. On some boots Docker
  was faster than WSL, which writes `/etc/resolv.conf`, so containers fell back to `127.0.0.1` and could not look up any
  internet name until their next restart: email, AWS and update calls failed for three days while every container looked
  healthy. `setup-host.ps1` installs `config/wsl/docker-wait-dns.conf` as a systemd drop-in: Docker waits up to 60 s for a
  `nameserver` line, then starts anyway (HomeCloud must also come up without internet). hc-api reports an
  "internet names" health item, so the Console and the 12-hourly sweep see it next time.
- Not a failure: `hc-updater` sits only on the internal network `hc-control`, where Docker does not forward lookups of
  internet names. It never needs one: Docker pulls the images for it.
