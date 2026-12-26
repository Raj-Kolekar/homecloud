# HomeCloud v2: your own mini-AWS, explained simply

> **Status:** Approved 2026-12-08 → ADR-0004 (v2), ADR-0005 (keep Windows + WSL2), ADR-0006 (hybrid AWS).
> Build steps: [02-phase-plans.md](02-phase-plans.md) · checklist: [../02-tasks.md](../02-tasks.md) · UI design: `../../design/console-batch1/`.

> **Plan vs. what was built (read this first).** This overview was written *before* building (2026-12-08). The ideas
> hold, but some details changed during the build. Where this page and the code disagree, the code, the ADRs
> (0004–0012) and [../02-tasks.md](../02-tasks.md) are right. The main differences:
> - **Logs and alarms:** Vector ships logs (not Fluent Bit); hc-api evaluates alarms itself (not vmalert).
>   VictoriaMetrics keeps **30 days**, VictoriaLogs **7 days**.
> - **Subnets:** every subnet is a normal Docker bridge (`gateway_mode_ipv4=nat-unprotected`). A *data* subnet has
>   no internet because hc-netd's `HC-VPC` chain drops anything leaving the VPC. Private subnets do have outbound internet.
> - **Templates** use AWS-style type names: `HC::EC2::VPC`, `HC::EC2::Subnet`, `HC::ECS::Service`, `HC::S3::Bucket`…
>   (see `templates/web-demo.yaml`).
> - **S3 endpoint** is `http://127.0.0.1:3900`; share links are HomeCloud tokens at `/share/<token>`; volume sizes are
>   soft quotas (checked every 60 s).
> - **AWS:** hc-api deploys through change sets; auto-stop at 23:00 applies to the burst EC2 only; the labs stack is
>   Lambda only.
> - **Eco mode** switches Windows to its Power saver mode (it doesn't pause services). Separately, container stats are
>   read every 60 s instead of 15 s while the laptop runs on battery. "Updates" means HomeCloud's own updates
>   (Phase 8.2), not OS updates.
> - **Built after this plan:** 8.1 encrypted backups, 8.2 self-updates, 8.3 photos and versioning, Phase 9 (the AI
>   Assistant on the GPU, ADR-0010) and Phase 10 (users and roles, DNS records, Auto Scaling, log archive, alarm email), then a health check of HomeCloud itself every 12 hours with a report by email. Queues use ElasticMQ (SQS-compatible), not NATS/Valkey.

> **Companion file:** [01-claude-design-prompt.md](01-claude-design-prompt.md), a ready-to-paste prompt for designing the Console UI.

---

## 1. The idea in 30 seconds

- Your **laptop is a small cloud region** called `home-1`. It's always on, free and private.
- You run it from a **web Console that looks like the AWS Console**. There you create networks (VPCs),
  launch instances, make buckets, read logs and keep an eye on the hardware.
- The Console's "brain" is **hc-api**. It remembers what you asked for and keeps reality matching it.
  That's the same trick AWS, ECS and Kubernetes use.
- Anything too heavy or too fiddly for the laptop runs on **real AWS**. It's always built with
  **CloudFormation** and switched **on and off from the same Console**, so you only pay for the hours you use.
- Everything is **code**: Ansible for the host, YAML templates for HomeCloud resources and CloudFormation
  for AWS. If a disk dies or an AWS account ends, you rebuild everything from Git.

![The big picture](img/01-big-picture.svg)

---

## 2. What changes from v1

v1 used open-source stand-ins to *host one app* (SnapVault). v2 turns HomeCloud into a *cloud provider*,
and apps (including SnapVault) become things you launch on top of it.

| | v1 | v2 |
|---|---|---|
| Main goal | Host SnapVault with AWS-like parts | **Build the cloud itself**: Console + control plane + services |
| How you use it | SSH + Compose files | **Console UI**, `hc` CLI, YAML templates |
| Networking | Fixed Docker networks | **VPCs and subnets you create**, with CIDR checks |
| Logs / metrics | Prometheus + Loki + Tempo + Grafana (heavy) | **VictoriaLogs + VictoriaMetrics**, shown inside the Console (light) |
| S3 | MinIO (licence changed in 2025) | **Garage** (small, S3-compatible) |
| Login | Keycloak (≈ 0.5 GB RAM) | Console login + 2FA, reachable over Tailscale only. Keycloak becomes an optional extra later |
| CI/CD | GitLab runner on the laptop (≈ 1.5 GB) | GitHub Actions hosted runners. **Not on the laptop** |
| AWS | Not used | **Hybrid**: CloudFormation stacks you switch on/off |
| RAM used by the platform | ≈ 5.5 GB | **≈ 1.2 GB inside WSL2**, which leaves ≈ 2.5 GB for your workloads (Windows keeps ≈ 2.9 GB) |

| Host OS | Wipe Windows → Ubuntu Server | **Keep Windows 11**, run Ubuntu inside **WSL2** (ADR-0005) |

**What we keep from v1:** Ansible + Docker + Tailscale (now inside or beside WSL2), the rules in `CLAUDE.md`
(pinned image tags, no `0.0.0.0` ports, memory limits, secrets outside Git) and the ADR habit.

---

## 3. What runs where: laptop or AWS?

![What runs where](img/02-what-goes-where.svg)

**Simple rule:** if it's cheap and simple to run locally, it goes on the laptop. If it needs a real
public IP, more RAM than we have, or a real managed AWS service, it goes on AWS. AWS resources are
created with CloudFormation and deleted after use.

---

## 4. How it's built: the layer cake

![Layers](img/03-layers.svg)

There are only six layers. You touch the top one, and each layer only talks to the one below it.

### The one idea that makes it all work: "wish vs reality"
1. You say what you **want**, for example "2 copies of web, size t.micro, in subnet public". This is the **desired state**.
2. hc-api saves that wish in a small database (SQLite).
3. A loop called the **reconciler** wakes up every few seconds and compares the wish with what's really running.
4. If they differ, it fixes reality: it starts, stops or replaces containers.

That's the whole secret behind ECS, Kubernetes and CloudFormation. You'll build a small version yourself.

![Click flow](img/05-click-flow.svg)

**Every resource gets an AWS-style ID.** For example, `vpc-7f3a91b2`, `subnet-2b81c0d4`, `i-0c44de19`,
`svc-5e1f0a77`; buckets are identified by their name. This makes the Console feel like AWS. (Full `hrn:…` names and
tags on every resource were planned and not built: only VPCs take tags, ADR-0004.)

---

## 5. Networking: VPC, subnets and CIDR in plain words

- **CIDR** is a way to write a *block of addresses*. `10.10.0.0/16` means "all addresses from 10.10.0.0 to
  10.10.255.255", which is 65,536 of them. `/24` is 256 addresses.
- **VPC** is your own private network, one big CIDR block.
- **Subnet** is a slice of the VPC. A public subnet is reachable through the load balancer, a private one
  can only call out, and a data subnet has no internet at all.
- **Security group** is a list of rules like "allow port 5432 only from the private subnet".

![CIDR plan](img/04-network-cidr.svg)

### How we "fake" a VPC on one laptop
| AWS thing | What HomeCloud actually does |
|---|---|
| VPC `10.10.0.0/16` | A record in hc-api. It reserves the block and refuses any new VPC that overlaps it (IPAM) |
| Subnet `10.10.1.0/24` | A Docker bridge network created with exactly that subnet |
| Private / data subnet | A Docker bridge per subnet. Private subnets can reach out to the internet; a *data* subnet can't, because hc-netd's `HC-VPC` rule drops anything leaving the VPC |
| Security group | Firewall rules that hc-api works out and hc-netd applies (iptables chains `HC-VPC` and `HC-SG-<subnet>`, jumped to from `DOCKER-USER`) |
| Internet gateway / ELB | Traefik is the only door in. It's reachable on Tailscale, and later through Cloudflare if you want public apps |
| Route 53 | Names like `web-1.home.internal` that answer inside the subnet (Docker network aliases); the DNS page lists them and lets you add Alias, CNAME and A records (Phase 10) |

The plan avoids clashes on purpose: the laptop uses `10.10.x`, AWS uses `10.20.x`, and Tailscale joins
them, so later an instance on the laptop can talk to an EC2 instance in AWS. (Built: the burst EC2 advertises
`10.20.0.0/16` to the tailnet; routing from AWS back into the home VPCs was not set up, ADR-0006.)

> Honest limit: this is a teaching simulation of a VPC on **one** machine. It behaves the same way
> (isolation, CIDRs, rules), but it's not a real multi-host network. Phase 7 gives you the real thing on AWS.

---

## 6. Compute: instances and services (EC2 and ECS)

**Instance (EC2-style):** one container that you start, stop, reboot and terminate. You pick an
*image* (our "AMI", e.g. `ubuntu:24.04`, `nginx:1.27-alpine`) and a *size*:

| Size | CPU | RAM | Use for |
|---|---|---|---|
| `t.nano` | 0.25 core | 128 MB | tiny tools |
| `t.micro` | 0.5 core | 256 MB | small web apps |
| `t.small` | 1 core | 512 MB | APIs, small DBs |
| `t.medium` | 2 cores | 1 GB | heavier apps |
| `g.small` | 2 cores + GPU | 1.5 GB | GTX 1650 Ti jobs |

hc-api **refuses to launch** something that would break the RAM budget. That's your "service quota".

**Service (ECS-style):** "always keep *N* copies of this running". You get:
- **desired count** (scale 1 → 3 with a slider),
- **health checks** (an unhealthy copy gets replaced),
- **rolling deploy** (update the image one copy at a time),
- a **load balancer** (Traefik spreads traffic across the copies).

**Kubernetes:** we don't run K3s because of RAM. It was an idea for a Phase 8 "EKS-lite" extra and has not been built.

---

## 7. Storage: buckets and volumes (S3 and EBS)

- **Buckets** are served by **Garage**, a small S3-compatible server that stores files on the SSD.
  Anything that speaks S3 works with it, including the real `aws` CLI:
  `aws s3 cp photo.jpg s3://photos/ --endpoint-url http://127.0.0.1:3900`.
- The Console gets a **file browser** (upload, download, delete), **share links** that expire and a
  **size quota per bucket**.
- **Volumes** are Docker volumes with a (soft) size limit. Attach one to an instance like an EBS disk.
- **Disk budget:** 477 GB SSD with 169 GB used when this was planned. About 200 GB was meant for HomeCloud data;
  nothing enforces a total, but the Console shows usage per bucket and volume.
- **Off-site backup:** a nightly copy of the important data to an S3 bucket on AWS that moves to Glacier
  after 30 days (cents per month).

> Decided: **Garage** (v2.1.0 runs today). The reasons are in ADR-0004.

---

## 8. Logs and metrics: our own CloudWatch

![Logging](img/06-logging.svg)

| CloudWatch feature | HomeCloud version | Where you see it |
|---|---|---|
| Log groups / streams | VictoriaLogs, one stream per instance or service | Console → **Logs**: search, filter, live tail |
| Metrics | VictoriaMetrics + hc-agent (Windows host) + docker stats (containers) | Console → **Metrics & dashboards** |
| Alarms | Rules hc-api checks every 30 s, e.g. "laptop RAM > 90% for 5 min" or "a service has missing copies" | Console → **Alarms**, plus a push to your phone (ntfy) |
| Dashboards | Graphs built into the Console: an automatic one, and custom ones you make | Console → **Metrics & dashboards** → Custom dashboards |
| CloudTrail | hc-api writes every action to an audit log | Console → **Audit log** |

Metrics are kept 30 days and logs 7 days; the monitoring containers are capped at about 0.55 GB of RAM together.

---

## 9. Hardware page: managing the laptop itself

What you can *see* and *do* from the Console (as built):

| See (live) | Do (with a confirm dialog) |
|---|---|
| CPU % per thread, power mode | **Eco mode**: switch Windows to its Power saver mode |
| RAM: Windows, the WSL2 VM, and the workload limit | **CPU profile**: Power saver, Balanced or Performance |
| Disk: used, free, the WSL disk, SSD health | **Clean up**: delete unused images and old build cache (never containers) |
| GPU (GTX 1650 Ti): use, VRAM, temperature | **Restart a platform service** |
| Battery %, charging, on-battery alert (it's your UPS) | **Reboot / shut down the host** (type the hostname to confirm) |
| Network: in/out, Tailscale status | **Set limits**: max RAM / CPU for all workloads |
| Uptime, Windows, WSL kernel and Docker versions | (HomeCloud's own updates are on the **Updates** page) |

> On Windows, this data comes from **hc-agent**, a small Node program on Windows (WSL2 only sees its own VM).
> It offers a few allow-listed actions and never a general "run any command" door. CPU temperature
> isn't shown (Windows exposes it poorly, ADR-0005). The battery charge limit is an HP BIOS setting, shown read-only.

---

## 10. Templates: CloudFormation for your own cloud

You describe a whole setup in one YAML file, using the **same syntax as CloudFormation**, so you learn
CloudFormation twice for the price of once.

```yaml
# shortened from templates/web-demo.yaml (the real one also has a secret, a parameter, a queue and a flag)
Description: Small web app with a bucket
Resources:
  DemoVpc:
    Type: HC::EC2::VPC
    Properties: { Name: demo-vpc, CidrBlock: 10.50.0.0/16 }
  WebSubnet:
    Type: HC::EC2::Subnet
    Properties: { VpcId: !Ref DemoVpc, Name: public, CidrBlock: 10.50.1.0/24, Type: public }
  Web:
    Type: HC::ECS::Service
    Properties: { Name: demo-web, Image: traefik/whoami:v1.10.3, Size: t.nano, DesiredCount: 2, SubnetId: !Ref WebSubnet, Port: 80 }
  Photos:
    Type: HC::S3::Bucket
    Properties: { BucketName: demo-files, QuotaGiB: 1 }
Outputs:
  Url: { Value: !GetAtt Web.Url }
```

```bash
hc stack deploy web-demo -f templates/web-demo.yaml   # creates everything
hc stack list                                          # like aws cloudformation list-stacks
hc stack delete web-demo                               # removes everything it made
```

The Console shows stacks with status (`CREATE_IN_PROGRESS → CREATE_COMPLETE`), events and outputs,
just like AWS.

---

## 11. Hybrid AWS: real cloud, switched on only when needed

![AWS on/off](img/07-aws-on-off.svg)

### What we use AWS for
1. **Burst compute:** a spot EC2 instance that joins your Tailscale network. It shows up in the Console
   like any other instance, but it's marked `region: ap-south-1`.
2. **Off-site backups:** an S3 bucket that moves to Glacier.
3. **Learning labs:** Lambda, API Gateway, SQS, RDS and ALB (only the Lambda lab is built so far). Each one is its own stack that you create, play with and delete the same day.
4. **The real VPC:** the same CIDR ideas from section 5, now with a real Internet Gateway and route tables.

### How the Console controls AWS
- hc-api uses the AWS SDK to call **CloudFormation** (change sets: create, review, execute; `DeleteStack`) and
  **EC2** (`StartInstances` / `StopInstances`).
- The templates live in `aws/cfn/*.yaml` in Git, so a new AWS account is one click (or one command) away.
- **Least privilege:** a dedicated IAM user (`homecloud`) that can only use stacks named `hc-*` and start or stop
  instances tagged `project=homecloud`. Its key is in `secrets/aws.env` on the laptop (file mode 600, never in Git);
  SOPS was planned and not used (ADR-0006).

### Money safety (set this up first)
- **AWS Budgets** e-mails you at 50%, 80% and 100% of a monthly limit you choose. It's free.
- **Auto-stop:** the burst EC2 instance is stopped at 23:00 (Asia/Kolkata) every night.
- **Cost page** in the Console: this month's spend, the forecast, and what's running *right now* with its cost per hour.
  We cache the data once a day, because the Cost Explorer API charges per request.
- **Cost traps** we avoid by design: NAT Gateway, EKS, idle public IPv4 addresses and forgotten load balancers.

> **About new accounts:** CloudFormation makes moving to a new AWS account easy. But opening new accounts
> just to get fresh free credits can break AWS's terms. The safer plan is to keep one account after the
> credits end and stay near $0 by deleting stacks you aren't using. The templates work either way.

---

## 12. Memory budget

![RAM budget](img/09-ram-budget.svg)

---

## 13. Proposed tech choices (each becomes an ADR before it's built)

> Built differently (ADR-0004 notes): `fetch` to the Docker proxy instead of `dockerode`, `node:sqlite`, HomeCloud's own
> Tailwind components instead of shadcn/ui and TanStack Query, and Traefik reads a config file that hc-api writes
> instead of discovering containers.

| Part | Proposal | Why |
|---|---|---|
| hc-api | **TypeScript (Node.js LTS) + Fastify**, `dockerode`, AWS SDK v3, SQLite | One language for the API, UI and CLI; small; good Docker and AWS libraries |
| Console | **React + Vite**, TanStack Query, a component kit (e.g. shadcn/ui) | Fast to build, easy to style like the Claude Design output |
| CLI | `hc`, a small TypeScript CLI that calls hc-api | Mirrors `aws` CLI habits |
| Gateway / LB | Traefik v3 | Already in v1; discovers containers on its own |
| S3 | Garage (ADR vs SeaweedFS / MinIO) | Light, S3-compatible |
| Logs / metrics / alarms | VictoriaLogs, VictoriaMetrics, Vector, alarms evaluated by hc-api, hc-agent metrics, docker stats | Lowest RAM for the features |
| Phone alerts | ntfy | Tiny, self-hosted push |
| Access | Tailscale only + Console login with 2FA | Zero open ports, as in v1 |
| Docker access | Only hc-api talks to Docker, through a socket proxy that allows only the API calls it needs | Whoever holds the Docker socket is root, so we keep it locked down |
| AWS IaC | CloudFormation YAML in `aws/cfn/` | Your requirement; portable to any account |

If you'd rather use Python (FastAPI) or Go for hc-api, that's fine. It's the only big decision that
changes how the code looks.

---

## 14. Roadmap

![Roadmap](img/08-roadmap.svg)

| Phase | You'll be able to… | Demo that proves it |
|---|---|---|
| 0 · Host | Use the rebuilt laptop (from v1) | `verify-host.sh` all green |
| 1 · Console + Hardware | Log into the Console over Tailscale and see the laptop live | CPU, RAM, temperature and GPU update every 2 s; stop/start a container |
| 2 · Networks | Create VPCs and subnets; overlapping CIDRs are rejected | A container in the `data` subnet can't reach the internet |
| 3 · Compute | Launch instances and services and scale them | Kill a container and it comes back; scale 1 → 3 behind Traefik |
| 4 · Storage | Create buckets and volumes with quotas | Upload in the UI, list with `aws s3 ls --endpoint-url …` |
| 5 · Monitoring | Search logs, see graphs, set alarms, read the audit log | CPU alarm sends a push to your phone |
| 6 · App services + Templates + CLI | Parameter Store, Secrets Manager, KMS, SQS, SNS, AppConfig; build or remove whole setups from one YAML file | data subnet reads a secret via an endpoint; `hc stack deploy` / `delete` of `web-demo` |
| 7 · Hybrid AWS | Run CloudFormation stacks from the Console with budget guards | Start burst EC2 → it joins `10.20.x` → ping from home → Stop → cost shown |
| 8 · Extras | Encrypted backups, self-updates, photos with versioning (built; more ideas below) | One demo per extra |
| 9 · Assistant | Ask a local AI model on the GPU about HomeCloud | Ask "why WSL2?" and get a cited answer |
| 10 · Platform additions | Users and roles with invites, DNS records, Auto Scaling, log archive, alarm email | Invite a Read-only user, then disable them; a service scales on CPU |

**Extras menu (Phase 8):**
- **Functions (Lambda-lite):** run a container on an event (bucket upload, schedule, HTTP call).
- **Queues (SQS-lite):** built in Phase 6 with ElasticMQ.
- **K3s (EKS-lite):** a real Kubernetes cluster you can switch on next to Docker.
- **Local AI (Bedrock-lite):** built: the Assistant (Phase 9), and an Ollama image for your own workloads (a 4 GB GPU
  fits ~3B-parameter models).
- **Public apps:** Cloudflare Tunnel from v1 to put one app on the internet safely.
- **"What would this cost on AWS?"** Each resource shows the price of the matching AWS service.
- **SnapVault:** deploy the v1 reference app *onto* HomeCloud with a template, as the final proof.

---

## 15. Decisions you need to make

1. **OS:** ✅ keep Windows + WSL2 (ADR-0005).
2. **RAM upgrade to 16 GB?** Optional, and the biggest cheap win (workloads 2.5 → ≈ 10 GB).
3. **hc-api language:** TypeScript (ADR-0004 default; say so before Phase 1 if you want Python or Go).
4. **AWS region:** `ap-south-1` (ADR-0006 default).
5. **Monthly AWS budget alarm:** $10 (ADR-0006 default).

## 16. Next steps once you approve
1. ✅ ADR-0004…0006 written; `docs/02-tasks.md` rewritten; Batch 1 UI design saved in `design/console-batch1/`.
2. ✅ Phase 0 (Windows host), then Phase 1 (hc-agent + hc-api + Console + Hardware).
3. ✅ Phases 2 to 10 are built too; status in [../02-tasks.md](../02-tasks.md).
