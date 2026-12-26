# 02 · Tasks & status (v2)

**Status: Phases 0–10 built and deployed (database at migration 11).** Phase 10 = owner's list after the final review (users & roles, DNS records, Auto Scaling, log archive, alarm email, hybrid search). After it: the 12-hourly health check (2026-12-14), devices list, bucket folders, sign-in hardening · Last updated: 2026-12-27

Legend: `[x]` done · `[ ]` todo · `[~]` in progress · 👤 = manual step (you) · 🤖 = repo/automation (Claude)
How each phase is built: [v2/02-phase-plans.md](v2/02-phase-plans.md). Why: [v2/00-v2-plan.md](v2/00-v2-plan.md).
Decisions: ADR-0004 (v2), ADR-0005 (Windows + WSL2), ADR-0006 (hybrid AWS), ADR-0007…0012 (app services, backups, updates, Assistant, users, Phase 10 additions).

| Phase | Scope | Exit demo | Status |
|---|---|---|---|
| 0 | Windows host: WSL2 Ubuntu, Docker, Tailscale, power, boot task | Smoke page on phone via Tailscale; survives a reboot | ✅ done 2026-12-08 |
| 1 | hc-agent, hc-api, Console shell, Login, Overview, Hardware, Audit | Live hardware on phone; power-plan change audited | ✅ done 2026-12-09 |
| 2 | VPCs, subnets, security groups, IPAM | `data` subnet has no internet; overlap rejected | 🟢 built + tested (👤 demo open) |
| 3 | Instances, services, Traefik, quotas, Settings | Killed container returns; scale 1→3 | 🟢 built + tested (👤 demo open) |
| 4 | Buckets (Garage), volumes | Upload in UI, list with `aws` CLI | 🟢 built + tested (👤 demo open) |
| 5 | Logs, metrics, alarms, audit, Eco mode | Alarm → phone → restart → OK | 🟢 built + tested (👤 demo open) |
| 6 | App services (Parameter Store, Secrets Manager, KMS, SQS, SNS, AppConfig) + templates + `hc` CLI | Data subnet reads a secret via endpoint; one YAML builds and deletes everything | ✅ built, deployed (migrations 6–7) |
| 7 | Hybrid AWS (CloudFormation on/off, costs) | burst EC2 joins home network; Stop; cost shown | ✅ built, AWS connected |
| 8 | Extras: 8.1 backups · 8.2 updates · 8.3 photos (gallery, versioning, HEIC) | One demo per extra | ✅ built, deployed |
| 9 | HomeCloud Assistant (local LLM on the GPU, RAG, tools, help chat) | Ask "why WSL2?" and get a cited answer | ✅ built, deployed, evaluated |
| 10 | Users & roles (invites), DNS records, Auto Scaling groups, log archive, alarm email, hybrid search | Invite a Read-only user, then disable them; a service scales on CPU | ✅ built, deployed (migrations 10–11, live since 2026-12-17) |

UI design batches (Claude Design, history): **Batch 1** in `design/console-batch1/` set the look; later pages were built to the same
tokens and components, so batches 2–5 weren't needed.

---

## Do now (any time, independent of phases)
- [ ] 👤 AWS: turn on **MFA for the root user**, and make sure the root user has no access keys
- [x] 👤 AWS: the **$10/month budget** (alerts at 50/80/100% actual + 100% forecast) is created by the `hc-guardrails` stack: deployed (stack `UPDATE_COMPLETE`, checked 2026-12-27)
- [x] 👤 GitHub repo `Raj-Kolekar/homecloud` created, `main` pushed, `dev` branch for work (2026-12-08)
- [ ] 👤 Check whether the laptop has a free RAM slot (optional 16 GB upgrade, ADR-0005)

## Phase 0: Windows host

### 0.A Repo work 🤖
- [x] v1 repo skeleton, `CLAUDE.md`, Ansible roles, `verify-host.sh`, smoke stack (from v1)
- [x] v2 plan, phase plans, ADR-0004…0006, UI design handoff copied to `design/console-batch1/`
- [x] `scripts/windows/setup-host.ps1` (WSL enable, `.wslconfig`, power options, Update active hours, boot task, winget Tailscale + Node.js LTS), with `-DryRun`
- [x] `scripts/windows/verify-host.ps1` (PASS/FAIL checks)
- [x] `config/wsl/wsl.conf` (systemd on; no default user set; Windows PATH not appended)
- [x] Ansible: `host_profile: wsl`, WSL-aware OS assert, skip `power`/`firewall`/`tailscale` on WSL (those roles were removed 2026-12-15), networks → `hc-platform` + `hc-obs` (internal)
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
- [x] **Push model**: POSTs a snapshot every 2 s while a Console tab is watching, every 10 s otherwise (hc-api sets the pace in its reply; PowerShell/nvidia-smi checks slow down too, 2026-12-13), long-polls hc-api for commands (power mode, reboot/shutdown with 60 s cancellable delay). Never listens on a port
- [x] Task `HomeCloud-Agent` (S4U, at boot) added to `setup-host.ps1`; JSON log in `C:\ProgramData\HomeCloud\logs\hc-agent.log`
- [x] Unit tests for the parsers (9)
- [ ] `/metrics` endpoint: moved to Phase 5 (VictoriaMetrics will scrape hc-api instead)

### 1.C hc-api 🤖
- [x] Fastify + zod. `node:sqlite` migrations: `users`, `sessions`, `audit_log`, `settings`
- [x] `create-admin` / `reset-password` / `reset-totp` / `list-users` / `delete-user` CLI · scrypt password + TOTP enrolment (QR) · session cookie, 30 min idle + 12 h max · single-use TOTP codes · login rate limit (5 tries / 15 min)
- [x] Audit log for sign-ins and every change; CSRF header on every mutating request
- [x] `/healthz`, `/v1/session`, `/v1/host`, `/v1/host/history`, `/v1/host/stream` (SSE), `/v1/host/power-profile`, `/v1/host/power`, `/v1/platform/health`, `/v1/platform/services/{name}/restart`, `/v1/cleanup`, `/v1/limits`, `/v1/audit`, `/v1/agent/*`
- [x] Docker only through docker-socket-proxy (no EXEC, no SECRETS; volumes allowed from Phase 4). Clean up removes unused images and build cache only: never containers (since 2026-12-17) or volumes
- [x] Tests: auth flow, CSRF, agent token, commands, limits (9)

### 1.D Console 🤖 (from `design/console-batch1/README.md`)
- [x] Tailwind v4 tokens (dark + light), self-hosted Inter + JetBrains Mono, focus ring
- [x] Primitives: StatusPill, RegionBadge, IdChip, Bar/meter, Buttons, Learn popover, Toast, ConfirmDialog (type-to-confirm, item lists), Skeleton, AreaChart, Sparkline, Segmented, Toggle, Banner
- [x] Shell: sidebar (collapsible, phase tags), top bar (3 breakpoints, RAM/CPU/Disk meter, Tailscale chip, theme, account menu), command palette (Ctrl K), mobile drawer + bottom tabs
- [x] Pages: Login (password → QR enrolment → code) + session-expired, Overview (health strip, cards with "Phase N" empty states, CPU/RAM charts 15m/1h/24h, recent activity), Hardware (7 live tiles, Eco mode, power mode, Clean up, restart service, workload limits, danger zone), Audit log, placeholders
- [x] Design changes for Windows applied (wording, 2.5 GB limit, no SSO copy, BIOS charge limit read-only)
- [x] SlideOver, CidrInput: built with the pages that need them (Phase 2)
- [x] Palette v2 + polish after your review (indigo accent, proper light theme, icon tiles, gradient charts) · top-bar meter overflow fixed · checked at 1280/1366/1440/1536/1920 px, both themes, no overflow (ADR-0004)

### 1.E Deploy 🤖 + 👤
- [x] `stacks/console.yml`: hc-docker-proxy + hc-api + hc-console · read-only, no capabilities, `mem_limit` · ports on `127.0.0.1` only (3000 Console, 3001 agent)
- [x] `scripts/setup-secrets.sh`: one shared agent token → `secrets/hc.env` + `%LOCALAPPDATA%\HomeCloud\agent.token`
- [x] Tested in WSL (2026-12-09): all containers healthy · hc-api 44 MB, console 12 MB, proxy 6 MB · `/api/v1/agent/*` blocked via the Console (404) · unauthenticated API 401 · test data wiped afterwards
- [x] 👤 Commit + push `dev`; in WSL `cd ~/homecloud && git pull` (`~/hc-test` removed 2026-12-12)
- [x] 👤 In WSL: `./scripts/setup-secrets.sh` → `docker compose -f stacks/console.yml up -d --build --wait`
- [x] 👤 In WSL: `docker compose -f stacks/console.yml exec -it hc-api node src/cli.ts create-admin --username <you>`
- [x] 👤 Windows (admin): `setup-host.ps1` again (registers `HomeCloud-Agent`) → `Start-ScheduledTask HomeCloud-Agent`
- [x] 👤 Windows: `tailscale serve reset` → `tailscale serve --bg --https=443 http://127.0.0.1:3000` · smoke page retired 2026-12-12

### 1.F Verify & demo
- [x] Claude, on this laptop: sign-in + TOTP enrolment, live Hardware tiles with real values, power-mode command → Windows → audit log, restart hc-console from the UI, mobile layout
- [x] 👤 Phone over Tailscale: sign in with password + authenticator code (user `raj`, 2FA on)
- [ ] 👤 Hardware tiles update every 2 s and match Task Manager within ±5 %
- [ ] 👤 Change the power mode from the phone → Windows Settings shows it → it's in the Audit log
- [x] 👤 Reboot test: hc-agent and the stack came back by themselves (2026-12-09, after the battery ran flat)
- [x] Incident 2026-12-09: localhost blocked after that reboot (WSL `loopback0` vs Docker 28 raw/nat rules) → `hc-loopback-fix` service + timer (Ansible docker role), checks in both verify scripts, ADR-0005 note
- [x] Mark Phase 1 ✅ · Phase 1 explainer PDF: `docs/explainers/HomeCloud-Phase1-Explained.pdf`

## Phase 2: Networks
Plan: [v2/02-phase-plans.md › Phase 2](v2/02-phase-plans.md). Concepts: [explainers/HomeCloud-Networking-Basics.pdf](explainers/HomeCloud-Networking-Basics.pdf).

### 2.A Learn + design 👤🤖
- [x] Networking basics PDF (IP, CIDR, subnets, routes, ports, security groups, DNS, NAT, practice questions)
- [x] Phase 2 plan detailed (VPC-local routing via hc-netd, data-subnet egress block, reachability check)
- [ ] 👤 Optional: Claude Design Batch 2 with `docs/v2/03-claude-design-batch2-prompt.md`

### 2.B IPAM 🤖
- [x] `packages/shared/src/ipam.ts` (shared so the Console validates live): parse/format, contains, overlaps, alignment hint, reserved ranges, next free /24, gateway, usable count
- [x] Unit tests (7): edge cases /32, /0, misaligned hint, siblings, reserved ranges, next free /24

### 2.C Model + API 🤖
- [x] Migration 2: `vpcs`, `subnets`, `security_groups`, `sg_rules`, `sg_attachments` (IDs `vpc-…`, `subnet-…`, `sg-…`)
- [x] `/v1/vpcs`, `/v1/subnets`, `/v1/security-groups` (+ rules, attach/detach), `/v1/reachability`, `/v1/network/firewall`, `/v1/netd/*`: plain-word errors + audit
- [x] API tests (5): overlap/alignment errors, reconcile + drift repair + delete, rule validation, netd auth, ruleset rendering

### 2.D Reconciler + hc-netd 🤖
- [x] Network reconciler: Docker bridge per subnet (`hc-<8hex>`, labels), drift detection + repair, safe delete, orphan cleanup
- [x] Rules renderer (`net/rules.ts`) + `apps/hc-netd` (pulls ruleset, `iptables-restore --noflush` into `HC-VPC`/`HC-SG-*`/`HC-NAT`, keeps jumps on top); event-driven since 2026-12-16 (long poll on the ruleset hash: ~0.2 s instead of up to 5 s)
- [x] Reachability check (busybox probe + listener containers, real TCP connect)

### 2.E Console 🤖
- [x] VPCs list + detail (address grid map), create VPC with `CidrInput`, subnets with type cards, security group editor + attach, reachability panel, firewall tab, drift/repair, Overview Networks card
- [x] Checked at 1280/1366/1440/1536/1920 × dark/light (70 shots, no overflow)

### 2.F Verify & demo
- [x] Exit demo 1–5 run on the real stack, scripted: 19/19 (VPC + validation, 3 subnets, private→internet ✓, data→internet ✗,
  same-VPC ✓, db-sg 5432 private ✓ / public ✗ / other port ✗, drift repaired + audited, other VPC ✗ both ways)
- [ ] 👤 Demo it yourself in the Console (phone or laptop): steps in the Phase 2 explainer PDF
- [x] Owner review fixes: request storm on the VPC page (and the CIDR field reset while typing), inline field errors +
  disabled-button reasons on every form, labelled RAM limit marker, phone layout (cards, compact map, scrolling tabs),
  reachability queue, cached Docker facts + shared health result, `slow request` log
- [x] Playwright regression suite (`npm run e2e`, 32 checks, laptop + phone) + CI job (allowed to fail)
- [x] Phase 2 explainer PDF: [explainers/HomeCloud-Phase2-Explained.pdf](explainers/HomeCloud-Phase2-Explained.pdf) (13 pages)

## Phase 3: Compute
Plan: [v2/02-phase-plans.md › Phase 3](v2/02-phase-plans.md) (design table + exit demo).

### 3.A Contracts + quota 🤖
- [x] Sizes, image catalog, instance/service views, quota check in `packages/shared` + tests

### 3.B Instances 🤖
- [x] Migration 3, `/v1/instances` (launch, start, stop, reboot, terminate, logs, events), quota refusal in plain words
- [x] Compute reconciler (3 s; 12 s when all is settled, since 2026-12-12): create/start/stop/remove containers, background image pulls, recovery events, crash-loop guard

### 3.C Services + load balancer 🤖
- [x] `/v1/services` (create, scale, deploy revision, rollback, retry, delete), copies replaced when exited or DOWN
- [x] Rolling update one copy at a time (surge if quota allows), drained from the LB before stopping: 0 failed requests
- [x] `hc-lb` (Traefik v3.6.25): file provider written by hc-api, health checks, API only for HomeCloud's pool
- [x] `setup-host.ps1` publishes services with `tailscale serve --https=8443` (+ verify checks)
- [ ] 👤 Run `setup-host.ps1` once (or the one-line `tailscale serve` command) so the phone reaches services

### 3.D Console 🤖
- [x] Instances list + launch wizard (image/size cards, quota meter, "won't fit") + detail (actions, events, logs)
- [x] Services list + detail (copies, scale, deploy, rollback, URL) · Images · DNS · Overview cards
- [x] Settings (was marked P3 in the sidebar but missing from the plan): profile, change password (signs out other devices),
  signed-in devices, workload limits, theme, versions; later-phase settings listed with their phase

### 3.E Verify & demo
- [x] Unit tests (43 total: 8 compute, account) + Playwright 60/60 (compute flows, Settings, 5 new pages, no storms, phone)
- [x] Exit demo 1–5 on the real stack, scripted: 16/16 (kill → back in 2.9 s, 1 → 3 in 3 s, rolling update 243 requests / 0 failed, over-limit refused)
- [ ] 👤 Your demo (Phase 3 explainer PDF, last chapter)
- [x] Phase 3 explainer PDF: [explainers/HomeCloud-Phase3-Explained.pdf](explainers/HomeCloud-Phase3-Explained.pdf) (15 pages)

## Phase 4: Storage
Plan: [v2/02-phase-plans.md › Phase 4](v2/02-phase-plans.md).
- [x] Garage v2.1.0 in the stack (secrets added by `setup-secrets.sh`, one-node layout + own key bootstrapped by hc-api)
- [x] `/v1/buckets`: create (quota), delete (empty), list objects, upload (streamed, progress), download, delete object, access keys (SigV4 in node:crypto, AWS test vector)
- [x] Share links (`/share/<token>`, expiry, revoke, download count) through the Console's address
- [x] `/v1/volumes`: create (soft quota), attach at launch or to a stopped instance, usage every 60 s, released on terminate, delete when detached
- [x] Console: Buckets (list, objects browser, upload with progress, share, keys + `aws` CLI card, size limit), Volumes (list, attach, detach), launch + instance page show volumes
- [x] Unit tests (storage, SigV4) · exit demo on the real stack (bucket, S3 listing, share link, volume survives terminate + relaunch)
- [ ] 👤 Install the aws CLI (`winget install Amazon.AWSCLI`) and try the Access keys card · your demo
- [x] Phase 4 explainer PDF

## Phase 5: Monitoring
Plan: [v2/02-phase-plans.md › Phase 5](v2/02-phase-plans.md).
- [x] hc-api `/v1/agent/metrics` (host, containers via docker stats, services, volumes, buckets) + VictoriaMetrics scraping it
- [x] Vector (docker_logs via the Docker guard) → VictoriaLogs; hc-api log query proxy
- [x] Alarms: evaluator in hc-api (30 s), presets + custom, OK/PENDING/ALARM/NO DATA, history, audit + ntfy push with a Console link
- [x] ntfy in the stack + `tailscale serve --https=10443` (setup-host.ps1 + verify)
- [ ] 👤 Run the `tailscale serve --https=10443` line (or setup-host.ps1) and subscribe in the ntfy app (Settings → Alerts)
- [x] Console: Logs (histogram, live tail), Metrics (dashboard + explorer), Alarms (preview chart, history), Audit log filters, bell, Settings → Alerts
- [x] Unit tests (alarm state machine, evaluator, metrics text) · exit demo: metrics, logs, alarm → ntfy push → OK again
- [ ] 👤 Your demo (Playwright for Phases 4–5 + Settings exists: `tests/e2e/app-services.spec.ts`, `settings.spec.ts`)
- [x] Phase 5 explainer PDF

## Phase 6: App services + Templates + CLI (built 2026-12-10, deployed; 👤 demo open)
Plan: [v2/02-phase-plans.md › Phase 6](v2/02-phase-plans.md). Decisions: [ADR-0007](adr/0007-app-services-in-phase-6.md).
Explainer: [HomeCloud-Phase6-Explained.pdf](explainers/HomeCloud-Phase6-Explained.pdf).

### 6.A App services 🤖
- [x] KMS (`hc-kms` = local-kms 3.12.0, KMS keys page, envelope encryption: data key per value + AES-256-GCM)
- [x] Parameter Store (paths, String/StringList/SecureString, 20 versions) · Secrets Manager (JSON fields, 10 versions, generate/rotate, audited reveal)
- [x] `ssm:` / `secret:name#field` env vars for instances and services (checked at launch, resolved when a container is created, 30 s back-off on failure)
- [x] SQS (`hc-sqs` = ElasticMQ native 1.6.15, Console send/poll/delete, DLQ, purge) · SNS (topics → phone / SQS / HTTP; alarm target)
- [x] AppConfig (apps, environments, JSON/flag profiles, all-at-once or 25 % steps every 10 s, rollback, stable client buckets)
- [x] VPC endpoints (hc-lb joins the VPC's subnets as `ssm./secretsmanager./sqs./sns./appconfig.home.internal`, `vpce` entrypoint :80, shared header, caller IP → VPC)
- [x] API keys (IAM-lite, scopes stacks/ssm/secretsmanager/read, SigV4 verify) · `/aws` door: ssm + secretsmanager JSON, SNS Publish
- [x] Postgres 17.6 + Ollama 0.13 (GPU) + "GPU check" in the image catalog · `g.small` size (NVIDIA DeviceRequests, max 3 GPU workloads)
- [x] Checked against the real images (throwaway containers): KMS 7/7, SQS 11/11, Traefik vpce route + :80 as non-root
- [x] Deploy Phase 6 (DB migrations 6–7 ran; the live DB is at migration 11 since 2026-12-17)
- [ ] 👤 Demo A
- [x] GPU in Docker: verified 2026-12-12 (NVIDIA Container Toolkit 1.20, `nvidia` runtime; hc-ai runs on the GTX 1650 Ti)

### 6.B Templates + CLI 🤖
- [x] Template parser (`!Ref`, `!GetAtt`, `!Sub`, long forms), all problems at once, dependency graph + cycle check
- [x] Change sets (Add / Modify / Replace / Remove), events, rollback (create → remove all, update → re-apply old template), reverse delete, restart recovery
- [x] 13 resource types (VPC, Subnet, SecurityGroup, Instance, Service, Bucket, Volume, Parameter, Secret, Queue, Topic, Alarm, AppConfig app); providers call hc-api's own routes in-process
- [x] Stacks Console page (create/update with preview, resources, events, outputs, template) · `hc` CLI (`apps/hc-cli`) · `templates/web-demo.yaml`
- [ ] 👤 Demo B: `hc stack deploy web-demo -f templates/web-demo.yaml`, then `hc stack delete web-demo`
- [x] Phase 6 explainer PDF

## Phase 7: Hybrid AWS (built 2026-12-10, 👤 account setup + demo open)
Plan: [v2/02-phase-plans.md › Phase 7](v2/02-phase-plans.md). Decisions: [ADR-0006](adr/0006-hybrid-aws-cloudformation.md).
Explainer: [HomeCloud-Phase7-Explained.pdf](explainers/HomeCloud-Phase7-Explained.pdf).
- [x] CloudFormation templates `aws/cfn/` (guardrails, network, backup, burst, labs-lambda), cfn-lint 1.62 clean for ap-south-1, CI job
- [x] hc-api `src/aws/`: account guard, stacks with change sets + events + delete (dependency order, guardrails read only), burst start/stop + 23:00 auto-stop, Tailscale key → SSM, costs once a day (refresh ≤ 1/hour); no DB migration
- [x] Console: AWS page, Costs page, Overview cards, `burst-1` in Instances (ap-south-1); checked in the browser on the test stack
- [x] Tests (fake AWS account, 5 new; 70/70), hc-api image build checked, docs, Phase 7 explainer PDF
- [x] 👤 Personal account: `hc-guardrails` deployed, `homecloud` access key created, `scripts/aws-credentials.sh` run (hc-api reaches AWS as `homecloud`, checked 2026-12-27). Root MFA is the owner's to confirm (see "Do now")
- [ ] 👤 Demo: network → Tailscale key → burst → Start → ping → Stop → Costs

## Phase 8: Extras, one at a time
Menu: [v2/02-phase-plans.md › Phase 8](v2/02-phase-plans.md). Picked first (2026-12-10): **8.1 Backups to hc-backup**.

### 8.1 Backups (built 2026-12-10, 👤 setup open) · [ADR-0008](adr/0008-backups-encrypted-to-s3.md) · [explainer](explainers/HomeCloud-Phase8-Backups-Explained.pdf)
- [x] Encryption (passphrase → scrypt → AES-256-GCM streams, keyed object names), KMS-sealed key for unattended runs
- [x] Backup engine: database, KMS keys, chosen volumes, chosen buckets (incremental), manifest, prune to 30 runs
- [x] Nightly 02:00 (6 h catch-up) + one retry, push + audit on failure, metric; restore drill; `backup-list` / `backup-restore` CLI
- [x] Guardrails: S3 access to `hc-backup-*/homecloud/*` only for the homecloud user (cfn-lint clean)
- [x] Console Backups page (checked in the browser on the test stack); 3 new tests (73/73); ADR-0008; explainer PDF
- [ ] 👤 Set the backup passphrase, then run a backup + drill. `hc-guardrails` is updated and `hc-backup` is deployed, but **no backup has run yet** because no passphrase is set (checked 2026-12-27)

### 8.2 Updates from the Console (built 2026-12-10, in use since 2026-12-17) · [ADR-0009](adr/0009-self-update-from-ci-images.md) · [explainer](explainers/HomeCloud-Phase8-Updates-Explained.pdf)
- [x] CI publishes hc-api / console / hc-netd / hc-updater / bundle to ghcr.io (sha + branch tags, revision + migrations labels)
- [x] `hc-updater`: check, apply (snapshot, compose up, health check, rollback), history, self-replace last
- [x] hc-api: GitHub token (KMS-sealed), status/check/apply routes, nightly window, migration guard, `snapshot-db` CLI, `/healthz` reports migrations
- [x] Console Updates page (checked in the browser with a fake updater); 5 new tests (78/78); images built in a scratch copy; docs; explainer
- [x] One last manual deploy (hc-updater runs)
- [x] 👤 Create the read-only GitHub token, paste it in Updates (nightly check runs at 03:30 on the `dev` channel)

---

### 8.3 Photos: gallery + versioning (built 2026-12-12, 👤 try it on the live stack)
- [x] Gallery view per bucket (photos grouped by day), full-screen viewer (swipe, ←/→, Esc; download, share, versions, delete), solid black like Google Photos
- [x] Thumbnails made in the browser (canvas → WebP ~20 KB) at upload, or the first time an old photo is shown (2 at a time); stored at `.hc/thumbs/`; the laptop never resizes images
- [x] Versioning per bucket (off by default, like S3): old copy kept on replace/delete at `.hc/versions/<key>/<ms>`, newest 10 for 30 days; restore keeps the replaced file too; Recently deleted; remove-all with typed confirmation
- [x] `.hc/` is reserved: hidden from listings, refused as an upload name. Uploads straight from the aws CLI aren't versioned (Garage has no S3 versioning)
- [x] Multi-file upload; full-size and thumbnail addresses carry the modified time, so caches never show an old photo
- [x] Tests: versions, restore, recently deleted, thumbnail types/caching, hidden prefix, purge confirmation
- [x] HEIC (Samsung/iPhone default format): decoded in the browser by libheif (LGPL-3.0, `libheif-js`, WebAssembly) in a Web Worker, loaded only when a HEIC photo is shown; stores a thumbnail + a 2048 px JPEG preview (`.hc/previews/`); download keeps the original. CSP allows `'wasm-unsafe-eval'` (WebAssembly only, no JS eval)
- [ ] 👤 On the live Console: turn on versioning for `photos`, upload a few photos, replace one, restore it

## Phase 9: HomeCloud Assistant (local LLM on the GPU) · [ADR-0010](adr/0010-local-llm-assistant.md) · [study guide](explainers/HomeCloud-LLM-Agents-Study-Guide.pdf)
- [x] GPU ready in WSL: GTX 1650 Ti visible, NVIDIA Container Toolkit 1.20, Docker `nvidia` runtime + CDI (checked 2026-12-12)
- [x] `hc-ai` (Ollama 0.13.0, compose profile `ai`, GPU, no port, models in `hc-ai-models`, one request at a time)
- [x] Knowledge: README, CLAUDE.md, ADRs, phase plans, task list baked into hc-api; chunked by headings; embeddings in SQLite (migration 9); re-embeds only changed chunks
- [x] `/v1/assistant/*`: status, one-click setup (pulls `qwen2.5:3b` + `nomic-embed-text`), streamed chat (SSE) with sources, off-topic gate, 3 read-only tools (platform health, resource lists, host), guards (1 at a time, 20 per 10 min, 90 s, 600 tokens)
- [x] Console: AI → Assistant (setup with progress, chat, citations, sources, tool chips, stop, starters)
- [x] Tests with a fake Ollama (setup, citations, the gate routing to docs or general mode, tool call, page context); fake also in the e2e stack
- [x] Evaluation set (38 questions + 13 template requests since 2026-12-16; 26 questions at first) + `node src/cli.ts assistant-eval [--answers]`
- [x] Deployed (2026-12-12): hc-ai image 5.8 GB, models 2.2 GB; 181 passages from 15 docs
- [x] Measured on the GTX 1650 Ti: both models 100 % on the GPU, 2.7 GB of 4 GB VRAM; qwen2.5:3b **35 tokens/s** (prompt 75 tokens/s); ~8 s per answer; hc-ai 1.27 GB RAM while loaded (then: cap 1.8 GB, unload after 10 idle min; since 2026-12-12: cap 3 GB, 30 min)
- [x] Evaluation (first run): right doc in top 5 for 12/16, answers with the expected facts 15/18; weakest on-topic 0.652 vs strongest off-topic 0.565 → `AI_GATE` 0.61
- [x] Evaluation (second run, after the set accepted every doc that genuinely covers a topic, `eval-questions.json` `_about`): right doc in top 5 for 16/16
- [x] Floating "Ask HomeCloud" help chat on every page, aware of the current page
- [x] General mode (owner request): greetings and basic general knowledge answered briefly, no tools or docs, labelled in the chat
- [ ] Compare a second model (e.g. llama3.2:3b) on the same set
- [x] Hybrid search: done in Phase 10 (BM25 in memory + embeddings)
- [ ] Later: LoRA fine-tune only if the evaluation shows a behaviour problem

### v1 plan (superseded by ADR-0004, kept for reference)
v1 phases were: 1 cloudflared/Traefik/Keycloak/Postgres/Valkey/MinIO/NATS · 2 SnapVault · 3 GitLab CI + Grafana stack ·
4 hardening + restic DR · 5 K3s. Their good parts come back as v2 Phase 8 extras.

## Final review (2026-12-12)
- [x] Production review of the whole repo; fixed: restoring the oldest of 10 versions (was pruned first), chat answers
  aborted when the chat closes, server stops generating when the browser disconnects, setup double-click, HEIC decoder
  memory freed on failure + idle shutdown, thumbnail backfill queue dropped when leaving the gallery, thumbnails only
  for files that exist, fenced code not read as headings
- [x] Healthchecks for hc-docker-proxy, hc-netd, hc-vector (every service now has one); proxy not read-only (its entrypoint writes haproxy.cfg; it crash-looped), `no-new-privileges` kept; nginx images
  pinned to 1.29.8; nginx re-resolves hc-api (no 502 after redeploys); THIRD_PARTY_NOTICES.md
- [x] Docs: README, CLAUDE.md, ADR-0010 and this list brought up to date; interview guide in `explainers/`
- [x] Assistant cold start (found live 2026-12-12: "Stopped" on the first question after a quiet spell): warm-up when the
  chat opens, a "loading the model" notice, a separate load budget (ADR-0010 update). hc-netd healthcheck is a shell
  check (Node took >5 s to start while the VM was swapping). `npm test` runs 4 files at a time (low RAM made module loads flaky)
- [x] Playwright: `assistant.spec.ts` (setup, sources, loading notice, general mode, help chat page context + warm-up +
  maximize, closing mid-answer), `photos.spec.ts` (gallery thumbnails, viewer arrows/swipe, versions restore, Recently
  deleted), pages.spec adds assistant + costs. Ports can be moved with E2E_API_PORT / E2E_WEB_PORT

## Phase 10 (2026-12-12, owner's list) · ADR-0011, ADR-0012
- [x] Fixes: Images "Launch" buttons look clickable (accent outline); top RAM/CPU/Disk meter has fixed widths; menu
  grouped the AWS way (Compute, Storage, Networking, Security & identity, Management, Monitoring, App integration, AI, Hybrid AWS)
- [x] Users & access (ADR-0011): invite links (one-time, 1/3/7 days, hashed), roles Admin / Read-only, disable = signed out
  at once, sign out, delete, last-admin + self-lockout rails; join page; Read-only banner; API keys follow their owner
- [x] DNS records (ADR-0012): Alias / CNAME live via Docker aliases, A via hosts lines; type-first Create record form
- [x] Auto Scaling groups: CPU target tracking for services, cooldowns, quota back-off, Activity
- [x] Log archive: 03:00 daily → S3 Deep Archive, encrypted with the backup key; `cli.ts logs-decrypt`
- [x] Alarm email via SES (signed with our own SigV4), 20/hour cap, test email; hc-guardrails `ses:SendEmail`
- [x] Assistant hybrid search (BM25 + embeddings, RRF); eval set + 2 crash-loop questions
- [x] Interview template `templates/interview-demo.yaml` (three tiers, SG chain, secret, volume, alarms → topic)
- [x] Runbook: `docs/runbooks/backup-and-recovery.md` (AWS strategy per data kind, HomeCloud mapping, setup, new-laptop DR)
- [x] 👤 Deploy (migrations 10–11) · redeploy hc-guardrails · verify SES addresses (report emails arrive)
- [ ] 👤 Backups: tick every
  volume/bucket, passphrase, drill, log archive on (runbook §3)
- [ ] Later: OIDC sign-in (Authorization Code + PKCE) mapped onto the same roles (ADR-0011)
- [x] Assistant, found live (2026-12-12): hc-ai lost the GPU inside WSL and ran the model on the CPU, stalling the VM
  ("hc-agent stopped"). GPU healthcheck (`nvidia-smi -L`) + hc-api watchdog restart (≤ once / 15 min), 3 GB cap (cold load
  33 s), mapped loads, 30 min keep-alive; ADR-0010 corrected. Eval after Phase 10: 17/17 retrieval, gate gap 0.69 / 0.54
- [x] KMS key choice for SecureString parameters and secrets (Console picker, templates `KeyId`/`KmsKeyId`, `/aws`);
  disabled/unknown keys refused; new versions keep their key (ADR-0007 update)
- [x] Docs: interview guide chapter 16 (Phase 10) + story 6 (the GPU incident); study path stage 8b; numbers refreshed
  (101 unit/API tests, 9 Playwright files / 96 tests per size, 12 ADRs)
- [x] PR #1 final review (2026-12-12): fixed `/aws` ignoring the API key's owner (disabled / Read-only / deleted owners'
  keys kept working; deleted users' keys now removed), Auto Scaling no longer resets a failed service's crash guard,
  GPU watchdog capped at 3 restarts a day, an admin's open invites die with their admin rights, instance/service names
  can't take a DNS record's name, alias reconnects never leave a container off its network, TOTP replay guard keyed by
  id + name (SQLite reuses ids), alarm-email fields no longer refill while typing, CNAME form refuses A records.
  Removed: 7 unused shared exports, 8 unused Console imports, the unused autoscaler decoration, the retired Phase 0
  smoke page (`stacks/smoke.yml`, `config/landing/`)

- [x] Assistant, owner feedback (2026-12-16): stack templates built by code from a form the model fills in and checked before
  they're shown; follow-ups ("yes") keep their context; user guide `docs/guide/` + runbooks indexed, long tables no longer
  cut off (8 % of the docs was missing); Markdown answers with code blocks and Copy; free scrolling while it answers; no
  source list; 4,000-character questions; ADR-0010 update
- [x] Console: the region switch in the top bar is gone (it only hid cards on Overview); search is on the left
- [x] Templates: `KeyId` / `KmsKeyId` accepted by the check; `interview-demo.yaml` uses private addresses across subnets
- [x] Console: one HomeCloud dropdown (`components/select.tsx`) instead of the browser's own, in all 21 places (2026-12-16)
- [x] Hardware → restart: hc-agent (restarts itself on request, counted as back at its next report), hc-ai and hc-updater added;
  the page reports what really happened instead of "is back" after 6 s
- [x] Assistant (2026-12-16): invented `hc` commands are taken out of answers, pasted secrets are hidden from the model and the
  audit log; guide + Access keys tab say how to install the AWS CLI on Windows
- [x] Updates (found live 2026-12-17): an older GitHub build can't replace a newer local deploy any more (version stamps, commit
  time + migrations compared), hc-updater survives replacing itself; ADR-0009 update
- [x] hc-ai deleted by Clean up (found live 2026-12-17): Clean up never removes containers; the watchdog starts a stopped hc-ai;
  restarts get 3 minutes; ADR-0010 update

## Ops: 12-hourly health check (2026-12-14, owner request) · [runbook](runbooks/health-sweep.md)
- [x] hc-api sweep at 00:00 / 12:00 IST: platform containers (state, healthcheck, crashes since last sweep, OOM),
  platform checks (Docker, hc-agent, hc-netd, hc-lb, Console, and internet names when AWS is connected), error-like log lines; safe restarts only (not hc-api / hc-ai / crash loops, ≤ 3 per container a day), validated
- [x] Fix log (settings JSON, no migration) with signature counts; 3rd time in 7 days = escalated (ntfy + "NEEDS YOU"), `ops-clear`
- [x] Report email through SES (same switch/addresses as alarm email); fallback when the Claude run doesn't report
- [x] `ops-*` CLI, `scripts/ops/deploy-local.sh` (fast-forward only, refuses new migrations, rolls back), hc-guardrails `SesIdentity`
- [x] Claude scheduled task `homecloud-health-check` (00:10 / 12:10), prompt in `runbooks/health-sweep-task-prompt.md`
- [x] 👤 SES: address verified, hc-guardrails updated, email on in Settings (reports arrive twice a day since 2026-12-23)
- [x] Found live 2026-12-20…23: after some boots no container could look up internet names (Docker started before WSL's
  name server), so email, AWS and update calls failed while every container looked healthy. Docker now waits for the name
  server (`config/wsl/docker-wait-dns.conf`, installed by `setup-host.ps1`); new health item "internet names"
  (`src/ops/dnscheck.ts`). hc-updater has no internet lookup by design (internal network): the task prompt says so
- [x] hc-sqs runs as the image's own user (`1001:0`): queues survive a restart · `.wslconfig` `guiApplications=false`
  (WSLg's desktop helper crashed every ~105 s, 139 MB per dump)
- [x] Alarm kind "Running on battery" (5 minutes on battery), next to "Battery low" (2026-12-27: the laptop ran flat on 7 of
  8 nights; "Battery low" only fires in the last half hour)

## After Phase 10: smaller features and fixes (2026-12-14 … 2026-12-27)
- [x] Sign-in hardening (2026-12-14): wrong 2FA codes lock for 15 min, doubling up to 24 h, with a phone push; nginx always
  passes the peer address (a client-sent `CF-Connecting-IP` reopened H1)
- [x] Emails as readable HTML with a plain-text fallback (`src/email.ts`): health report, alarms, test
- [x] Settings → Your devices: one row per browser (`hc_device` cookie, tables `devices` + `session_devices`, migration 11,
  `src/auth/devices.ts`); rename, sign out, remove; ended sessions no longer listed; dropped after 30 unused days
- [x] Buckets: create and delete folders; the object count leaves out thumbnails, previews, saved copies and empty folders
- [x] Pushes, emails and share links never use `127.0.0.1` as the Console address (`src/console-url.ts`)
- [x] Smaller fixes: encrypted parameters shown correctly, `hc` accepts secrets starting with "-", stacks with a database
  can be deleted, VPC endpoints use the real subnet network names, one reachability answer
- [x] Docs checked against the code end to end (2026-12-27): user guide, README, this file, ADRs, runbooks, explainers.
  Eval re-run the same day: right doc in the top 5 for 28/28, gate 30/30 on-topic and 6/6 off-topic
