# HomeCloud

**Your own mini-AWS on one always-on laptop.** HomeCloud is a small cloud you run yourself. Its Console looks
like AWS, and from it you create VPCs and subnets, launch instances and services, make S3-style buckets, read logs
and metrics, and watch the laptop's hardware. Anything too heavy for the laptop runs on real AWS as
CloudFormation stacks that you switch on and off. There are no open inbound ports: your devices connect over Tailscale.

Runs on **Windows 11 + WSL2** (Ubuntu 24.04 inside, Docker Engine), so there's no reinstall (ADR-0005).

| Phase | Scope | Status |
|---|---|---|
| 0 | Windows host: WSL2, Docker, Tailscale, power, boot task | ✅ done |
| 1 | Console + Hardware (hc-agent, hc-api, login, Overview) | ✅ done |
| 2 | Networks: VPCs, subnets, security groups | 🟡 built and tested; your demo pending |
| 3 | Compute: instances, services, load balancer | ✅ accepted |
| 4 | Storage: buckets, volumes | ✅ accepted |
| 5 | Monitoring: logs, metrics, alarms, audit | ✅ accepted |
| 6 | App services (Parameter Store, Secrets Manager, KMS, SQS, SNS, AppConfig) + templates + `hc` CLI + GPU workloads | 🟡 built and tested; your deploy + demo pending |
| 7 | Hybrid AWS (on/off CloudFormation stacks, burst EC2 on the tailnet, costs and budget) | 🟡 built and tested; your account setup + demo pending |
| 8 | Extras, one at a time: **8.1 Backups** (encrypted, nightly, to hc-backup) · **8.2 Updates from the Console** (CI images, rollback) 🟡 built, your setup pending · then K3s, functions, local AI, SnapVault… | 🟡 |

## Docs
- [Plan in plain words, with diagrams](docs/v2/00-v2-plan.md) · [all diagrams on one page](docs/v2/diagrams.html)
- [Phase plans](docs/v2/02-phase-plans.md): how each phase is built
- [Tasks & status](docs/02-tasks.md): **what to do next**
- [ADRs](docs/adr/): decisions (v2: 0004 control plane, 0005 Windows + WSL2, 0006 hybrid AWS)
- [Console UI design](design/console-batch1/README.md): Batch 1 handoff from Claude Design

## Quick start (Phase 0)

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
docker compose -f stacks/smoke.yml up -d --wait   # → http://127.0.0.1:8080 in a Windows browser
```

**3. Windows again:** log in to Tailscale and turn on *Run unattended*. Then:
```powershell
tailscale serve --bg --https=443 http://127.0.0.1:8080   # smoke page on your phone
.\scripts\windows\verify-host.ps1
```

## Phase 1: run the Console

**Inside WSL** (`~/homecloud`, after `git pull`):
```bash
./scripts/phase1-secrets.sh                                   # once: shared token for hc-agent
docker compose -f stacks/console.yml up -d --build --wait
docker compose -f stacks/console.yml exec -it hc-api node src/cli.ts create-admin --username <you>
```

**On Windows** (PowerShell as administrator, in the repo folder):
```powershell
.\scripts\windows\setup-host.ps1                              # registers the HomeCloud-Agent task
Start-ScheduledTask HomeCloud-Agent
tailscale serve reset; tailscale serve --bg --https=443 http://127.0.0.1:3000
```
Open `https://<laptop>.<tailnet>.ts.net` on your phone, sign in, and scan the QR code with an authenticator app.

## Developing
```bash
npm install                 # once, on Windows
npm test                    # unit + API tests (node --test)
npm run typecheck
npm run dev:console         # Vite on 127.0.0.1:5173 (proxies /api to :3001)
```
hc-api and hc-agent run their TypeScript directly on Node 26 (type stripping): no build step, but only
erasable syntax (no enums, namespaces or constructor parameter properties).

## First push (run yourself)
```bash
git remote add origin https://github.com/<you>/homecloud.git
git push -u origin main
```
