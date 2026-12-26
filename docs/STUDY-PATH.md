# Study path: know HomeCloud well enough to defend it

This is the order to learn HomeCloud's own docs before an interview. Each stage builds on the one before it. Work
through it with the docs open on one side and the code on the other. Don't move on until you can answer that stage's
"say it out loud" questions **without looking**.

**How long:** about 16 hours of focused study, split into 9 stages plus 8b (Phase 10). One or two stages a day works well.

**Where the files are:** explainers are in [`docs/explainers/`](explainers/), each as HTML (read in a browser) and PDF
(read on a phone). Decisions are in [`docs/adr/`](adr/). The interview script is
[`HomeCloud-Interview-Guide.pdf`](explainers/HomeCloud-Interview-Guide.pdf).

**What to skip:** `docs/00-requirements.md`, `docs/01-architecture.md` and ADR-0001…0003 are v1 history. The design
changed (ADR-0004, ADR-0005). Read them only to tell the "how the plan changed" story in stage 9.

## How to study each stage (the method)

1. **Read** the listed sections, in order.
2. **Open the code** that's listed and find the exact lines the doc describes. Interviewers trust "I'll show you the
   line" far more than a description.
3. **Say it out loud** with the doc closed, as if to an interviewer: what it does, why it's built that way, what it
   costs, what you'd change. Record yourself on your phone once per stage and listen back.
4. **Draw it.** Every stage has one picture you should be able to draw on a whiteboard in under two minutes.
5. **Quiz yourself with the Assistant** (Console → Assistant). It answers from these same docs, and
   checking its answers against the code is good practice too.

---

## Stage 1 · The whole picture (1 h)

**Goal:** a 30-second pitch and a 2-minute walkthrough you can give in your sleep.

- Read: [README.md](../README.md) top to bottom.
- Read: Interview guide, chapters 1–3 (how to use it, the system on one page, **the numbers to memorise**).
- Read: [v2/00-v2-plan.md](v2/00-v2-plan.md) (the plain-language overview).
- Open: [`stacks/console.yml`](../stacks/console.yml). It lists every service HomeCloud runs. Count them; know each
  one's job in one line.

**Draw:** the system diagram from Interview guide chapter 2 (laptop → WSL2 → Docker → hc-api + Console + the
services; Tailscale in front; AWS on the side).

**Say it out loud:**
- What is HomeCloud, in 30 seconds? Why build it instead of just using AWS?
- Name every container and its AWS equivalent.
- The numbers: RAM (7.4 GB laptop, 4.5 GB VM, ~1.2 GB platform, 2.5 GB workload limit), tests, migrations, ADRs.

## Stage 2 · The host and why it's Windows + WSL2 (1 h)

**Goal:** defend the most questioned decision: "why not just install Linux?"

- Read: [phase-0 explainer](explainers/phase-0.html) (WSL2, Docker, Tailscale, the boot task, bumps we hit).
- Read: [ADR-0005](adr/0005-keep-windows-wsl2-host.md) (keep Windows, run in WSL2) and the "Decision" part of
  [ADR-0004](adr/0004-v2-own-cloud-control-plane.md) (HomeCloud becomes its own cloud).
- Read: [networking-basics explainer](explainers/networking-basics.html), sections 1–8 (IPs, CIDR, subnets, ports,
  127.0.0.1 vs 0.0.0.0). This is the foundation for stage 4, so don't skip it.
- Open: `scripts/` (host checks) and the `ports:` lines in `stacks/console.yml`: every one is `127.0.0.1:…`.

**Draw:** Phone → Tailscale → Windows (`tailscale serve`) → WSL2 VM → Docker → Console.

**Say it out loud:**
- Why WSL2 and not bare-metal Ubuntu? What did you give up? (ADR-0005 "Consequences")
- Why does nothing listen on 0.0.0.0? How does your phone reach the Console with no open ports?
- What does Tailscale do, and what would you change to make it public (the Cloudflare Tunnel option)?

## Stage 3 · The control plane: hc-api, the agent, sign-in (1.5 h)

**Goal:** explain the heart of the system: one API that owns the desired state and loops that make it true.

- Read: [phase-1 explainer](explainers/phase-1.html) (hc-agent, hc-api, signing in, how one click travels).
- Read: Interview guide chapter 5 (control plane and reconcile loops).
- Open: [`apps/hc-api/src/app.ts`](../apps/hc-api/src/app.ts): the `onRequest` auth hook (route-based checks,
  CSRF header, session, TOTP), `/v1/auth/login` and `/v1/auth/totp`.
- Open: [`apps/hc-api/src/auth/crypto.ts`](../apps/hc-api/src/auth/crypto.ts): scrypt passwords, TOTP.
- Open: `apps/hc-agent/src/main.ts` and `collect.ts`: what the Windows agent reads, and how it pushes to hc-api.
- Open: [`apps/hc-api/src/db.ts`](../apps/hc-api/src/db.ts): the migrations list (node:sqlite).

**Draw:** desired state (SQLite) → reconciler loop → Docker → observed state → back to the Console.

**Say it out loud:**
- What is a reconcile loop and why is it better than "do it once when the user clicks"?
- Walk through a sign-in: password (scrypt) → session cookie → TOTP → a 12 h max session. Why a dummy hash for
  unknown users? Why block reusing a TOTP code?
- Why node:sqlite and one process, not Postgres plus microservices? (Interview guide ch. 4)

## Stage 4 · Networking: VPCs on one laptop (2 h, the hardest part)

**Goal:** explain how a VPC, subnets and security groups are made real with Linux bridges and iptables.

- Read: networking-basics sections 9–11 (firewalls, DNS/NAT, the AWS mapping).
- Read: [phase-2 explainer](explainers/phase-2.html) (address map, three subnet kinds, security groups, how the
  firewall gets built, reachability check, drift).
- Read: Interview guide chapter 6.
- Open: `apps/hc-api/src/net/rules.ts` (security groups → an iptables ruleset, the **HC-VPC** guard),
  `net/reconciler.ts` (Docker networks per subnet), `net/reachability.ts`, and `apps/hc-netd/src/netd.ts` + `firewall.ts`
  (waits on an open request for rule changes and applies them on the host; NET_ADMIN and NET_RAW only).

**Draw:** one VPC with public / private / data subnets as Docker bridges, and the iptables chains between them.

**Say it out loud:**
- How does a "data" subnet have no internet? (an iptables rule in HC-VPC drops anything from its bridge whose
  destination is outside the VPC's CIDR: `rules.ts`, "isolated subnets")
- Why `gateway_mode_ipv4=nat-unprotected`, and why does HC-VPC then have to own the "nothing new from outside the
  VPC" rule? (Docker 28 raw-table drops; [CLAUDE.md](../CLAUDE.md) code map)
- Why does hc-netd exist as a separate container instead of hc-api having NET_ADMIN? (least privilege)
- What does a security group *not* filter? (security groups attach to subnets and check new connections coming in
  from other subnets; containers in the same subnet can reach each other. Say this before they find it)
- What does the reachability check answer, and how?

## Stage 5 · Compute and storage (2 h)

**Goal:** EC2/ECS/ELB/S3/EBS equivalents: how each works and how they heal.

- Read: [phase-3 explainer](explainers/phase-3.html) (instances, desired vs actual, services, load balancer, rolling
  updates, quota, DNS names) and Interview guide chapter 7.
- Read: [phase-4 explainer](explainers/phase-4.html) (buckets, S3 with access keys, share links, volumes, limits)
  and Interview guide chapter 8 (it also covers photos, versioning and HEIC, which have no explainer of their own).
- Open: `apps/hc-api/src/compute/reconciler.ts` (`GUARD`: 5 instance restarts or 10 service replacements within
  5 min → `failed`), `compute/lb.ts` (Traefik config file), `compute/store.ts` (sizes and the quota).
- Open: `apps/hc-api/src/storage/routes.ts` (versions under the reserved `.hc/` prefix, restore order: save → copy
  → prune), `storage/sigv4.ts`, `storage/garage.ts`.

**Draw:** service with 3 copies behind hc-lb; a rolling update replacing them one by one.

**Say it out loud:**
- What happens when an instance keeps crashing? (exact numbers, and why a limit matters)
- How does a rolling update work, and what does rollback do?
- How are photo versions stored, and why is the order save → copy → prune? (the bug the final review found)
- Why are thumbnails made in the browser, not on the server? (laptop CPU and RAM)

## Stage 6 · Observability and app services (2 h)

**Goal:** CloudWatch, KMS, Parameter Store, Secrets Manager, SQS, SNS, AppConfig, CloudFormation: what each does
here, and the security idea behind KMS.

- Read: [phase-5 explainer](explainers/phase-5.html) (metrics, logs, alarms, ntfy push, audit) and Interview guide
  chapter 9.
- Read: [phase-6 explainer](explainers/phase-6.html) (KMS envelope encryption, parameters and secrets, queues and
  topics, AppConfig, VPC endpoints, API keys and SigV4, stacks) and [ADR-0007](adr/0007-app-services-in-phase-6.md).
- Read: Interview guide chapter 11 (app services, IaC, hybrid AWS: first half).
- Open: `apps/hc-api/src/appsvc/kms.ts` (seal / open: a data key per value, wrapped by the KMS master key),
  `monitoring/alarms.ts` (the evaluator), `stacks/engine.ts` (templates → change set → create/delete in order).

**Draw:** envelope encryption: plaintext → data key → ciphertext; data key → KMS master key → wrapped key.

**Say it out loud:**
- What is envelope encryption and why not encrypt everything directly with the master key?
- How does an alarm go from a metric to your phone? Why your own evaluator instead of vmalert?
- What can an API key do, and what can't it? (exact route list, `KEY_READ`; SigV4 signs the body too)
- What does a template do on Create, and on Delete if a step fails halfway?

## Stage 7 · Hybrid AWS, backups, updates (1.5 h)

**Goal:** the "real cloud" story: safe AWS use, off-site backups, self-updates with rollback.

- Read: [phase-7 explainer](explainers/phase-7.html) and [ADR-0006](adr/0006-hybrid-aws-cloudformation.md)
  (account guard, change sets, burst EC2 on the tailnet, costs and budget).
- Read: [phase-8 backups explainer](explainers/phase-8-backups.html) and [ADR-0008](adr/0008-backups-encrypted-to-s3.md).
- Read: [phase-8 updates explainer](explainers/phase-8-updates.html) and [ADR-0009](adr/0009-self-update-from-ci-images.md).
- Read: Interview guide chapter 12 (operations) and the [health sweep runbook](runbooks/health-sweep.md).
- Open: `aws/cfn/hc-guardrails.yaml` (least-privilege IAM), `apps/hc-api/src/backup/crypto.ts` (scrypt key →
  AES-256-GCM), `apps/hc-updater/src/updater.ts` (install → health check → roll back; an older version is refused),
  `apps/hc-api/src/ops/` (the 12-hourly health sweep, the fix log, the report email).

**Draw:** nightly backup: SQLite (VACUUM INTO) + KMS keys + volumes + buckets → encrypt on the laptop → S3
`hc-backup` → Glacier IR after 30 days.

**Say it out loud:**
- Why encrypt on the laptop instead of using S3 server-side encryption? What happens if you forget the passphrase?
- Why does a restore never overwrite live data? How do you prove backups work? (the drill)
- How does an update roll back, and why does a version with new migrations need your click?
- How do you make sure HomeCloud can never touch the wrong AWS account?
- What does the 12-hourly health sweep fix by itself, and when does it stop and tell you instead? (safe restarts
  only; the 3rd repeat in 7 days is escalated)
- Be honest about the live state (2026-12-27): the hc-backup bucket is deployed, but no backup has run yet because
  the passphrase isn't set.

## Stage 8 · Security, testing, the AI Assistant (2 h)

**Goal:** the cross-cutting topics interviewers probe hardest.

- Read: Interview guide chapter 10 (security model and the security review) and chapter 14 (testing).
- Read: [LLM study guide](explainers/llm-agents-study-guide.html) chapters 2–9 (the concepts: LLMs, local GPU,
  embeddings, RAG, tools, fine-tuning, evaluation, safety). Chapter 10 describes the design as it was planned; for
  what was built, read the next two items.
- Read: [ADR-0010](adr/0010-local-llm-assistant.md), including both "Update" sections (general mode, cold model
  loads), and Interview guide chapter 13.
- Open: `apps/hc-api/src/assistant/knowledge.ts` (chunk by headings → embed → cosine search),
  `assistant/routes.ts` (the gate 0.61, live questions go to tools, the streamed answer, warm-up, limits),
  `assistant/stackwriter.ts` (the model fills a form, code builds and checks the template), `assistant/answers.ts`
  (checks `hc` commands, hides pasted secrets), `assistant/eval-questions.json`.
- Open: `tests/e2e/` (one spec per area, laptop and phone sizes, request-storm checks) and `apps/hc-api/test/`.

**Draw:** question → embed → top 5 passages → gate (docs / general mode) → model on the GPU → streamed, formatted
answer (the passages used are recorded for the evaluation, not shown).

**Say it out loud:**
- Walk through the security review: the 3 high and 4 medium findings (H1–H3, M1–M4 in code comments), how you
  found them, how you fixed them (login limit and trustProxy, stored XSS via shared files, auth on the matched route…).
  H1 was reopened and fixed again on 14 Dec: nginx still trusted a client-sent CF-Connecting-IP header.
- What is RAG and why not fine-tune? How did you pick 0.61? (measured: on-topic ≥ 0.65, off-topic ≤ 0.57; on 27 Dec with the larger set: ≥ 0.656 and ≤ 0.541)
- Why can't the Assistant change anything? (read-only tools, run as the asking user, output drawn as React elements, never raw HTML)
- What do your tests catch that unit tests can't? (the ~70 requests/second polling storm)

## Stage 8b · Phase 10: users and roles, DNS, Auto Scaling, KMS keys, the GPU incident (1.5 h)

**Goal:** the newest features, which an interviewer who reads the repo will ask about first.

- Read: Interview guide chapter 16, [ADR-0011](adr/0011-users-roles-invites.md) (users, roles, invites; why not OIDC
  yet) and [ADR-0012](adr/0012-phase10-dns-scaling-archive-email.md) (DNS records, Auto Scaling, log archive, SES).
- Read: [ADR-0010](adr/0010-local-llm-assistant.md) last two updates (hybrid search; hc-ai losing the GPU) and the
  [backup and recovery runbook](runbooks/backup-and-recovery.md) (AWS backup strategy per kind of data, RPO/RTO).
- Open: `apps/hc-api/src/auth/access.ts` (`viewerRefusal`: the whole Read-only rule in one place),
  `compute/dns.ts`, `compute/autoscaling.ts` (the `tick()` decision), `assistant/routes.ts` (`gpuWatch`).
- Open: `templates/interview-demo.yaml`: deploy it once from Templates before the interview so you can show it live.

**Draw:** invite link → join (password) → first sign-in (TOTP) → request guard (session → role → route) → 403 or OK.

**Say it out loud:**
- Why invite links and roles before OIDC? (who vs what: an IdP proves identity, roles still decide access)
- How does an Alias record follow a scaled service? (Docker DNS alias on every copy; reconnect applies it live)
- Walk through one Auto Scaling decision with numbers (2 copies at 80 % vs target 40 % → ceil(2 × 80 / 40) = 4).
- Tell story 6: the "hc-agent crash" that was a GPU lost inside WSL, and how you corrected your own first fix.

## Stage 9 · Stories, tough questions, mock interview (1.5 h + practice)

**Goal:** turn knowledge into answers that land.

- Read: Interview guide chapters 15 (STAR stories: learn story 6, the GPU incident, well), 17 (tough questions) and 18 (honest limits).
- Read: Interview guide chapter 4 again (decisions and trade-offs, including where the build differs from the first
  plan: scrypt instead of argon2, Vector instead of Fluent Bit, own alarm evaluator instead of vmalert, node:sqlite
  and own Docker client).
- Skim: [docs/02-tasks.md](02-tasks.md): the real build log. Pick two "bumps we hit" you can tell in detail.

**Practise:**
- Tell each STAR story in under 2 minutes, out loud, three times.
- Have someone (or the Assistant) pick 5 random questions from chapter 17; answer without notes.
- Do one full mock: 2-minute pitch → draw the diagram → one deep dive (networking or the Assistant) → one story →
  "what would you do differently?"

---

## The night before

- Re-read Interview guide chapter 3 (numbers) and chapter 18 (limits). Saying a limit before they find it wins trust.
  Two limits found in the final docs review are worth knowing cold: security groups don't filter inside a subnet,
  and the TOTP seed is stored unencrypted in SQLite (KMS-sealing it is the obvious next step).
- Check the demo works on your phone: Console over Tailscale, one instance, one alarm, one Assistant question.
- Have the repo open at `stacks/console.yml`, `apps/hc-api/src/app.ts` and `apps/hc-api/src/net/rules.ts`: the three
  files most likely to come up.
