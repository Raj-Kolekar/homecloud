# HomeCloud — session bootstrap

Self-hosted "mini-AWS" on one always-on laptop, **v2**: HomeCloud is its own cloud. hc-api control plane + Console UI
(VPCs, instances/services, buckets, logs/metrics, hardware), plus on/off AWS CloudFormation stacks (ADR-0004…0006).
The v1 design PDF is history and is no longer kept next to the repo.

## Read in this order (cheap → detailed)
1. `docs/02-tasks.md` — **current phase, what's done, what's next** (start here)
2. `docs/v2/02-phase-plans.md` — how the current phase is built (read only that phase's section)
3. `docs/adr/0004…0012` — v2 decisions; don't re-litigate them without a new ADR
4. `design/console-batch1/README.md` — UI tokens, components and screens (Console work only)
5. `docs/v2/00-v2-plan.md` — plain-language overview (only if you need the big picture)
`docs/00-requirements.md` / `01-architecture.md` are **v1**. Use them only for history.

## Workflow per phase
Requirements → Architecture → Tasks → Build → Verify exit criteria → update `02-tasks.md` status.
Each phase must end **demoable** (MVP first, grow later).

## Host facts
- HP Pavilion Gaming 15-ec1xxx · Ryzen 5 4600H · GTX 1650 Ti 4 GB · 477 GB SSD · **7.36 GB RAM usable**
- **Windows 11 Home stays** (ADR-0005). HomeCloud runs in **WSL2 Ubuntu 24.04 + Docker Engine** (no Docker Desktop), VM capped at 4.5 GB
- Workload limit default **2.5 GB**. Platform inside WSL ≈ 1.2 GB. hc-agent (Node, on Windows) provides the real hardware data
- hc-ai (profile `ai`): 3 GB cap (mostly reclaimable page cache), models stay 30 min. WSL can cut a running container off
  the GPU: Ollama then runs on the CPU while still saying "100% GPU". Check with `docker exec hc-ai nvidia-smi -L`; the
  healthcheck + hc-api's `gpuWatch` restart it (ADR-0010). Windows is often short of RAM: don't run heavy jobs in parallel
- Repo is edited on Windows; WSL runs a deploy copy at `~/homecloud` (`git pull`). Never bind-mount from `/mnt/c`

## Code map (Phase 1+)
- `packages/shared` zod contracts · `apps/hc-agent` (Windows, pushes snapshots, long-polls commands) ·
  `apps/hc-api` (Fastify + node:sqlite, in Docker; `src/net/` = VPCs, reconciler, rules, reachability) ·
  `src/compute/` = instances, services, compute reconciler, load-balancer config · `src/storage/` = Garage (SigV4; HomeCloud's versions + thumbnails live under the reserved `.hc/` prefix), share
  links, volumes · `src/monitoring/` = /metrics, alarm evaluator, VictoriaMetrics/Logs/ntfy clients, custom dashboards (one JSON list in
  the settings table, no migration) ·
  `src/appsvc/` = KMS (envelope encryption), Parameter Store, Secrets Manager, SQS (ElasticMQ), SNS, AppConfig, API keys,
  the `/aws` and `/vpce/*` doors · `src/stacks/` = templates, change sets, engine (providers call hc-api's own routes
  in-process) · `src/aws/` = Phase 7 real AWS (SDK v3 behind `AwsApi`, account guard, stacks from `aws/cfn`, burst,
  costs) · `src/backup/` = Phase 8.1 encrypted backups to hc-backup (crypto, engine, drill, routes; restore = CLI) ·
  `src/updates/` + `apps/hc-updater` = Phase 8.2 self-update (CI images on ghcr.io, rollback) · `deploy/bundle.Dockerfile` ·
  `src/assistant/` = Phase 9 Assistant (ADR-0010: Ollama client, docs index in SQLite, chat with gate/tools, eval set, `stackwriter.ts` builds and checks
  stack templates, `answers.ts` checks `hc` commands and hides pasted secrets;
  `hc-ai` runs with the compose profile `ai`; Console: pages/Assistant.tsx, components/HelpChat.tsx + assistant-chat.tsx) ·
  `src/auth/access.ts` = Phase 10 users/roles/invites (ADR-0011; Read-only rule in `viewerRefusal`) · `src/auth/devices.ts` = one row per browser (`hc_device` cookie only identifies it, never signs in) · `src/compute/dns.ts`
  + `autoscaling.ts` and `src/backup/logarchive.ts` = Phase 10 (ADR-0012) · `src/ops/` = 12-hourly health sweep (safe
  restarts only), fix log in settings (3rd repeat in 7 days = escalated, never auto-fixed), report email; `ops-*` CLI;
  Claude scheduled run + `scripts/ops/deploy-local.sh` (runbook `docs/runbooks/health-sweep.md`) · `aws/cfn/` = CloudFormation templates (cfn-lint in CI) · `apps/hc-cli` (`hc`, SigV4 with an API key; signer in `@homecloud/shared/sigv4`, Node only) ·
  `apps/hc-netd` (host-network container, NET_ADMIN: applies hc-api's ruleset to iptables; long-polls `/v1/netd/ruleset`,
  so a rule change is live in well under a second) · `hc-lb` (Traefik, config file from hc-api) ·
  `apps/console` (React + Tailwind v4, nginx) · `stacks/console.yml`
- Subnet bridges use `gateway_mode_ipv4=nat-unprotected` (Docker 28 raw-table drops would block same-VPC traffic);
  `HC-VPC` therefore owns the "nothing new comes in from outside the VPC" guard. Keep that rule when changing `rules.ts`
- Secure values (SecureString, secrets, API-key secrets) never reach SQLite in plain text: always through `Kms.seal/open`
- Auth doors: local agent bearer token (`/v1/agent/*`, `/v1/netd/*`), Console session, SigV4 API keys (only `/v1/stacks` + read-only lists, `/aws`), in-process
  `x-hc-internal` (stack engine), `/vpce/*` (hc-lb header), `/v1/auth/invite/*` (public, token = key, rate-limited), `/share/<token>` (public file link, token = key, audited, not rate-limited).
  Roles (ADR-0011): a new route that only reads data contents must join `VIEWER_NO_READ`; a read-only POST must join
  `VIEWER_MAY_POST`, or Read-only users get 403. Don't widen a door without an ADR
- Real AWS (Phase 7): personal account only, never the work account; nothing calls AWS unless the key's account equals
  `HC_AWS_ACCOUNT_ID`. Never run deploys against real AWS yourself: the owner presses Deploy. Tests use `fakeAwsCloud`
- Backups (ADR-0008): never overwrite live data from code; restores go to `/data/restore/<run>/` and the owner swaps.
  The backup passphrase is never stored or logged
- Updates (ADR-0009): after the bootstrap, the live stack runs from `~/homecloud-deploy/<sha>/` (installed by hc-updater);
  `~/homecloud` stays the git checkout. Deploy from the laptop only with `scripts/ops/deploy-local.sh`: it stamps the version, so the
  Updates page can't replace it with an older build. A version with new migrations is never installed without the owner's click
- Every reconcile loop needs a guard: crash-loop limits (instances 5, services 10 per 5 min → `failed`) and no endless
  retries on errors. A failing DB/Docker call must not repeat every few seconds forever
- `npm test` · `npm run typecheck` · Node 26 runs `.ts` directly: **erasable syntax only** (no enums/parameter properties)
- To test uncommitted work in WSL, copy the tree to a scratch dir (tar, excluding node_modules) and build there; don't touch `~/homecloud`
- Keep LF line endings: when a script rewrites files on Windows, open with `newline=''` (a CRLF `.sh` breaks in WSL)
- The hc-api DB is the user's real data: create test users only in a throwaway DB, or delete them afterwards

## Console rules (owner feedback, 2026-12-09)
- **Polling only through `usePoll`** (`apps/console/src/poll.ts`): fixed interval, no overlap, pauses when hidden, drops
  late answers. Never put fetched data in an effect's deps (that caused a ~70 req/s storm). Background refreshes must
  never overwrite what the user is typing
- **Forms never make people guess**: invalid field → red border + short reason under it (`Field error=…`, `fieldCls`),
  a one-click fix where possible; a disabled main button always has its reason next to it (`FormFooter problem=…`).
  Validation rules live in `packages/shared` so the Console and hc-api say the same words
- Phones are a primary screen: tables get a card layout under 640 px; tabs scroll sideways instead of wrapping
- **Playwright only when the owner asks** (2026-12-10: runs were taking too much time). `tests/e2e` is the suite (own
  throwaway stack, laptop + phone sizes, request-storm and overflow checks); CI runs it, allowed to fail. Don't add specs,
  run `npm run e2e` or take Playwright screenshots unless asked; unit tests + typecheck are still expected
- Dropdowns: `Select` from `components/select.tsx` (same children as `<select>`); never a native `<select>`
- Layouts: standard and aligned. Settings-style pages = one column of sections (title/description left, controls right)
- Big boxes, charts and tiles use `Panel` (`components/panel.tsx`): collapse, maximize, and a corner grip to resize like AWS
  Console Home widgets (width snaps to the grid's columns, height free, saved per box id; double-click = default).
  Give each page's boxes a common id prefix and a `ResetLayout` button. Charts must use the `height` Panel passes in.
  Grids of boxes use `PanelGrid` (8 px rows + dense packing so short boxes stack beside tall ones, ⠿ grip to move,
  blue outline while resizing/moving); every child of a PanelGrid must be a Panel (or use `usePanelSize` + `measureRef`)
- Create forms pass `summary` to `SlideOver`: a sticky Summary card on the right with the main button (AWS launch pages)
- Element CSS defaults go in `@layer base` (theme.css): unlayered rules beat Tailwind utilities
- hc-api logs any request slower than 300 ms as `slow request` with its route; check `docker logs hc-api | grep slow`

## Rules
- Pin image tags; never `:latest`.
- No container publishes ports on `0.0.0.0`. Bind to `127.0.0.1` only; devices reach it through `tailscale serve` (Windows).
- Every service: `restart: unless-stopped`, healthcheck, `mem_limit`, non-root where possible.
- Secrets live in gitignored chmod-600 `secrets/*.env` files made by `scripts/setup-secrets.sh` / `aws-credentials.sh`
  (SOPS + age was planned, never set up). Never commit them; secure values in the DB always go through KMS.
- Never `git push` from the agent; prepare commits locally and hand the push command to the user.
- Git: remote is GitHub `Raj-Kolekar/homecloud` (private; the README is written so it can be made public). **Work happens on `dev`**; `main` only moves when the user merges
  (e.g. a PR dev → main). Commit to `dev` only, and only when the user asks. CI = GitHub Actions (`.github/workflows/`).
- New tech choice → new ADR in `docs/adr/` (copy `0000-template.md`).
