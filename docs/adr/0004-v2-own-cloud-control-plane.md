# ADR-0004: v2. HomeCloud becomes its own cloud (Console + hc-api control plane)

- **Status:** Accepted
- **Date:** 2026-12-08
- **Phase:** all (v2)
- **Amends:** ADR-0002 (capacity budget), ADR-0003 (how workloads are run)

## Context
v1 used open-source stand-ins to host one app (SnapVault). The owner wants to *build and operate* a cloud:
create VPCs and subnets, launch instances and services, make buckets, read logs and metrics, and control the
hardware, all from one AWS-like UI. Plain-language plan: `docs/v2/00-v2-plan.md`. UI design (Batch 1):
`design/console-batch1/`.

## Options considered
1. **Keep v1** (Compose + Grafana + Keycloak, SnapVault as the product). There's no "cloud" to operate, and the platform alone needs ≈ 5.5 GB.
2. **Existing panel** (Portainer, Proxmox, OpenStack). Portainer has no VPC/CIDR/stack concepts. The others are too heavy for 8 GB.
3. **Our own small control plane (hc-api) + Console**, with light platform services. It's more code, but that's the learning goal.

## Decision
Option 3, with these building blocks:

| Part | Choice | Notes |
|---|---|---|
| Control plane | **hc-api**: desired state in SQLite + reconciler loop (~5 s) driving the Docker API | Only component that changes infrastructure; writes an audit log for every mutating call |
| Language | **TypeScript**: Node.js LTS (26.x, installed by setup-host.ps1) + Fastify + zod, `dockerode`, `better-sqlite3`, AWS SDK v3 (Phase 7) | One language for API, Console, CLI and host agent. Change only through a new ADR |
| Console | **React + Vite + Tailwind + shadcn/ui**, Lucide icons, Inter + JetBrains Mono | Build pixel-close to `design/console-batch1/README.md` (tokens are in there) |
| CLI | `hc` (TypeScript), Phase 6 | Same REST API as the Console |
| Templates | CloudFormation-syntax YAML with `HC::*` resource types, Phase 6 | Change sets, events, outputs |
| Host agent | **hc-agent** (Node, runs on the host OS), read-mostly hardware data + a few allow-listed actions | Needed because hc-api runs inside WSL2 (ADR-0005) |
| Gateway / LB | Traefik v3 | Phase 3 |
| S3 | **Garage**, single node | MinIO's community edition was cut back in 2025. Garage has no bucket notifications or versioning. Re-check at the start of Phase 4 |
| Logs / metrics / alarms | **VictoriaLogs + VictoriaMetrics + vmalert**, Fluent Bit, ntfy for phone push | Replaces Prometheus/Loki/Tempo/Grafana. 7-day retention. Grafana optional |
| Login | Local admin user, password (argon2) + TOTP, session cookie, reachable only over Tailscale | Keycloak/SSO is deferred to an extra. The design's "Sign in with HomeCloud SSO" copy changes to "Sign in" |
| Docker access | Only hc-api, through a docker-socket-proxy that allows only the endpoints it needs | Whoever holds the Docker socket is effectively root |
| Repo layout | pnpm workspace: `apps/hc-api`, `apps/console`, `apps/hc-agent`, `apps/hc-cli`, `packages/shared` | Vitest, ESLint, Prettier |

Resource IDs follow AWS style (`vpc-…`, `subnet-…`, `sg-…`, `i-…`, `svc-…`, `bkt-…`, `vol-…`, `stk-…`), with an HRN
`hrn:homecloud:home-1:<service>:<type>/<id>` and tags. v2 phases: 0 Host · 1 Console + Hardware · 2 Networks ·
3 Compute · 4 Storage · 5 Monitoring · 6 Templates + CLI · 7 Hybrid AWS · 8 Extras.

## Consequences
- v1 Phases 1–5 are superseded. SnapVault becomes a Phase 8 workload, deployed with a template.
  `00-requirements.md` and `01-architecture.md` are v1 and carry a banner.
- Platform services are still Compose stacks (ADR-0003). *Workloads* are created by hc-api through the Docker API.
- No CI runner on the laptop. Code lives on **GitHub** (private repo), and CI uses **GitHub Actions** hosted runners (changed from GitLab, 2026-12-08).
- The RAM budget is in ADR-0005.

## Implementation notes (Phase 1, 2026-12-09)
Small deviations from the table above, made while building. None changes the direction.

| Planned | Built | Why |
|---|---|---|
| pnpm workspaces | **npm workspaces** | Node 26 no longer ships corepack; npm needs no extra tool |
| Vitest | **`node --test`** | Built into Node, runs `.ts` directly; no dependency |
| `better-sqlite3`, argon2 | **`node:sqlite`**, **scrypt** + RFC 6238 TOTP from `node:crypto` | No native modules to compile on Windows or Alpine |
| shadcn/ui, TanStack Query | **Own Tailwind v4 primitives** from the design tokens, plain hooks + SSE | The design is fully custom; fewer dependencies |
| `dockerode` | **`fetch` to docker-socket-proxy** | The proxy speaks plain HTTP; no client library needed |
| hc-api calls hc-agent | **hc-agent pushes** snapshots and long-polls for commands | The agent never listens on a port. hc-api is published only on `127.0.0.1:3001` (for the agent) and the Console on `127.0.0.1:3000` |
| SOPS for the agent token | **`secrets/hc.env`** (gitignored, `chmod 600`) + `%LOCALAPPDATA%\HomeCloud\agent.token` | One local token; SOPS + age arrives with the first cloud secret (AWS keys, Phase 7) |

Node runs TypeScript by **type stripping**: no build step for hc-api/hc-agent, but only erasable syntax is allowed
(no parameter properties, enums or namespaces; `tsconfig.base.json` sets `erasableSyntaxOnly`).

### Console palette v2 (2026-12-09, owner feedback)
The Batch 1 colours (near-black + neon green as the action colour) and the light theme were not liked. The Console now
uses calm slate surfaces with **one indigo accent** (`--primary`/`--accent`) for buttons, links, selection and charts;
green / amber / red mean **status only**; green / orange stay the **home-1 / AWS** region colours. Light theme: white
cards with soft shadows on a light grey page. Tokens live in `apps/console/src/theme.css` and override the handoff README.

### Phase 2 notes (2026-12-09)
| Planned | Built | Why |
|---|---|---|
| Subnet = plain Docker bridge network | Bridge with **`com.docker.network.bridge.gateway_mode_ipv4=nat-unprotected`** | Docker 28 adds a raw-table `DROP` for every container ("only from its own bridge") that runs **before** any filter rule, so subnets of one VPC could never talk. `nat-unprotected` drops that guard; hc-netd's `HC-VPC` chain adds it back as "new connections into a subnet only from its own VPC" (proved: other VPC → subnet blocked both ways). The reconciler treats a network without this mode as drift |
| Firewall written by hc-api | **hc-netd** (host network, `NET_ADMIN`) pulls the rendered ruleset and runs `iptables-restore --noflush` into its own chains | hc-api keeps no extra privileges; the ruleset is a pure function with a hash, so "in sync" is easy to show. *Update 2026-12-16:* event-driven: hc-netd sends the hash it runs and hc-api holds the request until the rules differ (long poll, 25 s), instead of asking every 5 s. A local check every 10 s keeps the jumps on top (Docker restarts give no event) |
| Reachability "analyzer" | **Real probe**: busybox listener + dialer containers, real TCP connect | The answer is what the firewall actually does, not a simulation |
| hc-netd image built normally | `build.network: host` for hc-netd | `apk` inside BuildKit's default network hung under WSL mirrored mode |

### Phase 3 notes (2026-12-09)
| Planned | Built | Why |
|---|---|---|
| Traefik with the Docker provider (labels) | Traefik **file provider**; hc-api writes `/lb/dynamic.yml` into a shared volume | Traefik needs no Docker socket at all, and hc-api already knows every copy and its IP |
| Health checks by Docker | Traefik's HTTP health checks; hc-api reads UP/DOWN from Traefik's API (allowed only from HomeCloud's Docker pool) | Works for images without a shell (e.g. whoami); one source of truth for "can this copy serve" |
| Rolling update | Surge +1 when the quota allows, else stop one old copy first; each retired copy is drained from the LB 4 s before it stops | 243 requests during a rollout, 0 failed |
| "Connect" web terminal | Not built | Needs `EXEC` on the Docker guard; revisit with its own ADR |
| DNS (Route 53) | Docker network aliases inside a subnet + a records page | Cross-subnet names need a real DNS server (later phase) |

### Phase 4–5 notes (2026-12-10)
| Planned | Built | Why |
|---|---|---|
| S3 presigned URLs for sharing | hc-api **share tokens** at `/share/<token>` (hashed, expiry, revocable, counted), served through the Console address | Presigned URLs break behind `tailscale serve` (Host rewrite); this needs no new port for the phone |
| AWS SDK for S3 | **SigV4 in `node:crypto`** (checked against the AWS documentation example) | No dependency; we only need list/put/get/delete |
| Per-owner Garage keys | hc-api's own key **imported** from `secrets/hc.env`; user keys created per bucket, secret shown once, never stored | Secrets stay in one file; nothing secret lands in the database |
| Fluent Bit tailing `/var/lib/docker/containers` | **Vector `docker_logs`** through the Docker guard | No host mounts, and container labels (`hc.*`) come for free |
| vmalert + Alertmanager | **Alarm evaluator inside hc-api** (30 s, OK/PENDING/ALARM/NO DATA, history) | Two fewer containers for one user's handful of alarms; same MetricsQL |
| Full eco mode | Only the stats interval drops (15 s → 60 s) on battery | The rest needs Phase 8's labs/retention jobs |

## Update 2026-12-12: built differently (final review)
Recorded here so this ADR and the code agree:
- **Reconcile loops:** network every 5 s; compute every 3 s while something is changing and every 12 s when settled,
  plus an immediate run after every API change (performance review 2026-12-12).
- **IDs:** AWS-style prefixes `vpc-`, `subnet-`, `sg-`, `i-`, `svc-`, `vol-`, `stack-`; buckets are identified by name.
  Only VPCs take tags. HRNs were planned and not built.
- **Retention:** VictoriaMetrics keeps 30 days, VictoriaLogs 7 days.
- **Secrets files:** SOPS + age was never set up; `secrets/*.env` are gitignored files with mode 600 (ADR-0006 update).
- **Bucket versioning:** Garage has none, so hc-api keeps its own saved versions under the reserved `.hc/` prefix
  (10 versions, 30 days, "Recently deleted"; Phase 8.3).
- **Docker access exceptions:** Vector also reads through the socket proxy (logs), and hc-updater mounts the raw socket
  to run compose (ADR-0009).
