# ADR-0009: HomeCloud updates itself from CI-built images (Console button + nightly window)

- **Status:** Accepted
- **Date:** 2026-12-10
- **Phase:** 8.2 (owner request: "I don't want to manually deploy every time… I will do all the things with the UI")

## Context
Every change so far reached the laptop by hand: `git pull` + `docker compose up --build` in WSL (~75 s of CPU per build).
The owner wants updates from the Console: see what's new, press Update, or let a nightly window do it, with no terminal.

## Options considered
1. **Build on the laptop from a git checkout** (deploy key): same as today, just triggered by a button. Uses the laptop's
   CPU for every build; rollback means rebuilding the old version.
2. **CI-built images from GitHub's registry (ghcr.io)**, plus a small **bundle image** with the compose files: the laptop
   only downloads; rollback is switching back to images already on disk. Needs one read-only token.
3. **Watchtower-style auto-pull**: updates images blindly, doesn't know about compose files, health or migrations.

## Decision
Option 2 (owner's pick).
- CI (after typecheck + tests pass) publishes `ghcr.io/<owner>/homecloud/{hc-api,console,hc-netd,hc-updater,bundle}`
  tagged with the commit sha and the branch name. Images carry `org.opencontainers.image.revision` and `hc.migrations`
  (how many database migrations the version has). The bundle holds the repo's runtime files (stacks/, aws/, scripts/)
  and `CHANGES.txt` (recent commits). Only this token is needed: a **classic GitHub token with only `read:packages`**.
- **`hc-updater`** (new container) does the work, because hc-api can't replace itself mid-request:
  pull → extract the bundle to `~/homecloud-deploy/<sha>/` (secrets linked, never copied) → DB snapshot
  (`/data/pre-update/pre-update-<sha12>.db`, the last 5 kept) → `docker compose up -d --wait --no-build` for everything except itself → health check
  (hc-api `/healthz`, every healthcheck) → on failure, **roll back** to the previous deploy folder (images still local).
  It replaces itself last. Keeps the last 3 deploy folders.
- It has the Docker socket (compose needs it) but no published port, sits only on the internal `hc-control` network,
  answers only hc-api (shared `HC_UPDATER_TOKEN`), and runs a fixed set of commands; a sha is the only input (hex-checked).
- The GitHub token is stored KMS-sealed by hc-api and handed to the updater per operation; the updater logs in with a
  throw-away Docker config and deletes it afterwards.
- **Database changes are never automatic**: if the new version has more migrations than the running one, the nightly
  window skips it (phone push), and the Console asks the owner to confirm "includes database changes" before Update.
- Schedule (hc-api): Off / Notify only / Install nightly at HH:MM (default 03:30, after the 02:00 backup); channel `dev` or
  `main`.

## Consequences
- One last manual deploy brings in hc-updater; after that, updates are Console-only.
- The running stack moves from `~/homecloud` (git checkout, still used for development) to `~/homecloud-deploy/<sha>`.
- CI needs `packages: write` (GITHUB_TOKEN) to publish; pushing to `dev` publishes `dev` images.
- The updater is privileged (Docker socket). That's inherent to "deploy from a UI"; it's kept small, unreachable from
  outside, token-guarded and input-checked.

## Update 2026-12-17: never back in time
- Found live: at 00:06 "Update now" replaced a local deploy (commit from 00:01, 11 migrations) with GitHub's newest finished build,
  a day older (10 migrations). The Console lost a day of features; the data was fine. Causes:
  1. "Newer" meant "a different commit", compared with what the updater itself had installed last, six days before. Deploys made
     from the laptop (`deploy-local.sh`) don't go through the updater, so it didn't know about them.
  2. Only *more* migrations were checked, never fewer.
- Now every image carries its commit and commit time (`HC_REVISION`, `HC_COMMITTED`; CI and `deploy-local.sh` set them) and hc-api
  reports them on `/healthz`. The updater compares with what really runs. A version made from an earlier commit, or that knows
  fewer migrations than the database has, is not "new", never installed at night, and refused. "Go back" may install an older
  commit, but never one that is behind the database.
- A running version without a stamp (a plain `docker compose up --build`) can't be compared: the Console says so, and the nightly
  window only notifies.
- A failed update over a local deploy goes back to `~/homecloud`, not to the updater's last own install.
- hc-updater replaces itself through a short-lived helper container. Before, `compose` ran inside the container it was stopping, so
  the swap died half-way and no updater was left running.
- `deploy-local.sh` notices when the live stack runs another version than its checkout, and then rebuilds all four parts.
