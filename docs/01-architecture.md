# 01 · Architecture

> **⚠ v1 document.** Superseded where ADR-0004/0005/0006 say so. The current plan is `docs/v2/` (00-v2-plan, 02-phase-plans).

## System context
```mermaid
flowchart LR
  U[Users<br/>browser/phone] -- HTTPS --> CF[Cloudflare edge<br/>DNS · TLS · WAF]
  CF <-. outbound tunnel .-> CFD[cloudflared]
  A[Admin] -. WireGuard .-> TS[Tailscale]
  subgraph Laptop["Spare laptop = 'region'"]
    CFD --> P[HomeCloud platform]
    TS --> P
  end
```
The laptop only dials **out**. Admin surfaces are reachable only over Tailscale.

## Runtime (target, end of Phase 2)
```mermaid
flowchart TB
  CFD[cloudflared] --> T[Traefik]
  T -- "/" --> W[Web SPA · nginx]
  T -- "/api" --> API[API · validates JWT]
  T -- "auth.*" --> KC[Keycloak]
  T -- "s3.* (presigned)" --> M[MinIO]
  API --> PG[(PostgreSQL)]
  API --> V[(Valkey)]
  M -- ObjectCreated --> N[NATS JetStream]
  N --> WK[Worker · thumbnails]
  WK --> M
  WK --> PG
```

## AWS → HomeCloud map
| AWS | HomeCloud | Phase |
|---|---|---|
| EC2/ECS/Fargate | Docker Compose (→ K3s) | 0 / 5 |
| VPC · SG · NACL | Docker networks + UFW | 0 / 1 |
| Client VPN · SSM | Tailscale | 0 |
| CloudFormation/CDK | Ansible + Compose + Terraform (Cloudflare) | 0 / 1 |
| Internet Gateway | Cloudflare Tunnel | 1 |
| CloudFront · ACM · WAF · Route 53 | Cloudflare | 1 |
| ALB · API Gateway | Traefik v3 | 1 |
| Cognito | Keycloak | 1 |
| RDS · ElastiCache | PostgreSQL 17 · Valkey 8 | 1 |
| S3 + events | MinIO + bucket notifications | 1 |
| SQS/SNS/Kinesis | NATS JetStream | 1 |
| Lambda | Queue-driven worker | 2 |
| Secrets Manager/KMS | SOPS + age | 1 |
| CloudWatch · X-Ray · Synthetics | Prometheus · Loki · Tempo · Grafana · Uptime Kuma | 3 |
| CodePipeline · ECR | GitLab CI + self-hosted runner + registry | 3 |
| AWS Backup · Glacier | restic → USB + Backblaze B2 | 4 |

## Host layers
`Hardware (8 GB, SSD, Ethernet, battery-UPS)` → `Ubuntu Server 24.04 (LUKS, UFW, unattended-upgrades, lid-ignore, Tailscale)` → `Docker Engine + Compose v2` → `Compose stacks`.

## Networks (security zones)
| Network | Members | Notes |
|---|---|---|
| edge | cloudflared, Traefik | only public path |
| app | Traefik, web, api, keycloak, oauth2-proxy, grafana, kuma, minio | app tier |
| data | postgres, valkey, nats, minio, api, worker, keycloak | `internal: true` (no egress) |
| obs | prometheus, loki, tempo, alloy, grafana, exporters, api, worker | `internal: true` |

**Port rule:** Docker bypasses UFW, so no container binds `0.0.0.0`. Admin ports bind to the Tailscale IP or `127.0.0.1`.

## Public hostnames (Cloudflare, proxied, Terraform-managed)
| Host | Route | Exposure |
|---|---|---|
| app.&lt;domain&gt; | `/` web, `/api` api | public |
| auth.&lt;domain&gt; | Keycloak (no `/admin`) | public |
| s3.&lt;domain&gt; | MinIO S3 API | public, presigned only |
| grafana/kuma/minio-console/traefik | admin entrypoint on Tailscale IP | VPN + oauth2-proxy SSO |

Rate limiting keys on `CF-Connecting-IP` (all traffic arrives from cloudflared).

## Identity (Keycloak)
Realm `homecloud` · client `snapvault-web` (public, PKCE S256) · audience mapper `aud=snapvault-api` ·
client `oauth2-proxy` (confidential, groups claim) · access token 5 min, refresh rotation · admins need OTP.
API checks: RS256 via cached JWKS, exact `iss`, `aud ∋ snapvault-api`, `azp = snapvault-web`, exp/nbf ±60 s.

## SnapVault data model
```sql
CREATE TYPE image_status AS ENUM ('PENDING','READY','FAILED');
CREATE TABLE users (id uuid PRIMARY KEY, oidc_sub text UNIQUE NOT NULL, email text,
  created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE images (id uuid PRIMARY KEY, owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  object_key text UNIQUE NOT NULL, thumb_key text, status image_status NOT NULL,
  size_bytes bigint NOT NULL, created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX images_owner_created ON images (owner_id, created_at DESC, id DESC);
CREATE TABLE processed_events (event_id text PRIMARY KEY, processed_at timestamptz NOT NULL DEFAULT now());
```
API: `POST /api/v1/uploads` (presigned POST, 5 min) · `GET /api/v1/images?limit&cursor` · `GET/DELETE /api/v1/images/{id}` · `/healthz` `/readyz` · `/metrics` (obs only).
Key details: presigned **POST** (enforces size/type); presign with the **public** S3 host (two S3 clients).
Cache: `gallery:{uid}:v{ver}:{cursor}` TTL 120 s, invalidate via `INCR gallery_ver:{uid}`.
Events: stream `UPLOADS` (7 d), durable pull consumer `thumbnailer` (AckWait 30 s, MaxDeliver 5), DLQ `UPLOADS_DLQ`.
Worker idempotency: `event_id = bucket+key+ETag`, deterministic `thumbs/{imageId}.webp`, `processed_events` insert + status update in one tx.

## Lite capacity profile (8 GB) — ADR-0002
| Component | Budget |
|---|---|
| OS + Docker | 1.0 GB |
| Edge (cloudflared, Traefik, oauth2-proxy) | 0.25 GB |
| Keycloak (small heap) | 0.5 GB |
| App (web, api, worker) | 0.4 GB |
| Data (Postgres, Valkey, MinIO, NATS) | 0.9 GB |
| Observability (no Tempo by default, 7-day retention) | 0.9 GB |
| Kuma + runner + one CI job | 1.5 GB |
| **Total** | **≈ 5.5 GB** — no parallel jobs |

## Repository layout
```
homecloud/
├── ansible/      host provisioning (Phase 0)
├── terraform/    Cloudflare DNS + tunnel (Phase 1)
├── stacks/       one Compose file per stack (smoke, edge, identity, data, app, observability)
├── config/       traefik, alloy, prometheus rules, dashboards, landing page
├── secrets/      *.enc.env (SOPS) only
├── apps/         api/ worker/ web/ (Phase 2)
├── scripts/      verify-host.sh, backup.sh, restore.sh, rollback.sh
└── docs/         requirements, architecture, tasks, adr/
```
