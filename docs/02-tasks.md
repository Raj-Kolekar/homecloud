# 02 · Tasks & status (v2)

**Current phase: 1 (Console + Hardware)** · Phase 0 ✅ 2026-12-08 · Last updated: 2026-12-08

Legend: `[x]` done · `[ ]` todo · `[~]` in progress · 👤 = manual step (you) · 🤖 = repo/automation (Claude)
How each phase is built: [v2/02-phase-plans.md](v2/02-phase-plans.md). Why: [v2/00-v2-plan.md](v2/00-v2-plan.md).
Decisions: ADR-0004 (v2), ADR-0005 (Windows + WSL2), ADR-0006 (hybrid AWS).

| Phase | Scope | Exit demo | Status |
|---|---|---|---|
| 0 | Windows host: WSL2 Ubuntu, Docker, Tailscale, power, boot task | Smoke page on phone via Tailscale; survives a reboot | ✅ done 2026-12-08 |
| 1 | hc-agent, hc-api, Console shell, Login, Overview, Hardware, Audit | Live hardware on phone; power-plan change audited | ⚪ |
| 2 | VPCs, subnets, security groups, IPAM | `data` subnet has no internet; overlap rejected | ⚪ |
| 3 | Instances, services, Traefik, quotas | Killed container returns; scale 1→3 | ⚪ |
| 4 | Buckets (Garage), volumes | Upload in UI, list with `aws` CLI | ⚪ |
| 5 | Logs, metrics, alarms, audit, Eco mode | Alarm → phone → restart → OK | ⚪ |
| 6 | Templates (stacks) + `hc` CLI | One YAML builds and deletes everything | ⚪ |
| 7 | Hybrid AWS (CloudFormation on/off, costs) | burst EC2 joins home network; Stop; cost shown | ⚪ |
| 8 | Extras, one at a time | One demo per extra | ⚪ |

UI design batches (Claude Design): **Batch 1 ✅** in `design/console-batch1/` · Batch 2 (VPC/Subnets/SG/Instances) needed before Phase 2 ·
Batch 3 before Phase 3–4 · Batch 4 before Phase 5–6 · Batch 5 before Phase 7.

---

## Do now (any time, independent of phases)
- [ ] 👤 AWS: turn on **MFA for the root user**, and make sure the root user has no access keys
- [ ] 👤 AWS: create a **$10/month budget** with e-mail alerts at 50/80/100% (Billing → Budgets)
- [x] 👤 GitHub repo `Raj-Kolekar/homecloud` created, `main` pushed, `dev` branch for work (2026-12-08)
- [ ] 👤 Check whether the laptop has a free RAM slot (optional 16 GB upgrade, ADR-0005)

## Phase 0: Windows host

### 0.A Repo work 🤖
- [x] v1 repo skeleton, `CLAUDE.md`, Ansible roles, `verify-host.sh`, smoke stack (from v1)
- [x] v2 plan, phase plans, ADR-0004…0006, UI design handoff copied to `design/console-batch1/`
- [x] `scripts/windows/setup-host.ps1` (WSL enable, `.wslconfig`, power options, Update active hours, boot task, winget Tailscale + Node.js LTS), with `-DryRun`
- [x] `scripts/windows/verify-host.ps1` (PASS/FAIL checks)
- [x] `config/wsl/wsl.conf` (systemd on, default user)
- [x] Ansible: `host_profile: wsl`, WSL-aware OS assert, skip `power`/`firewall`/`tailscale` on WSL, networks → `hc-platform` + `hc-obs` (internal)
- [x] `scripts/verify-host.sh` adapted for WSL. `stacks/smoke.yml` on `hc-platform`
- [x] README quick start rewritten for Windows + WSL2

### 0.B Windows setup 👤 (admin PowerShell, guided by the script)
- [ ] BIOS (optional): enable "battery care" / charge limit if HP offers it. SVM virtualisation is on (a hypervisor is already active)
- [x] Run `scripts/windows/setup-host.ps1` (2 runs + reboots, 2026-12-08)
- [x] `wsl --install -d Ubuntu-24.04` (2026-12-08, after a Virtual Machine Platform install loop; see note), `/etc/wsl.conf` applied, systemd running, VM 4.4 GB, mirrored networking OK
  - Note: VMP stayed pending across reboots and DISM /RestoreHealth failed (0x800f0915); it activated on the 17:54 boot after `sfc`. If WSL ever says "virtualization is not enabled" again: repair install via Settings > System > Recovery.
- [x] Tailscale for Windows: logged in (check *Run unattended* is on)
- [x] Device encryption: C: is already encrypted

### 0.C Provision WSL 🤖 + 👤
- [x] In WSL: `sudo apt install -y git ansible` → `git clone -b dev /mnt/c/…/homecloud ~/homecloud` (needs `git config --global --add safe.directory <path>`)
- [x] `cd ansible && ansible-playbook site.yml -K`: ok=16 changed=6 failed=0 (2026-12-08). The 1st try failed on missing `python3-debian`, now in the base role
- [x] Re-run the playbook → `changed=0`

### 0.D Verify & demo
- [x] `scripts/windows/verify-host.ps1` 18/18 PASS · `./scripts/verify-host.sh` 14/14 PASS (Docker 29.10.1, Compose 5.8.1; `hc-platform` 172.18.0.0/24, `hc-obs` 172.18.1.0/24 internal)
- [x] `docker compose -f stacks/smoke.yml up -d --wait` → healthy; `http://127.0.0.1:8080` answers 200 from Windows
- [x] `tailscale serve --bg --https=443 http://127.0.0.1:8080` → the page opens on your phone
- [x] Reboot test: restart Windows, **don't log in**, wait 5 min, check from the phone: passed (S4U boot task works, no fallback needed)
- [x] WSL → Windows `127.0.0.1` works (tested with a temporary server on :7071, HTTP 200), so hc-agent can bind to loopback
- [x] Mark Phase 0 ✅ and set "Current phase: 1"
- [x] Phase 0 explainer PDF: `docs/explainers/HomeCloud-Phase0-Explained.pdf`

## Phase 1: Console + Hardware

### 1.A Scaffold 🤖
- [ ] pnpm workspace: `apps/hc-agent`, `apps/hc-api`, `apps/console`, `packages/shared` · TS strict, ESLint, Prettier, Vitest
- [ ] `.github/workflows/ci.yml`: install → lint → test → build (GitHub-hosted runners)

### 1.B hc-agent (Windows) 🤖
- [ ] `GET /v1/host` (CPU per core, RAM incl. WSL VM, disks + vhdx size, SSD health, battery, network, GPU via `nvidia-smi.exe`, uptime, OS, power plan)
- [ ] `GET /metrics` in Prometheus format (scraped in Phase 5)
- [ ] `POST /v1/actions/power-plan|reboot|shutdown` (bearer token, 60 s cancellable delay for reboot/shutdown)
- [ ] Bind `127.0.0.1:7070`. Task Scheduler entry added to `setup-host.ps1`. JSON logs
- [ ] Unit tests for the parsers (`nvidia-smi` CSV, power plan output)

### 1.C hc-api 🤖
- [ ] Fastify + zod + pino. SQLite migrations: `users`, `sessions`, `audit_log`, `settings`
- [ ] `create-admin` command · login with argon2 password + TOTP enrolment · session cookie, 30 min idle
- [ ] Audit middleware on every mutating request
- [ ] `/healthz`, `/v1/session`, `/v1/host`, `/v1/host/stream` (SSE 2 s), `/v1/host/actions/*`, `/v1/platform/health`,
      `/v1/platform/services/{name}/restart`, `/v1/cleanup` (preview + run), `/v1/limits`, `/v1/audit`
- [ ] Docker access through docker-socket-proxy only. Tests for auth, audit and limits validation

### 1.D Console 🤖 (follow `design/console-batch1/README.md`)
- [ ] Tailwind tokens (dark + light), self-hosted Inter + JetBrains Mono, focus ring
- [ ] Primitives: StatusPill, RegionBadge, IdChip, ResourceMeter, Buttons, LearnPopover, Toast, ConfirmDialog, SlideOver, Skeleton, AreaChart/Sparkline, TimeRangePicker, CidrInput
- [ ] Shell: sidebar, top bar (3 breakpoints), command palette, mobile drawer + bottom tabs, banners
- [ ] Pages: Login + session-expired modal, Overview (real health/charts/activity; empty cards "Arrives in Phase N"), Hardware (live + controls + limits + danger zone), Audit log, placeholders
- [ ] Apply the "Design changes" table from the phase plan (Windows wording, 2.5 GB limit, no SSO copy)

### 1.E Deploy 🤖 + 👤
- [ ] `stacks/console.yml`: hc-api + console (nginx-unprivileged) + docker-socket-proxy · pinned tags · `mem_limit` · bound to `127.0.0.1` only
- [ ] 👤 `hc-api create-admin`, store the hc-agent token with SOPS
- [ ] 👤 `tailscale serve --bg --https=443 http://127.0.0.1:3000`

### 1.F Verify & demo
- [ ] Phone: log in with password + TOTP
- [ ] Hardware tiles update every 2 s and match Task Manager within ±5 %
- [ ] Power plan change from the UI shows in Windows and in the Audit log
- [ ] Restart hc-api from the UI → health strip goes amber → green
- [ ] No session → 401 · `netstat` shows HomeCloud ports on `127.0.0.1` only
- [ ] Mark Phase 1 ✅

## Phases 2–8
Broken down when each phase starts (outline in [v2/02-phase-plans.md](v2/02-phase-plans.md)).

---

### v1 plan (superseded by ADR-0004, kept for reference)
v1 phases were: 1 cloudflared/Traefik/Keycloak/Postgres/Valkey/MinIO/NATS · 2 SnapVault · 3 GitLab CI + Grafana stack ·
4 hardening + restic DR · 5 K3s. Their good parts come back as v2 Phase 8 extras.
