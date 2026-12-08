# HomeCloud v2: phase plans

How each phase gets built. The **why** is in [00-v2-plan.md](00-v2-plan.md), the decisions are in ADR-0004…0006, and the
**checklist with status** is in [../02-tasks.md](../02-tasks.md).

Every phase follows the same loop: **plan → build → demo → tick the boxes in `02-tasks.md`**. A phase is done only
when its demo works. Before each phase starts, we refine its plan here (this doc is detailed for Phases 0–1 and
outlined for the rest on purpose).

| Phase | Builds | UI design batch needed | RAM added (in WSL) |
|---|---|---|---|
| 0 | Windows host + WSL2 + Docker + Tailscale | none | 0.4 GB |
| 1 | hc-agent, hc-api, Console shell, Overview, Hardware, login | **Batch 1 ✅** (`design/console-batch1/`) | 0.2 GB |
| 2 | VPCs, subnets, security groups, CIDR/IPAM | Batch 2 (VPC/Subnets/SG part) | ~0 |
| 3 | Instances, services, Traefik, images | Batch 2 (Instances) + Batch 3 (Services) | 0.1 GB + workloads |
| 4 | Buckets (Garage), volumes | Batch 3 (Buckets) | 0.15 GB |
| 5 | Logs, metrics, alarms, audit log, Eco mode | Batch 3 (Logs) + Batch 4 (Metrics/Alarms/Audit) | 0.35 GB |
| 6 | Templates (stacks) + `hc` CLI | Batch 4 (Templates) | ~0 |
| 7 | Hybrid AWS: CFN stacks, costs, budgets | Batch 5 | ~0 |
| 8 | Extras, one at a time | as needed | varies |

> **Design tip:** ask Claude Design for the next batch *before* the phase that needs it. Tell it that the host is
> **Windows 11 + WSL2** (see "Design changes" in Phase 1) so the copy matches.

---

## Phase 0: Windows host ready

**Goal:** the laptop runs 24/7 on Windows, a WSL2 Ubuntu runs Docker, and you can reach it from your phone over Tailscale,
with nothing open to the internet or the LAN. **ADR:** 0005.

### What we build
| Piece | File | What it does |
|---|---|---|
| Windows setup script | `scripts/windows/setup-host.ps1` | Idempotent, run as admin. Enables WSL, writes `%UserProfile%\.wslconfig`, sets power options (AC: never sleep or hibernate, lid = do nothing), sets Windows Update active hours, creates the **HomeCloud-WSL** boot task (starts `Ubuntu-24.04` and keeps it running), installs Tailscale + Node.js LTS with `winget` if they're missing. `-DryRun` shows the changes first |
| Windows checks | `scripts/windows/verify-host.ps1` | PASS/FAIL list: WSL2 + distro present, `.wslconfig` values, power settings, boot task, Tailscale running, Windows Firewall profiles on, Device encryption status (info) |
| WSL config | `config/wsl/wsl.conf` → `/etc/wsl.conf` | `systemd=true`, sets the default user |
| Ansible (inside WSL) | `ansible/` | New `host_profile: wsl`. Runs `base` + `docker`. Skips `power`, `firewall`, `tailscale` (Windows handles those). Docker networks change from v1's `edge/app/data/obs` to `hc-platform` + `hc-obs` (internal) |
| WSL checks | `scripts/verify-host.sh` | Adapted: running in WSL2, systemd, Docker, Compose, the networks, no container port on `0.0.0.0` |
| Smoke stack | `stacks/smoke.yml` | Unchanged apart from the network name. Proves Docker → Windows localhost → tailnet |

### Where the repo lives
- You edit the repo on Windows (`C:\Users\…\Personal Project\homecloud`), the same as now.
- WSL keeps a **deploy copy** at `~/homecloud`: `git clone /mnt/c/Users/<you>/Desktop/Personal\ Project/homecloud ~/homecloud`, updated with `git pull`.
  Docker never bind-mounts from `/mnt/c` (slow). Once the GitHub remote exists, the deploy copy can pull from GitHub instead.

### Exit demo
1. `verify-host.ps1` and `verify-host.sh` are all PASS.
2. Smoke page at `http://127.0.0.1:8080` in a Windows browser.
3. `tailscale serve` → the smoke page opens on your **phone** at `https://<laptop>.<tailnet>.ts.net`.
4. **Reboot test:** restart Windows, don't log in, wait 5 min. The phone can open the page again. If it can't, apply the documented fallback (auto-sign-in + lock) and re-test.
5. Re-running Ansible reports `changed=0`.

### Risks to check in this phase
- Keep-alive: does the `HomeCloud-WSL` task (S4U) really keep the distro running with nobody signed in? (`wsl --list --running`)
- Mirrored networking + Docker: does `127.0.0.1:8080` inside WSL show up on Windows' localhost?
- Can WSL reach a service bound to Windows' `127.0.0.1`? hc-agent needs this in Phase 1. If not, set `hostAddressLoopback=true`.

---

## Phase 1: Console + Hardware

**Goal:** log in to the HomeCloud Console from your phone or PC and watch the laptop live. You can also do the safe hardware actions.
**Design:** `design/console-batch1/README.md` (tokens, components, screens and copy are final). **ADR:** 0004.

### What we build
```
apps/
  hc-agent/   Node on Windows: real hardware data + allow-listed actions   → pushes to 127.0.0.1:3001 (token); listens on nothing
  hc-api/     Node in Docker (WSL): auth, audit, host proxy, platform ops   → 127.0.0.1:3001 (internal)
  console/    React SPA built to static files, served by nginx with /api → hc-api   → 127.0.0.1:3000
packages/shared/  zod schemas + TS types shared by all three
stacks/console.yml  hc-api + console + docker-socket-proxy (Compose, pinned tags, mem_limits)
```
Published to your devices: `tailscale serve --bg --https=443 http://127.0.0.1:3000`.

### hc-agent (Windows)
- Snapshot (POSTed to hc-api every 2 s): OS + build, uptime, CPU (% per core, model, clock), RAM (Windows total/used + WSL VM usage),
  disks (C: used/free, size of the WSL `ext4.vhdx`), SSD health (`Get-PhysicalDisk`), battery (%, charging/on battery,
  minutes left), network (in/out rate, Tailscale IP), GPU (`nvidia-smi.exe --query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu`),
  CPU temperature only if LibreHardwareMonitor is present, power plan.
- Commands, long-polled from hc-api (`set-power-profile`, `reboot`, `shutdown`, `cancel-shutdown`), with the shared bearer token. Reboot/shutdown use a 60 s delay so they can be cancelled.
- Runs from the Task Scheduler at startup. Logs as JSON to `%ProgramData%\HomeCloud\logs`.

### hc-api (WSL, container)
- Fastify + zod. SQLite at `/data/hc.db` with migrations: `users`, `sessions`, `audit_log`, `settings`.
- **Auth:** `hc-api create-admin` CLI command → argon2 password; TOTP enrolment on first login; session cookie
  (`HttpOnly`, `Secure`, `SameSite=Strict`), 30 min idle timeout → the design's *session expired* modal.
- **Audit middleware:** every non-GET request → `audit_log(time, actor, action, resource, result, source)`.
- **Endpoints:** `/healthz` · `/v1/session` · `/v1/host` + `/v1/host/stream` (SSE every 2 s, cached from hc-agent) ·
  `/v1/host/actions/*` · `/v1/platform/health` (pings hc-api, and later Traefik/Garage/Victoria*) ·
  `/v1/platform/services/{name}/restart` · `/v1/cleanup` (preview + run: `docker image/container/builder prune`) ·
  `/v1/limits` (workload RAM/CPU limits, used from Phase 3) · `/v1/audit`.
- Docker only through **docker-socket-proxy** (allow: `CONTAINERS`, `IMAGES`, `NETWORKS`, `INFO`, `EVENTS`, `POST` for restart/prune).

### Console
1. Tailwind theme from the token table (dark default + light), focus ring. Inter + JetBrains Mono **self-hosted** (no Google Fonts call).
2. Primitives: StatusPill, RegionBadge, IdChip, ResourceMeter, Buttons, LearnPopover, Toast, ConfirmDialog, SlideOver, Skeleton,
   AreaChart/Sparkline, TimeRangePicker, CidrInput (built now, used in Phase 2).
3. Shell: sidebar, top bar (3 breakpoints), command palette, mobile drawer + bottom tabs, banners (error / warning / on-battery).
4. Pages: **Login**, **Overview**, **Hardware**, **Audit log** (simple table), placeholders for everything else.

**Overview in Phase 1:** the health strip, host CPU/RAM charts and recent activity are real. The Instances/Services/Buckets/Alarms/AWS cards
show the design's empty state with "Arrives in Phase N".

### Design changes to apply (Windows + v2 decisions)
| Design says | We build |
|---|---|
| "Ubuntu 24.04 · … " header, Kernel row | "Windows 11 + WSL2 (Ubuntu 24.04)", plus WSL kernel and Windows build |
| Lid "closed · ignored" | Lid action from the power plan ("do nothing") |
| RAM tile vs 7.4 GB | Two lines: Windows total RAM, and the WSL VM 4.5 GB with workloads / platform / free |
| Workload limit default 5.5 GB, slider to 6.6 | Default **2.5 GB**, slider 1–3.7 GB (the WSL limit minus the platform) |
| Battery charge-limit marker | Read-only "set in HP BIOS" |
| CPU profile Power saver / Balanced / Performance | Windows power plans (`powercfg /setactive`) |
| "Sign in with HomeCloud SSO · OIDC + PKCE" | "Sign in" (password + TOTP). SSO is a Phase 8 extra |
| Eco mode | Phase 1: switches to Power saver + pauses nothing else. Full behaviour in Phase 5 |
| OS updates "Schedule for 03:00" | Shows the Windows Update status only. Scheduling comes later |
| Overview AWS cards | Empty state until Phase 7 |

### Exit demo
1. From your phone: open the Tailscale URL → log in with password + TOTP.
2. Hardware tiles update every 2 s and match Task Manager within ±5 %.
3. Switch the power plan from the UI → Windows shows the new plan. The action appears in the Audit log.
4. Restart `hc-api` from "Restart a platform service" → the health strip goes amber, then green.
5. `curl` to `/v1/host` without a session → 401. `netstat` shows no HomeCloud port on anything but `127.0.0.1`.
6. Dark + light mode, desktop + phone widths look like the prototype.

---

## Phase 2: Networks (VPC, subnets, security groups)
- **hc-api resources:** `VPC {id, name, cidr, tags}`, `Subnet {id, vpcId, cidr, type: public|private|data}`, `SecurityGroup {rules[]}`.
- **IPAM:** CIDR parse/validate, reject overlaps with other VPCs and with **reserved** ranges (`172.17.0.0/16` Docker default,
  `100.64.0.0/10` Tailscale, the home LAN, `10.20.0.0/16` AWS). Suggest the next free /24.
- **Reconciler:** subnet → `docker network create --subnet <cidr> --gateway <.1>` with labels `hc.id=…`. `data` → `--internal`.
  Detects drift: a network removed outside HomeCloud → status *Drifted* → recreated.
- **Security groups:** rules become iptables `DOCKER-USER` chains. They're applied by a tiny privileged helper **hc-netd** (systemd service in
  WSL, local socket, accepts only rule sets from hc-api). hc-api itself never gets `NET_ADMIN`.
- **Console:** VPC list/detail with a CIDR map, subnet create, SG rules (Batch 2 design).
- **Demo:** create `home-vpc 10.10.0.0/16` + 3 subnets. A test container in `data` can't reach the internet. A 10.10.0.0/16 duplicate is rejected. An SG rule blocks a port.

## Phase 3: Compute (instances, services, load balancer)
- **Sizes:** `t.nano … t.medium` (+ `g.small` in Phase 8) → `--cpus/--memory`. The **quota check** refuses a launch that would pass the workload limit.
- **Images ("AMIs"):** a curated, pinned list (e.g. `nginx:1.27-alpine`, `ubuntu:24.04`, `postgres:17-alpine`) + custom images.
- **Instances:** launch, start, stop, reboot, terminate, labels `hc.*`, events tab (desired vs actual). Optional "Connect" web terminal (`docker exec` over WebSocket, admin only, audited).
- **Services:** desired count, health check, self-heal, rolling update (one copy at a time), rollback.
- **Traefik v3** (Docker provider, labels): `svc-web.home.internal` (via `tailscale serve` path or a local DNS name).
- **Demo:** launch `web-1` t.micro. Kill its container → back within 10 s. Scale `svc-web` 1 → 3 behind Traefik. A launch over the limit is refused with a clear message.

## Phase 4: Storage (buckets, volumes)
- **Garage** single node (re-check the project status first), admin API from hc-api, one access key per bucket owner.
- Buckets: create/delete, quota, objects browser, upload with progress, presigned links (choose expiry). The `aws s3 --endpoint-url` helper card.
- **Volumes:** Docker named volumes. Size limit is a **soft quota** (hc-api measures and alerts) because ext4 inside WSL can't enforce per-volume limits.
- **Demo:** create `photos` (5 GB quota), upload in the UI, list with the `aws` CLI, share a presigned link to your phone.

## Phase 5: Monitoring (our CloudWatch)
- VictoriaMetrics (scrapes hc-agent `/metrics` + hc-api's `docker stats` exporter), VictoriaLogs (Fluent Bit tails `/var/lib/docker/containers`,
  labels via `hc.*`), vmalert (rules written by hc-api), ntfy (phone push over Tailscale).
- Console: Logs (query, histogram, live tail), Metrics explorer + dashboards, Alarms (create with preview), Audit log (full).
- Eco mode full behaviour (scrape 15 s → 60 s, pause retention jobs, stop `hc-labs-*`).
- **Demo:** search logs of `svc-web`. Stop a copy → the "svc-web unhealthy" alarm hits your phone → Restart from the alarm → OK.

## Phase 6: Templates + CLI (our CloudFormation)
- YAML parser with `!Ref`, `!GetAtt`, `!Sub`; dependency graph; **change set** preview; events; rollback on failure; delete in reverse order.
- `hc` CLI with API keys (create/revoke in Settings): `hc stack deploy|list|delete`, `hc instance ls`, …
- **Demo:** `hc stack deploy web-demo -f templates/web-demo.yaml` builds VPC + subnet + service + bucket. `delete` removes all of it.

## Phase 7: Hybrid AWS
- `aws/cfn/` templates (ADR-0006), validated by `cfn-lint` in CI. hc-api AWS module (CloudFormation, EC2, Budgets, Cost Explorer once a day).
- Tailscale auth key for burst EC2 stored in **SSM Parameter Store (SecureString)**, read by the instance role at boot (never in user data).
- Auto-stop at 23:00 from hc-api **and** an EventBridge Scheduler rule inside AWS, so it stops even if the laptop is off.
- **Demo:** Start `hc-burst` from the Console → it appears as `burst-1` (ap-south-1) → ping it from a home instance → Stop → the cost shows on the Costs page.
- 👤 **Do now, not in Phase 7:** turn on root MFA and create one $10 budget alert by hand in the AWS console.

## Phase 8: Extras (pick one at a time)
Functions (Lambda-lite) · Queues (NATS / Valkey streams) · K3s (EKS-lite) · Local AI on the GTX 1650 Ti (Ollama, small models, `g.small`) ·
Public app via Cloudflare Tunnel · "What would this cost on AWS" · Backups to `hc-backup` · Keycloak SSO · **SnapVault** deployed with a template.
