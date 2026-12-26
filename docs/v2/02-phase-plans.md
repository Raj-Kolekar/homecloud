# HomeCloud v2: phase plans

> **Plan vs. built:** these plans were written before each phase was built. The tables were updated where the build
> differed (marked), but [../02-tasks.md](../02-tasks.md) and the ADRs are the record of what exists. Phase 8.3 (photos,
> versioning), Phase 9 (the Assistant) and Phase 10 (users, DNS records, Auto Scaling, log archive, alarm email) are
> described in 02-tasks.md, [ADR-0010](../adr/0010-local-llm-assistant.md), ADR-0011 and ADR-0012. The 12-hourly health
> check (2026-12-14) is in [the runbook](../runbooks/health-sweep.md).

How each phase gets built. The **why** is in [00-v2-plan.md](00-v2-plan.md), the decisions are in ADR-0004…0012, and the
**checklist with status** is in [../02-tasks.md](../02-tasks.md).

Every phase follows the same loop: **plan → build → demo → tick the boxes in `02-tasks.md`**. A phase is done only
when its demo works. Before each phase starts, we refine its plan here (this doc is detailed for Phases 0–1 and
outlined for the rest on purpose).

| Phase | Builds | UI design batch needed | RAM added (in WSL) |
|---|---|---|---|
| 0 | Windows host + WSL2 + Docker + Tailscale | none | 0.4 GB |
| 1 | hc-agent, hc-api, Console shell, Overview, Hardware, login | **Batch 1 ✅** (`design/console-batch1/`) | 0.2 GB |
| 2 | VPCs, subnets, security groups, CIDR/IPAM | Batch 2 (VPC/Subnets/SG part) | 64 MB (hc-netd) |
| 3 | Instances, services, Traefik, images | Batch 2 (Instances) + Batch 3 (Services) | 0.1 GB + workloads |
| 4 | Buckets (Garage), volumes | Batch 3 (Buckets) | 0.15 GB |
| 5 | Logs, metrics, alarms, audit log, Eco mode | Batch 3 (Logs) + Batch 4 (Metrics/Alarms/Audit) | 0.35 GB |
| 6 | App services (KMS, Parameter Store, Secrets, SQS, SNS, AppConfig) + templates (stacks) + `hc` CLI | Batch 4 (Templates) | ~0.18 GB (hc-kms + hc-sqs) |
| 7 | Hybrid AWS: CFN stacks, costs, budgets | Batch 5 | ~0 |
| 8 | Extras: 8.1 backups · 8.2 updates · 8.3 photos + versioning | as needed | ~0 (inside hc-api / hc-updater) |
| 9 | AI Assistant: hc-ai (Ollama on the GPU), RAG over the docs | none | about 0.5 GB of real memory while a model is loaded, capped at 3 GB (ADR-0010) |
| 10 | Users and roles, DNS records, Auto Scaling groups, log archive, alarm email | none | ~0 (inside hc-api) |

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
| WSL config | `config/wsl/wsl.conf` → `/etc/wsl.conf` | `systemd=true`; no default user set; Windows PATH not appended |
| Ansible (inside WSL) | `ansible/` | New `host_profile: wsl`. Runs `base` + `docker`. Skips `power`, `firewall`, `tailscale` (Windows handles those; removed 2026-12-15). Docker networks change from v1's `edge/app/data/obs` to `hc-platform` + `hc-obs` (internal) |
| WSL checks | `scripts/verify-host.sh` | Adapted: running in WSL2, systemd, Docker, Compose, the networks, no container port on `0.0.0.0` |
| Smoke stack (retired 2026-12-12: the Console proves the same path) | `stacks/smoke.yml` | Unchanged apart from the network name. Proves Docker → Windows localhost → tailnet |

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
- Snapshot (POSTed to hc-api every 2 s while the Console is open, every 10 s otherwise): OS + build, uptime, CPU (% per core, model, clock), RAM (Windows total/used + WSL VM usage),
  disks (C: used/free, size of the WSL `ext4.vhdx`), SSD health (`Get-PhysicalDisk`), battery (%, charging/on battery,
  minutes left), network (in/out rate, Tailscale IP), GPU (`nvidia-smi.exe --query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu`),
  power mode (CPU temperature is not collected).
- Commands, long-polled from hc-api (`set-power-profile`, `reboot`, `shutdown`, `cancel-shutdown`), with the shared bearer token. Reboot/shutdown use a 60 s delay so they can be cancelled.
- Runs from the Task Scheduler at startup. Logs as JSON to `%ProgramData%\HomeCloud\logs`.

### hc-api (WSL, container)
- Fastify + zod. SQLite at `/data/hc.db` with migrations: `users`, `sessions`, `audit_log`, `settings`.
- **Auth:** `hc-api create-admin` CLI command → scrypt password (built with Node's own crypto instead of argon2: no native module); TOTP enrolment on first login; session cookie
  (`HttpOnly`, `Secure`, `SameSite=Strict`), 30 min idle timeout → the design's *session expired* modal.
- **Audit middleware:** every non-GET request → `audit_log(time, actor, action, resource, result, source)`.
- **Endpoints:** `/healthz` · `/v1/session` · `/v1/host` + `/v1/host/stream` (SSE every 2 s, cached from hc-agent) ·
  `/v1/host/actions/*` · `/v1/platform/health` (pings hc-api, and later Traefik/Garage/Victoria*) ·
  `/v1/platform/services/{name}/restart` · `/v1/cleanup` (preview + run: `docker image/builder prune`; never containers since 2026-12-17) ·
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
| Workload limit default 5.5 GB, slider to 6.6 | Default **2.5 GB**, slider from 1 GB to the WSL VM's RAM minus 0.6 GB (≈ 3.8 GB) |
| Battery charge-limit marker | Read-only "set in HP BIOS" |
| CPU profile Power saver / Balanced / Performance | Windows power plans (`powercfg /setactive`) |
| "Sign in with HomeCloud SSO · OIDC + PKCE" | "Sign in" (password + TOTP). SSO is a Phase 8 extra |
| Eco mode | Switches Windows to Power saver and pauses nothing else (the "full" eco mode was skipped, see Phase 5) |
| OS updates "Schedule for 03:00" | Not built: Windows Update looks after the OS. The Updates page (Phase 8.2) is for HomeCloud itself |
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

**Goal:** create VPCs, subnets and security groups from the Console, and see them really isolate traffic.
**Read first:** [`docs/explainers/HomeCloud-Networking-Basics.pdf`](../explainers/HomeCloud-Networking-Basics.pdf).

### The one design problem
Docker keeps **every network fully separate**, but in AWS **subnets in the same VPC can reach each other** (the "local"
route), limited only by security groups. And Docker's `--internal` networks have no gateway at all, so a database
in such a network couldn't be reached from the API subnet. So we don't rely on Docker's defaults alone:

| Behaviour we want (AWS) | How HomeCloud gets it |
|---|---|
| Subnet = a block of the VPC | One Docker bridge network per subnet, created with exactly that CIDR, gateway `.1`, bridge name `hc-<id>` |
| Subnets of one VPC reach each other | **hc-netd** adds `ACCEPT` rules between the VPC's bridges (in our chain, jumped from `DOCKER-USER`) |
| Different VPCs can't talk | Subnet bridges use `gateway_mode_ipv4=nat-unprotected` (Docker 28's own guard would also block same-VPC traffic), so hc-netd's `HC-VPC` rule 5 drops any new connection from outside the VPC. `HC-NAT` keeps real source addresses inside a VPC |
| `public` subnet | Normal bridge; the only way in from outside is Traefik (Phase 3) |
| `private` subnet | Normal bridge: outbound internet OK, nothing published |
| `data` (isolated) subnet | Normal bridge **plus** an hc-netd rule: anything leaving the VPC CIDR is dropped. It can still reach its own VPC |
| Security group | Attached to **subnets** (not single instances). hc-netd renders one `HC-SG-<subnet>` chain per subnet, combining its groups: new connections coming in from other bridges are checked (allow listed protocol/ports from a CIDR or another SG, drop the rest); replies allowed (stateful, `conntrack`). Traffic between containers in the same subnet is not filtered |

### What we build
| Piece | Where | Job |
|---|---|---|
| **IPAM** | `packages/shared/src/ipam.ts` (shared with the Console) | Parse/validate CIDRs, check "inside VPC" and overlaps, reserved ranges, next free /24, gateway + usable counts |
| **Data model** | hc-api migration 2 | `vpcs`, `subnets`, `security_groups`, `sg_rules` with AWS-style IDs (`vpc-…`, `subnet-…`, `sg-…`) and tags |
| **API** | `/v1/vpcs`, `/v1/subnets`, `/v1/security-groups` | CRUD + validation errors in plain words (e.g. "overlaps home-vpc 10.10.0.0/16") + audit |
| **Network reconciler** | hc-api, every 5 s | Make Docker networks match the subnets; mark *Drifted* and repair if a network is changed or deleted outside HomeCloud |
| **hc-netd** | new container, `network_mode: host`, only `NET_ADMIN` + `NET_RAW` | **Pulls** the desired rule set from hc-api (token, like hc-agent; a long poll answered when the rules change, since 2026-12-16) and applies it atomically with `iptables-restore` into `HC-VPC` / `HC-SG-*` chains. hc-api itself never gets `NET_ADMIN` |
| **Reachability check** | hc-api + Console | Runs a tiny throwaway probe container in a subnet and tests "internet?", "other subnet?", "port X on Y?". Our version of the AWS *Reachability Analyzer*, and the Phase 2 demo |
| **Console** | VPCs, Subnets, Security groups pages | VPC list + detail with a **CIDR map**, create forms with live CIDR validation (`CidrInput`), subnet type explainer, SG rule editor, reachability panel |

### Reserved ranges (IPAM refuses these)
`127.0.0.0/8` loopback · `172.17.0.0/16` Docker default · `172.18.0.0/15` HomeCloud's Docker pool · `100.64.0.0/10` Tailscale ·
home LAN (`HC_RESERVED_CIDRS`, default `192.168.1.0/24`) · `10.20.0.0/16` the AWS VPC (Phase 7).
VPCs: `/16` to `/24`, inside a private range (10/8, 172.16/12, 192.168/16). Subnets: `/16` to `/28`, inside their VPC, aligned
(`10.10.1.5/24` → "did you mean `10.10.1.0/24`?"), no overlap with siblings.

### Exit demo
1. Create `home-vpc 10.10.0.0/16`, then subnets `public 10.10.1.0/24`, `private 10.10.2.0/24`, `data 10.10.3.0/24`.
2. A second VPC `10.10.0.0/16` is refused with "overlaps home-vpc"; `10.10.1.5/24` gets "did you mean 10.10.1.0/24?".
3. Reachability: from `private` → internet ✓ · from `data` → internet ✗ · from `private` → `data` ✓.
4. Security group on `data` allowing TCP 5432 only from `private`: probe from `private` :5432 ✓, from `public` :5432 ✗.
5. Delete the Docker network by hand (`docker network rm`) → the Console shows *Drifted* → it's repaired within 10 s, and both events are audited.

### Design
Claude Design Batch 2 (VPCs / Subnets / Security groups) is optional: the pages use the Batch 1 components and the
palette v2 tokens. A ready-made prompt is in [03-claude-design-batch2-prompt.md](03-claude-design-batch2-prompt.md).

## Phase 3: Compute (instances, services, load balancer)
- **Sizes:** `t.nano … t.medium` (+ `g.small`, added in Phase 6) → `--cpus/--memory`. The **quota check** refuses a launch that would pass the workload limit.
- **Images ("AMIs"):** a curated, pinned list (e.g. `nginx:1.27-alpine`, `ubuntu:24.04`, `postgres:17-alpine`) + custom images.
- **Instances:** launch, start, stop, reboot, terminate, labels `hc.*`, events tab (desired vs actual). (A "Connect" web terminal was planned and not built.)
- **Services:** desired count, health check, self-heal, rolling update (one copy at a time), rollback.
- **Traefik v3** (built with the file provider, not Docker labels): `/svc/<name>/` on the load balancer, and `<name>.home.internal` inside the subnet.
- **Demo:** launch `web-1` t.micro. Kill its container → back within 10 s. Scale `svc-web` 1 → 3 behind Traefik. A launch over the limit is refused with a clear message.

### Phase 3 design (detailed 2026-12-09)
| Piece | How it's built |
|---|---|
| Sizes | `packages/shared`: t.nano 0.25 CPU/128 MB · t.micro 0.5/256 · t.small 1/512 · t.medium 2/1024 → `NanoCpus`, `Memory` (= `MemorySwap`, no swap) |
| Quota | Σ memory and CPU of everything that should run (instances wanted running + service copies) must fit the workload limit (Hardware page). Refused with numbers: "needs 256 MB, 128 MB of 2.5 GB free" |
| Images | Curated pinned catalog (`nginx:1.27-alpine`, `traefik/whoami:v1.10.3`, `redis:7.4-alpine`, `busybox:1.37`, `ubuntu:24.04`) with port + default command; custom `repo:tag` allowed (explicit tag, never `latest`). Pulled on first use. Added in Phase 6: `postgres:17.6-alpine`, `ollama/ollama:0.13.0` (GPU) and a GPU check |
| Instance | Container `hc-<i-id>` on its subnet's network, labels `hc.kind=instance hc.id hc.subnet hc.vpc`, aliases `<name>` and `<name>.home.internal`. No published ports, `no-new-privileges`, `NET_RAW` dropped, pids 256, logs capped 2×5 MB. Desired state `running/stopped/terminated` |
| Reconciler | Every 3 s while something is changing, every 12 s when all is settled (and right after a change): start/recreate what should run, stop what shouldn't, remove terminated. Every fix is an audited event ("Restarted: container had exited (code 137)"). **Crash-loop guard:** 5 restarts in 5 min → `failed`, no more retries until you press Start |
| Service | N copies (`hc.kind=task`, `hc.service`, `hc.rev`) of one revision (image + size). Alias `<name>` in its subnet (Docker DNS round-robin). Replace exited copies; replace a copy the load balancer has seen DOWN for 30 s. Guard: 10 replacements in 5 min → `failed` |
| Rolling update | New revision: start one new copy (surge +1 if the quota allows, else stop one old first), wait until healthy, remove one old, repeat. Rollback = deploy the previous revision again |
| Load balancer | `hc-lb` = Traefik v3.6.25 (read-only, non-root, 96 MB). File provider: hc-api writes `/lb/dynamic.yml` into a shared volume; no Docker socket for Traefik. Router per service on a **public** subnet: `Host(<name>.home.internal) \|\| PathPrefix(/svc/<name>)`, HTTP health check. The reconciler connects `hc-lb` to public subnets that have services. Published on `127.0.0.1:8088`; the phone gets it via `tailscale serve --https=8443` |
| LB health API | Traefik's API on an internal entrypoint, allowed only from HomeCloud's Docker pool (`ipAllowList`), so workloads in subnets can't read it. hc-api reads server UP/DOWN from it |
| DNS (lite) | Docker network aliases inside a subnet + a Console page listing `<name>.home.internal` records. Names answer only inside the target's subnet (honest limit). Phase 10 added Alias, CNAME and A records |
| Console | Instances (launch wizard with image and size cards + quota meter, detail with actions, events, logs tail), Services (copies with health, scale slider, deploy, rollback, URL), Images, DNS. Overview cards wired up |
| Skipped for now | "Connect" web terminal (needs `EXEC` on the Docker guard; revisit with an ADR) |

**Exit demo:** (1) launch `web-1` (nginx, t.micro, private) → running with an IP; (2) `docker kill` it → back within 10 s, event in the audit log;
(3) service `web` (whoami, t.nano, public) 1 → 3 copies; refreshing `http://127.0.0.1:8088/svc/web/` shows 3 different hostnames;
(4) deploy a new revision → rolls one copy at a time with no failed request; rollback works; (5) a launch over the limit is refused with a clear message.

## Phase 4: Storage (buckets, volumes)
- **Garage** single node (re-check the project status first), admin API from hc-api, one access key per bucket owner.
- Buckets: create/delete, quota, objects browser, upload with progress, share links (choose expiry). The `aws s3 --endpoint-url` helper card.
- **Volumes:** Docker named volumes. Size limit is a **soft quota** (hc-api measures and alerts) because ext4 inside WSL can't enforce per-volume limits.
- **Demo:** create `photos` (5 GB quota), upload in the UI, list with the `aws` CLI, share a presigned link to your phone.

### Phase 4 design (detailed 2026-12-10)
| Piece | How it's built |
|---|---|
| S3 server | **Garage v2.1.0**, single node (`replication_factor = 1`), data + metadata in Docker volumes. S3 API on `127.0.0.1:3900` (for the `aws` CLI on Windows), admin API only inside `hc-platform`. RPC secret + admin token in `secrets/hc.env` (`setup-secrets.sh` adds missing keys). hc-api assigns the one-node layout on first start |
| Buckets | hc-api → Garage admin API (create with a global name, quota = max size, delete only when empty). The object browser, upload and download go through hc-api with its own key; SigV4 signing in `node:crypto` (no SDK) |
| Access keys | Per bucket: "Create access key" (secret shown once), list, delete. For the `aws s3 --endpoint-url http://127.0.0.1:3900` card |
| Share links | Instead of S3 presigned URLs (they break behind `tailscale serve`'s Host rewrite): hc-api share tokens (random, expiry 1 h / 1 day / 7 days, revocable), served at `/share/<token>` through the Console's address, so the phone needs nothing new |
| Upload | Browser → hc-api (streamed, up to 1 GB, real progress bar) → Garage |
| Volumes | Docker named volumes `hc-vol-<id>` (Docker guard gains `VOLUMES`). Attach to a **stopped** instance at a path (e.g. `/data`); the next start mounts it. Size limit is a **soft quota**: measured every 60 s (`/system/df`), over-quota shown + alarm (Phase 5). Delete only when detached |
| Skipped | Postgres image (needs one-time secret handling). *Added later: `postgres:17.6-alpine` is in the catalog, its password from a secret* |

**Exit demo:** create bucket `photos` (5 GB quota) → upload from the Console → list it with `aws s3 ls` on Windows → share link opens on the phone;
create volume `data` (1 GB) → attach to a stopped busybox instance at `/data` → write a file → terminate + relaunch with the volume → the file is still there.

## Phase 5: Monitoring (our CloudWatch)
- *Outline written before the build; the table below is what was built (Vector instead of Fluent Bit, alarms evaluated by
  hc-api instead of vmalert).* VictoriaMetrics, VictoriaLogs, a log shipper, alarm rules, ntfy (phone push over Tailscale).
- Console: Logs (query, histogram, live tail), Metrics explorer + dashboards, Alarms (create with preview), Audit log (full).
- Eco mode: only the container stats interval drops, 15 s → 60 s on battery (pausing jobs and `hc-labs-*` was skipped).
- **Demo:** search logs of `svc-web`. Stop a copy → the "svc-web unhealthy" alarm hits your phone → Restart from the alarm → OK.

### Phase 5 design (detailed 2026-12-10)
| Piece | How it's built |
|---|---|
| Metrics store | **VictoriaMetrics v1.130.0** (30 days). Scrapes hc-api `/v1/agent/metrics` every 15 s; the bearer token comes from `hc.env` via VM's `%{ENV}` placeholders |
| Metrics source | hc-api `/metrics`: host (from hc-agent), per-container CPU/RAM (`docker stats`, every 15 s, 60 s on battery = eco mode), instance up, service healthy vs wanted copies, volume used, bucket size. No cAdvisor (ADR-0005) |
| Logs | **Vector 0.51** reads container logs through the Docker guard (`docker_logs`, labels included) → **VictoriaLogs v1.40.0** (7 days). hc-api proxies LogsQL; the Console never talks to it directly |
| Alarms | **hc-api evaluates them itself** every 30 s (MetricsQL instant query, threshold, "for N minutes", OK / ALARM / NO DATA) instead of vmalert + Alertmanager: two fewer containers, same result. Presets: service unhealthy, instance down, RAM high, disk high, battery low, volume/bucket over quota; or any metric |
| Phone push | **ntfy v2.15.0** on `127.0.0.1:2586`, `tailscale serve --https=10443`. Unguessable topic, shown in Settings. Each push has a "Open in Console" button |
| Console | Logs (resource picker, LogsQL, time range, histogram, live tail), Metrics (explorer + host/services dashboard), Alarms (create with a preview chart and threshold line), Audit log (filters, load older), bell = active alarms |
| Skipped | Full eco-mode set (pausing retention jobs, `hc-labs-*`): only the stats interval drops on battery |

**Exit demo:** search the logs of service `web`; set an alarm "web healthy copies < 3 for 1 min"; kill/stop copies → ALARM → push on the phone → open → recover → OK.

## Phase 6: App services + Templates + CLI (our Parameter Store, Secrets Manager, KMS, SQS, SNS, AppConfig, CloudFormation)
Folded in on 2026-12-10 (owner's choice). Decisions: [ADR-0007](../adr/0007-app-services-in-phase-6.md). Two parts, each ends demoable.

### Part A: app services
| Piece | How it's built |
|---|---|
| KMS | `local-kms` container (internal only, keys in a volume). Console: keys (create, alias, enable/disable, schedule deletion 7 days). hc-api uses envelope encryption: a data key per value, AES-256-GCM |
| Parameter Store | hc-api: paths (`/web/db-url`), String / StringList / SecureString (KMS), versions + history, "by path" listing |
| Secrets Manager | hc-api: JSON values, versions AWSCURRENT / AWSPREVIOUS, "generate a password", manual rotate; reveal is explicit and audited |
| Use in workloads | env vars `ssm:/path` and `secret:name#key` on instances/services, resolved when a container is created; a changed value reaches only new containers (copies started later, a relaunched instance) |
| SQS | ElasticMQ native on `127.0.0.1:9324` (`aws sqs` works). Console: queues (standard / FIFO), send, receive/peek, visibility timeout, dead-letter queue, depth metric for alarms |
| SNS | hc-api topics; subscriptions: phone (ntfy), SQS queue, HTTP URL. Alarms can notify a topic |
| AppConfig | hc-api applications → environments → configuration profiles (JSON or feature flags), versions, deployments (all at once / 25 % steps), rollback |
| VPC endpoints | Per VPC toggle: hc-lb joins its subnets and serves `ssm. secretsmanager. sqs. sns. appconfig .home.internal`, so data subnets use them without internet |
| Access keys (IAM-lite) | Settings → API keys, scoped per service, SigV4 verified by hc-api. Used by the `hc` CLI and the common `aws ssm` / `aws secretsmanager` calls |

**Demo A:** put `/web/greeting` and secret `db-password`; an instance in a **data** subnet reads both through the endpoint (no internet);
`aws sqs send-message` from Windows → receive it in the Console; an SNS topic fans out to the phone and a queue; flip an AppConfig flag →
the app sees it within its poll time; an alarm on queue depth.

### Part B: templates + CLI
- YAML parser with `!Ref`, `!GetAtt`, `!Sub`; dependency graph; **change set** preview; events; rollback on failure; delete in reverse order.
- Resource types for everything so far, including Part A (`HC::SSM::Parameter`, `HC::SecretsManager::Secret`, `HC::SQS::Queue`, `HC::SNS::Topic`, `HC::AppConfig::*`).
- `hc` CLI with the API keys from Part A: `hc stack deploy|list|delete`, `hc instance ls`, `hc ssm get`, …
- **Demo B:** `hc stack deploy web-demo -f templates/web-demo.yaml` builds VPC + subnet + service + bucket + queue + secret. `delete` removes all of it.

## Phase 7: Hybrid AWS
Decisions: [ADR-0006](../adr/0006-hybrid-aws-cloudformation.md) (owner, 2026-12-10: **personal account only**, a **scoped IAM user key**).

### Pieces
| Piece | What it does |
|---|---|
| `aws/cfn/hc-guardrails.yaml` | Deployed **once by the owner** in the AWS console: $10 budget (50/80/100 % actual + 100 % forecast e-mails), IAM user `homecloud`, and the CloudFormation execution role `hc-cfn-exec`. |
| `aws/cfn/hc-network.yaml` | VPC `10.20.0.0/16`, public `10.20.1.0/24`, private `10.20.2.0/24`, IGW, routes. No NAT Gateway. Exports for the other stacks. |
| `aws/cfn/hc-backup.yaml` | S3 bucket: versioning, block public access, TLS only, SSE, lifecycle (Glacier IR after 30 days, old versions gone after 90). `DeletionPolicy: Retain`. |
| `aws/cfn/hc-burst.yaml` | One EC2 (spot by default, stops instead of terminating), IMDSv2, SG with **no inbound**, role that may read only `/homecloud/tailscale-authkey`; user data joins the tailnet as `burst-1` and advertises `10.20.0.0/16`. EventBridge Scheduler stops it at 23:00 (Asia/Kolkata) even when the laptop is off. |
| `aws/cfn/hc-labs-lambda.yaml` | Example lab: one Lambda function, create → try → delete. |
| hc-api `src/aws/` | AWS SDK v3 behind a small interface (fake in tests). Account guard, stacks (change sets, events, delete), burst start/stop + 23:00 auto-stop, Tailscale key → SSM, costs once a day. |
| Console | **AWS** page (connection, stacks, burst) and **Costs** page (month to date, forecast, budget, by service, by day); Overview cards; `burst-1` in the instance list under ap-south-1. |

### Least privilege
- `homecloud` user: CloudFormation only on stacks named `hc-*` (plus read/validate), `iam:PassRole` for `hc-cfn-exec` only,
  EC2 describe + start/stop **only for instances tagged `project=homecloud`**, `ssm:PutParameter` only for
  `/homecloud/*`, budgets view, Cost Explorer reads, `sts:GetCallerIdentity`. It can't create anything outside a stack.
- `hc-cfn-exec` (assumed by CloudFormation): the services the templates use (EC2/VPC, S3, IAM roles under `/homecloud/`,
  SSM, Scheduler, Lambda, Logs). Nothing else.
- **Account guard**: hc-api reads `HC_AWS_ACCOUNT_ID`; if the key belongs to another account, every AWS call is refused.
- Keys live in `secrets/aws.env` (gitignored), written by `scripts/aws-credentials.sh` with hidden input.

### Cost rules
No NAT Gateway, no idle public IPv4 (burst only while running), no always-on ALB. Burst auto-stops at 23:00 twice over.
Cost Explorer is read at most once a day (each request costs $0.01); "Refresh now" at most once an hour.

### Demo
Deploy `hc-network` → set the Tailscale key → deploy `hc-burst` → **Start** → `burst-1` (ap-south-1) appears →
ping it from a home instance → **Stop** → the cost shows on the Costs page next day.

## Phase 8: Extras (pick one at a time)
Built: Backups to `hc-backup` (8.1) · Updates (8.2) · Photos (8.3) · Queues (in Phase 6, ElasticMQ) · Local AI on the GTX 1650 Ti (`g.small` in Phase 6, the Assistant in Phase 9).
Not built: Functions (Lambda-lite) · K3s (EKS-lite) · Public app via Cloudflare Tunnel · "What would this cost on AWS" · Keycloak SSO · **SnapVault** deployed with a template.

### 8.1 Backups to `hc-backup` (owner's first pick, 2026-12-10)
| What | How |
|---|---|
| hc-api database | `VACUUM INTO` a consistent copy, every night |
| KMS keys (`hc-kms`) | tar of its `/data` through the Docker API (without them, encrypted values can never be read again) |
| Volumes you tick | tar through a short-lived, read-only helper container |
| Buckets you tick | incremental: each object stored once, by a keyed hash of its content |

- **Encrypted before it leaves the laptop**: AES-256-GCM with a key from **your backup passphrase** (scrypt). The passphrase
  is never stored; hc-api keeps the derived key KMS-sealed so the nightly run needs no one. A new laptop restores with the
  passphrase alone. Object names and the manifest are encrypted too; only `run.json` (time, sizes, KDF salt) is plain.
- Layout in the bucket: `homecloud/runs/<run>/{run.json, manifest.enc, db.enc, kms.enc, volumes/<id>.enc}` and
  `homecloud/objects/<hmac>.enc`. Keep the last 30 runs (older ones pruned; S3 versioning keeps deletes 90 days).
- **Every night at 02:00** (India time), one retry an hour later, phone push and audit entry if it fails,
  `hc_backup_last_success_timestamp` for alarms.
- **Restore drill** (Console button): downloads a run, decrypts and checks the hash of the database, KMS keys and volumes
  and of up to 25 random bucket objects, opens the database read-only (`integrity_check`), and deletes the copy. Proves the backup works without touching live data.
- **Real restore** is a CLI command the owner runs (`node src/cli.ts backup-restore --run <id>`): it writes the decrypted
  files to `/data/restore/<run>/` and prints the exact swap steps. HomeCloud never overwrites live data by itself.
- Needs Phase 7: `hc-backup` deployed, and `hc-guardrails` updated (the homecloud user gets S3 access to `hc-backup-*` only).

### 8.2 Updates from the Console (owner request, 2026-12-10) · [ADR-0009](../adr/0009-self-update-from-ci-images.md)
CI publishes images + a deploy bundle to ghcr.io after the tests pass. `hc-updater` (new) pulls a version, snapshots the
database, swaps the stack, health-checks it and rolls back on failure. The Console **Updates** page shows what's running and
what's new, has **Update now**, and a schedule (Off / Notify / Install nightly 03:30, channel dev or main). Database changes
always need the owner's click. One read-only GitHub token (classic, `read:packages` only) is entered in the Console.
