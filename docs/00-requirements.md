# 00 · Requirements

> **⚠ v1 document.** Superseded where ADR-0004/0005/0006 say so. The current plan is `docs/v2/` (00-v2-plan, 02-phase-plans).

## Vision
A single-node, self-hosted platform on a spare laptop that provides AWS-style building blocks
(compute, routing, identity, object storage, DB, cache, messaging, secrets, observability, CI/CD,
backups) using open-source equivalents, with **zero inbound ports**. The reference app **SnapVault**
exercises every block end to end.

> Resume pitch: Designed and operate a self-hosted, zero-trust "mini-AWS" platform on commodity
> hardware — SSO, S3-compatible storage, event-driven processing, full observability and GitLab
> CI/CD — with no inbound ports exposed.

## Goals / Non-goals
| Goals | Non-goals |
|---|---|
| Public HTTPS app with SSO, served from the laptop | High availability (we design for fast *recovery*) |
| Zero inbound ports on router and laptop | Multi-tenant hosting of other people's data |
| Each AWS concept mapped to a working equivalent | AWS cost parity (stretch only) |
| One-command deploy from Git, rollback < 2 min | Kubernetes on day one (Phase 5) |
| Dashboards + alerts per service; restore drill passes | Serving large video publicly |

## Functional requirements
| ID | Requirement | Phase |
|---|---|---|
| FR-01 | Host is reproducibly provisioned by one Ansible run | 0 |
| FR-02 | Admin access (SSH, admin UIs) only over Tailscale | 0 |
| FR-03 | Public traffic enters only via Cloudflare Tunnel → Traefik | 1 |
| FR-04 | SSO via Keycloak (OIDC, Auth Code + PKCE) | 1 |
| FR-05 | Platform data services: Postgres, Valkey, MinIO, NATS JetStream | 1 |
| FR-06 | SnapVault: sign in, presigned-POST upload (JPEG/PNG/WebP ≤ 10 MB) | 2 |
| FR-07 | Async thumbnails: MinIO event → NATS → idempotent worker, DLQ after 5 tries | 2 |
| FR-08 | Paginated, cached gallery (keyset pagination, Valkey cache-aside); owner-only delete | 2 |
| FR-09 | Other users' images return 404 (anti-BOLA) | 2 |
| FR-10 | GitLab CI: test → build (SHA tag) → scan → push → deploy → smoke → auto-rollback | 3 |
| FR-11 | Metrics, logs, traces (Prometheus/Loki/Tempo/Grafana) + alerts to phone | 3 |
| FR-12 | restic 3-2-1 backups (USB + Backblaze B2), monthly restore drill | 4 |
| FR-13 | Migrate to K3s + Helm + Argo CD | 5 |

## Non-functional requirements
| ID | Quality | Target |
|---|---|---|
| NFR-01 | Availability | Best effort ~99%; containers `unless-stopped`; battery = UPS |
| NFR-02 | Security | Zero inbound ports, SSO everywhere, least privilege, segmented networks, no plaintext secrets in Git |
| NFR-03 | Performance | API p95 < 300 ms (cached gallery); upload → thumbnail p95 < 5 s |
| NFR-04 | Scalability | Vertical only; stateless API/worker so K3s scaling works later |
| NFR-05 | Recoverability | RPO 24 h, RTO 2 h |
| NFR-06 | Cost | ~₹0 software; electricity + domain only |
| NFR-07 | Footprint | Must fit **8 GB RAM lite profile** (≈ 5.5 GB used, no parallel CI jobs) |

## Success criteria (how we prove it)
| Criterion | Proof |
|---|---|
| No inbound ports | External port scan of public IP shows nothing; no router port forwards |
| SSO end to end | Login / refresh / logout work; API rejects expired or wrong-audience tokens |
| Fast thumbnails | p95 < 5 s, one Tempo trace API → MinIO → NATS → worker |
| Observable | Dashboard per service; alert within 5 min of stopping a container |
| Safe delivery | Merge to main auto-deploys; failing smoke test rolls back < 2 min |
| Recoverable | Monthly restore from B2 onto clean VM passes |

## Constraints & risks
- One machine = SPOF → mitigated by backups + Ansible rebuild.
- 7.4 GB RAM → lite profile (smaller Keycloak heap, Tempo optional, 7-day retention).
- Battery on charge 24/7 → set charge limit if BIOS supports it; monitor thermals/SSD.
- MinIO licensing changed in 2025 → verify before Phase 1; fallback Garage/SeaweedFS (ADR when decided).
- A Docker-capable CI runner on the host = root on the host → protected, project-only runner.
