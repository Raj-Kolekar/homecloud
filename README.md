# HomeCloud

**My own mini-AWS, running on an old gaming laptop.**

[![ci](https://github.com/Raj-Kolekar/homecloud/actions/workflows/ci.yml/badge.svg?branch=dev)](https://github.com/Raj-Kolekar/homecloud/actions/workflows/ci.yml)

HomeCloud turns one always-on laptop into a small cloud with an AWS-style Console. From it you create VPCs and
subnets, launch instances and load-balanced services, keep files in S3-compatible buckets, store secrets encrypted
with KMS, watch metrics, logs and alarms, and deploy all of it from CloudFormation-style templates. When the laptop
isn't enough, it switches real AWS resources on and off in my own account, behind a least-privilege IAM user and a
budget guard. A local AI assistant on the laptop's GPU answers questions about the system from its own design docs.
It has no open inbound ports: my devices reach it over Tailscale.

<!-- Demo video: in GitHub's README editor, drag HomeCloud-demo.mp4 onto this line to embed it, or link the LinkedIn post. -->

![Overview](docs/img/readme/overview.jpg)

## What it does

| AWS idea | In HomeCloud | Built with |
|---|---|---|
| VPC, subnets, security groups | Real isolated networks with firewall rules and a reachability checker | Docker bridge networks + iptables (applied by `hc-netd`) |
| EC2, ECS + ALB | Instances from images and sizes; services with N copies, health checks, rolling updates, self-healing | Docker Engine API + Traefik |
| S3, EBS | Buckets with quotas, access keys and expiring share links; a photo gallery with a full-screen viewer (HEIC too), versioning and "Recently deleted"; volumes that outlive instances | Garage (S3-compatible), thumbnails made in the browser, libheif (WebAssembly) |
| CloudWatch | Metrics, logs, custom dashboards, alarms that push to my phone | VictoriaMetrics, VictoriaLogs, Vector, ntfy |
| KMS, Secrets Manager, Parameter Store | Envelope encryption; nothing secret is stored in plain text | local-kms + AES-256-GCM data keys |
| SQS, SNS, AppConfig | Queues, topics with fan-out, versioned config | ElasticMQ + own API |
| CloudFormation | Templates with `Ref`, `GetAtt`, `Sub`, change-set previews, rollback | Own stack engine |
| IAM access keys, AWS CLI | API keys with scopes, signed exactly like AWS (SigV4); the `hc` CLI and `aws --endpoint-url` both work | Own SigV4 signer and verifier |
| Hybrid cloud | On/off CloudFormation stacks in my real AWS account, burst EC2 that stops itself at 23:00, costs and budget | AWS SDK v3, Cost Explorer, Budgets |
| Backup, CI/CD | Nightly encrypted backups to S3 with a restore drill; self-updates from CI with health checks and rollback | GitHub Actions, ghcr.io, `hc-updater` |
| Amazon Q | An assistant on every page: answers "why/how does HomeCloud…" from its own docs with numbered sources, checks live status with read-only tools, and handles greetings and basic questions | Ollama on the GPU (qwen2.5:3b), RAG with embeddings in SQLite |

## Screenshots

| | |
|---|---|
| ![Hardware](docs/img/readme/hardware.jpg) | ![Create VPC](docs/img/readme/create-vpc.jpg) |
| ![Photos bucket](docs/img/readme/photos-bucket.jpg) | ![Metrics](docs/img/readme/metrics.jpg) |
| ![Create stack](docs/img/readme/create-stack.jpg) | ![AWS stacks](docs/img/readme/aws-stacks.jpg) |
| ![Updates](docs/img/readme/updates.jpg) | |

Screens are from the demo stack (sample data), recorded with the Playwright script in [tests/demo](tests/demo).

## Architecture

```mermaid
flowchart LR
  subgraph Devices["My devices (Tailscale)"]
    B[Browser / phone]
    CLI[hc CLI · aws CLI]
  end
  subgraph Laptop["Windows 11 laptop"]
    AG[hc-agent<br/>real hardware]
    subgraph WSL["WSL2 · Docker Engine"]
      NG[Console<br/>React · nginx]
      API[hc-api<br/>Fastify · SQLite]
      NETD[hc-netd<br/>iptables]
      LB[hc-lb<br/>Traefik]
      ST[Garage S3 · VictoriaMetrics/Logs<br/>KMS · SQS · ntfy]
      W[(My instances<br/>and services)]
      UPD[hc-updater]
      AI[hc-ai<br/>Ollama on the GPU]
    end
  end
  AWS[(My AWS account<br/>CloudFormation stacks)]
  GH[GitHub Actions<br/>images on ghcr.io]
  B --> NG --> API
  CLI --> NG
  AG -- snapshot every 2 s --> API
  API --> NETD
  API --> LB --> W
  API --> ST
  API -- questions --> AI
  API -- least-privilege IAM --> AWS
  GH --> UPD -- install, health check, rollback --> API
```

`hc-api` is the control plane: it stores the desired state in SQLite and reconcile loops make Docker, iptables,
Traefik and Garage match it, the same pattern Kubernetes controllers use.

## Engineering highlights

- **Reconcile loops with guards.** Every loop has crash-loop limits (instances 5, services 10 restarts in 5 minutes,
  then `failed`), backs off on errors instead of retrying forever, and slows down when nothing is changing.
- **Security by design, then reviewed.**
  - Four separate auth "doors": Console session with TOTP 2FA, SigV4 API keys with scopes, an in-process token for
    the stack engine, and a header token for VPC endpoints.
  - CSRF header, strict CSP, sandboxed downloads, and a timing-safe compare for every token.
  - Secrets only ever touch disk encrypted, through KMS.
  - A full security review fixed a login-limit bypass, stored XSS through shared files, a path-encoding auth bypass
    and an iptables injection. Each one has a regression test.
- **Safe operations.**
  - Updates install only images CI built and tested; a failed health check rolls back automatically, and database
    migrations wait for my click.
  - Backups are encrypted on the laptop (AES-256-GCM) before they reach S3, and the passphrase is never stored.
    Restores go to a separate folder; they never overwrite live data.
- **Real AWS, carefully.** Nothing calls AWS unless the access key belongs to the expected account. The IAM user's
  rights come from a guardrails stack (least privilege), behind a $10 budget alarm. Cost Explorer is read once a day
  because each call costs money.
- **Performance on 7 GB of RAM.** The core platform fits in about 1.2 GB (the optional Assistant adds ~1.3 GB while a model is loaded, and unloads when idle). All polling goes through one hook (fixed
  interval, no overlap, pauses in hidden tabs) after I found and fixed a 70 requests/second storm.
- **A measured local AI assistant.** On a 4 GB GTX 1650 Ti: 35 tokens/s, 2.7 GB of VRAM, about 8 s per answer. An
  evaluation set measures it: the right doc is in the top 5 for 16/16 questions, and the off-topic cut-off (0.61) was set
  from measured scores, not guessed. Answers cite their sources; tools are read-only.
- **Tested.** 91 unit and API tests (`node --test`) run against fake Docker, AWS, Garage, metrics stores and Ollama. 28
  Playwright browser tests run at laptop and phone sizes, including request-storm and layout-overflow checks.
- **Decisions written down.** [Ten ADRs](docs/adr/) record each major choice, for example why the laptop stays on
  Windows with WSL2 instead of Linux, and why it uses Compose instead of Kubernetes.

## Tech stack

TypeScript everywhere (Node 26 runs it directly, no build step) · React 19 + Tailwind v4 · Fastify 5 + `node:sqlite` ·
zod contracts shared by the API and the Console · Docker Engine on WSL2 · Traefik · Garage · VictoriaMetrics ·
VictoriaLogs · Vector · ElasticMQ · ntfy · AWS SDK v3 + CloudFormation · GitHub Actions + ghcr.io · Playwright ·
Tailscale · Ollama (qwen2.5:3b, nomic-embed-text) · libheif (WebAssembly)

## How I built it

I designed it phase by phase (requirements → architecture → tasks → build → verify) and built it with an AI pair
programmer, Claude Code. [CLAUDE.md](CLAUDE.md) is the brief it works from. I made the design decisions, reviewed
the code, ran every phase on the real laptop and debugged it there: Docker 28's firewall changes, WSL2 networking,
IAM policies that returned 403 at midnight.

**What I learned:** <!-- In your own words, 3–4 lines. For example: -->
- Networking finally made sense once I had to build VPC isolation myself with bridges and iptables.
- Running things is mostly about the unhappy paths: crash loops, retries, rollbacks, restores.
- IAM and least privilege are much clearer when your own resources hand you a 403.

## Status

| Phase | Scope | Status |
|---|---|---|
| 0 | Windows host: WSL2, Docker, Tailscale, power, boot task | ✅ |
| 1 | Console + hardware (hc-agent, hc-api, sign-in with 2FA, Overview) | ✅ |
| 2 | Networking: VPCs, subnets, security groups, reachability | ✅ |
| 3 | Compute: instances, services, load balancer | ✅ |
| 4 | Storage: buckets, volumes, share links | ✅ |
| 5 | Monitoring: metrics, logs, dashboards, alarms, audit log | ✅ |
| 6 | App services (Parameter Store, Secrets Manager, KMS, SQS, SNS, AppConfig), templates, `hc` CLI | ✅ |
| 7 | Hybrid AWS: on/off CloudFormation stacks, burst EC2, costs and budget | ✅ |
| 8 | Encrypted backups with restore drill · self-update from CI with rollback · photo gallery with versioning | ✅ |
| 9 | AI Assistant on the GPU: RAG over the docs with sources, read-only tools, help chat on every page | ✅ |
| Next | Public apps through Cloudflare Tunnel · "what would this cost on AWS?" · hybrid search for the Assistant | 🔜 |

## Docs
- [Plan in plain words, with diagrams](docs/v2/00-v2-plan.md) · [all diagrams on one page](docs/v2/diagrams.html)
- [Phase plans](docs/v2/02-phase-plans.md): how each phase is built
- [Tasks & status](docs/02-tasks.md)
- [ADRs](docs/adr/): the decisions and their trade-offs
- [Explainers](docs/explainers/): each phase explained for non-experts (HTML and PDF)
- [Interview guide](docs/explainers/HomeCloud-Interview-Guide.pdf) · [LLMs, RAG and agents study guide](docs/explainers/HomeCloud-LLM-Agents-Study-Guide.pdf)
- [Console UI design](design/console-batch1/README.md)

## Run it yourself

It needs Windows 11 with WSL2 (Ubuntu 24.04) and about 8 GB of RAM.

**1. Windows** (PowerShell **as administrator**, in the repo folder):
```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\windows\setup-host.ps1 -DryRun   # shows what would change
.\scripts\windows\setup-host.ps1           # applies it; reboot if it asks, then run it again
wsl --install -d Ubuntu-24.04              # create your Linux user (any name)
```

**2. Inside WSL** (`wsl -d Ubuntu-24.04`):
```bash
sudo cp "/mnt/c/Users/<you>/Desktop/Personal Project/homecloud/config/wsl/wsl.conf" /etc/wsl.conf
exit                                        # then on Windows: wsl --shutdown, and open WSL again
sudo apt update && sudo apt install -y git ansible
git clone "/mnt/c/Users/<you>/Desktop/Personal Project/homecloud" ~/homecloud && cd ~/homecloud
cp ansible/inventory.example.ini ansible/inventory.ini
(cd ansible && ansible-playbook site.yml -K)
./scripts/verify-host.sh
./scripts/phase1-secrets.sh                                   # once: shared token for hc-agent
docker compose -f stacks/console.yml up -d --build --wait
docker compose -f stacks/console.yml exec -it hc-api node src/cli.ts create-admin --username <you>
```

**3. Windows again:** sign in to Tailscale and turn on *Run unattended*, then:
```powershell
.\scripts\windows\setup-host.ps1                              # registers the HomeCloud-Agent task
Start-ScheduledTask HomeCloud-Agent
tailscale serve --bg --https=443 http://127.0.0.1:3000
```
Open `https://<laptop>.<tailnet>.ts.net` on your phone, sign in, and scan the QR code with an authenticator app.

## Developing
```bash
npm install                 # once, on Windows
npm test                    # unit + API tests (node --test)
npm run typecheck
npm run dev:console         # Vite on 127.0.0.1:5173 (proxies /api to :3001)
npm run e2e                 # Playwright, on its own throwaway stack
```
hc-api and hc-agent run their TypeScript directly on Node 26 (type stripping): there's no build step, but only
erasable syntax is allowed (no enums, namespaces or constructor parameter properties).

---
No license: you're welcome to read it and learn from it. Please ask before reusing it.
