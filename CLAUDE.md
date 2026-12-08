# HomeCloud — session bootstrap

Self-hosted "mini-AWS" on one always-on laptop, **v2**: HomeCloud is its own cloud. hc-api control plane + Console UI
(VPCs, instances/services, buckets, logs/metrics, hardware), plus on/off AWS CloudFormation stacks (ADR-0004…0006).
The v1 PDF (`../HomeCloud_Design.pdf`) is history. **Don't re-read it.**

## Read in this order (cheap → detailed)
1. `docs/02-tasks.md` — **current phase, what's done, what's next** (start here)
2. `docs/v2/02-phase-plans.md` — how the current phase is built (read only that phase's section)
3. `docs/adr/0004…0006` — v2 decisions; don't re-litigate them without a new ADR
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
- Repo is edited on Windows; WSL runs a deploy copy at `~/homecloud` (`git pull`). Never bind-mount from `/mnt/c`

## Code map (Phase 1+)
- `packages/shared` zod contracts · `apps/hc-agent` (Windows, pushes snapshots, long-polls commands) ·
  `apps/hc-api` (Fastify + node:sqlite, in Docker) · `apps/console` (React + Tailwind v4, nginx) · `stacks/console.yml`
- `npm test` · `npm run typecheck` · Node 26 runs `.ts` directly: **erasable syntax only** (no enums/parameter properties)
- To test uncommitted work in WSL, copy the tree to a scratch dir (tar, excluding node_modules) and build there; don't touch `~/homecloud`
- The hc-api DB is the user's real data: create test users only in a throwaway DB, or delete them afterwards

## Rules
- Pin image tags; never `:latest`.
- No container publishes ports on `0.0.0.0`. Bind to `127.0.0.1` only; devices reach it through `tailscale serve` (Windows).
- Every service: `restart: unless-stopped`, healthcheck, `mem_limit`, non-root where possible.
- Secrets only via SOPS + age (`secrets/*.enc.env`). Plaintext `.env` files are gitignored.
- Never `git push` from the agent; prepare commits locally and hand the push command to the user.
- Git: remote is GitHub `Raj-Kolekar/homecloud` (private). **Work happens on `dev`**; `main` only moves when the user merges
  (e.g. a PR dev → main). Commit to `dev` only, and only when the user asks. CI = GitHub Actions (`.github/workflows/`).
- New tech choice → new ADR in `docs/adr/` (copy `0000-template.md`).
