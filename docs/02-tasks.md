# 02 · Tasks & status (v2)

**Current phase: 1 (Console + Hardware)** · Phase 0 ✅ 2026-12-08 · Last updated: 2026-12-08

Legend: `[x]` done · `[ ]` todo · `[~]` in progress · 👤 = manual step (you) · 🤖 = repo/automation (Claude)
How each phase is built: [v2/02-phase-plans.md](v2/02-phase-plans.md). Why: [v2/00-v2-plan.md](v2/00-v2-plan.md).
Decisions: ADR-0004 (v2), ADR-0005 (Windows + WSL2), ADR-0006 (hybrid AWS).

| Phase | Scope | Exit demo | Status |
|---|---|---|---|
| 0 | Windows host: WSL2 Ubuntu, Docker, Tailscale, power, boot task | Smoke page on phone via Tailscale; survives a reboot | ✅ done 2026-12-08 |
| 1 | hc-agent, hc-api, Console shell, Login, Overview, Hardware, Audit | Live hardware on phone; power-plan change audited | 🟡 built, your demo next |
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
- [x] npm workspaces: `apps/hc-agent`, `apps/hc-api`, `apps/console`, `packages/shared` · TS strict, Node 26 type stripping, `node --test` (ADR-0004 notes)
- [x] `.github/workflows/ci.yml`: install → typecheck → test → build → Docker images (GitHub-hosted runners)
- [ ] ESLint + Prettier (deferred: `tsc --strict` covers the important part for now)

### 1.B hc-agent (Windows) 🤖
- [x] Collects CPU per thread, Windows RAM + WSL VM, C: + WSL vhdx size, SSD health, battery, network rate, GPU (`nvidia-smi.exe`), uptime, OS, power mode
- [x] One long-lived PowerShell session (no process per sample); Windows 11 power mode via `powrprof.dll` (no admin)
- [x] **Push model**: POSTs a snapshot every 2 s, long-polls hc-api for commands (power mode, reboot/shutdown with 60 s cancellable delay). Never listens on a port
- [x] Task `HomeCloud-Agent` (S4U, at boot) added to `setup-host.ps1`; JSON log in `C:\ProgramData\HomeCloud\logs\hc-agent.log`
- [x] Unit tests for the parsers (9)
- [ ] `/metrics` endpoint: moved to Phase 5 (VictoriaMetrics will scrape hc-api instead)

### 1.C hc-api 🤖
- [x] Fastify + zod. `node:sqlite` migrations: `users`, `sessions`, `audit_log`, `settings`
- [x] `create-admin` / `reset-password` / `reset-totp` / `list-users` / `delete-user` CLI · scrypt password + TOTP enrolment (QR) · session cookie, 30 min idle · login rate limit
- [x] Audit log for sign-ins and every change; CSRF header on every mutating request
- [x] `/healthz`, `/v1/session`, `/v1/host`, `/v1/host/history`, `/v1/host/stream` (SSE), `/v1/host/power-profile`, `/v1/host/power`, `/v1/platform/health`, `/v1/platform/services/{name}/restart`, `/v1/cleanup`, `/v1/limits`, `/v1/audit`, `/v1/agent/*`
- [x] Docker only through docker-socket-proxy (no EXEC, no VOLUMES). Clean up never removes `hc.id` containers or volumes
- [x] Tests: auth flow, CSRF, agent token, commands, limits (9)

### 1.D Console 🤖 (from `design/console-batch1/README.md`)
- [x] Tailwind v4 tokens (dark + light), self-hosted Inter + JetBrains Mono, focus ring
- [x] Primitives: StatusPill, RegionBadge, IdChip, Bar/meter, Buttons, Learn popover, Toast, ConfirmDialog (type-to-confirm, item lists), Skeleton, AreaChart, Sparkline, Segmented, Toggle, Banner
- [x] Shell: sidebar (collapsible, phase tags), top bar (3 breakpoints, RAM/CPU/Disk meter, Tailscale chip, theme, account menu), command palette (Ctrl K), mobile drawer + bottom tabs
- [x] Pages: Login (password → QR enrolment → code) + session-expired, Overview (health strip, cards with "Phase N" empty states, CPU/RAM charts 15m/1h/24h, recent activity), Hardware (7 live tiles, Eco mode, power mode, Clean up, restart service, workload limits, danger zone), Audit log, placeholders
- [x] Design changes for Windows applied (wording, 2.5 GB limit, no SSO copy, BIOS charge limit read-only)
- [ ] SlideOver, CidrInput: built with the pages that need them (Phase 2)
- [x] Palette v2 + polish after your review (indigo accent, proper light theme, icon tiles, gradient charts) · top-bar meter overflow fixed · checked at 1280/1366/1440/1536/1920 px, both themes, no overflow (ADR-0004)

### 1.E Deploy 🤖 + 👤
- [x] `stacks/console.yml`: hc-docker-proxy + hc-api + hc-console · read-only, no capabilities, `mem_limit` · ports on `127.0.0.1` only (3000 Console, 3001 agent)
- [x] `scripts/phase1-secrets.sh`: one shared agent token → `secrets/hc.env` + `%LOCALAPPDATA%\HomeCloud\agent.token`
- [x] Tested in WSL (2026-12-09): all containers healthy · hc-api 44 MB, console 12 MB, proxy 6 MB · `/api/v1/agent/*` blocked via the Console (404) · unauthenticated API 401 · test data wiped afterwards
- [ ] 👤 Commit + push `dev`; in WSL `cd ~/homecloud && git pull` (then `rm -rf ~/hc-test`, Claude's test copy)
- [ ] 👤 In WSL: `./scripts/phase1-secrets.sh` → `docker compose -f stacks/console.yml up -d --build --wait`
- [ ] 👤 In WSL: `docker compose -f stacks/console.yml exec -it hc-api node src/cli.ts create-admin --username <you>`
- [ ] 👤 Windows (admin): `setup-host.ps1` again (registers `HomeCloud-Agent`) → `Start-ScheduledTask HomeCloud-Agent`
- [ ] 👤 Windows: `tailscale serve reset` → `tailscale serve --bg --https=443 http://127.0.0.1:3000` · retire the smoke page: `docker compose -f stacks/smoke.yml down`

### 1.F Verify & demo
- [x] Claude, on this laptop: sign-in + TOTP enrolment, live Hardware tiles with real values, power-mode command → Windows → audit log, restart hc-console from the UI, mobile layout
- [ ] 👤 Phone over Tailscale: sign in with password + authenticator code
- [ ] 👤 Hardware tiles update every 2 s and match Task Manager within ±5 %
- [ ] 👤 Change the power mode from the phone → Windows Settings shows it → it's in the Audit log
- [ ] 👤 Reboot test: hc-agent comes back by itself (task) and the Console shows "hc-agent OK"
- [ ] Mark Phase 1 ✅ · Phase 1 explainer PDF

## Phases 2–8
Broken down when each phase starts (outline in [v2/02-phase-plans.md](v2/02-phase-plans.md)).

---

### v1 plan (superseded by ADR-0004, kept for reference)
v1 phases were: 1 cloudflared/Traefik/Keycloak/Postgres/Valkey/MinIO/NATS · 2 SnapVault · 3 GitLab CI + Grafana stack ·
4 hardening + restic DR · 5 K3s. Their good parts come back as v2 Phase 8 extras.
