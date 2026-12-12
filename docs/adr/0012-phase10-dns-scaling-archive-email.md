# ADR-0012: Phase 10 platform additions: DNS records, Auto Scaling, log archive, alarm email

- **Status:** Accepted · 2026-12-12
- **Phase:** 10 (owner's list after the final review)

## DNS records (Route 53 private hosted zone)
- **Context:** names were automatic only (`<instance>.home.internal`), set as Docker network aliases when a container
  is created. There is no DNS server of HomeCloud's own.
- **Options:** (a) store records and show them (fake: nothing resolves); (b) run an authoritative DNS server (CoreDNS
  or our own) and point containers at it: real TXT/any type, but a new always-on service, network attachments to every
  subnet and firewall exceptions; (c) use what Docker has (chosen).
- **Decision:** three types, each really resolving:
  - **Alias** → an instance or service: an extra Docker DNS alias on its containers. Follows new addresses and every
    copy; applied to running containers at once by reconnecting them to their subnet network (sub-second blip).
  - **CNAME** → another home.internal name: resolved to the instance/service behind it, added as an alias the same way.
  - **A** → 1–4 fixed IPv4 addresses (a LAN device): `/etc/hosts` lines (Docker ExtraHosts) in containers of the
    chosen VPC created from now on. A restart keeps the old file; that's stated in the Console.
  - **TXT/MX left out**: Docker's resolver can't serve them, and HomeCloud doesn't fake features.
- Like the automatic names, aliases answer inside the target's subnet (Docker DNS is per network). Records can't
  shadow an instance/service name, and a record others CNAME to can't be deleted first. Audited as
  ChangeResourceRecordSets.

## Auto Scaling groups (ECS Service Auto Scaling, target tracking)
- **Decision:** a group per service with min, max and a CPU target. Every 30 s: average CPU of the copies as % of their
  size's share (from the samples hc-api already collects: no extra Docker calls), averaged over the last 4 readings;
  `desired = ceil(copies × avg ÷ target)` within [min, max]. Scale out after 60 s; scale in only after 5 min, only when
  CPU < 70 % of the target, one copy at a time (no flapping). The workload limit still applies: a refused scale-out
  waits 5 min (no retry loop, CLAUDE.md rule). Every change is audited under the group (its Activity).
- Not chosen: step scaling or request-count metrics (Traefik metrics per service would need more plumbing); scaling
  instances (instances are single containers: services are the scalable unit here).

## Log archive (CloudWatch Logs export → S3 Glacier)
- **Decision:** VictoriaLogs keeps 7 days. At 03:00 each previous day is streamed out (newline JSON), gzip'd, encrypted
  with the **backup key** (same AES-256-GCM format, so only the passphrase can read it) and stored as
  `homecloud/logs/YYYY/MM/<day>.jsonl.gz.enc` in **S3 Glacier Deep Archive** (~$0.00099/GB-month, 180-day minimum,
  up to 48 h to read back). Missed days still in VictoriaLogs are caught up, one per minute; a failure waits an hour.
  Reading back: restore in S3 → download → `cli.ts logs-decrypt`.
- Not chosen: keeping logs longer on the laptop (SSD and RAM); Glacier Flexible/IR (4–12× the price for data that's
  almost never read).

## Alarm email (Amazon SES)
- **Decision:** alarms can also email (ALARM and back-to-OK), through SES v2 `SendEmail` with the homecloud key, after
  the same account guard as every AWS call. Signed with HomeCloud's own SigV4 signer, so no extra SDK package.
  At most 20 emails an hour (a flapping alarm can't flood the inbox). `hc-guardrails` grants `ses:SendEmail` on this
  account's identities only. In the SES sandbox both From and To must be verified, which is exactly the use here.
- Not chosen: SMTP credentials (another secret to store); SNS email subscriptions (needs a topic per user, confirmation
  mails, and SNS email can't be formatted).

## Consequences
- One migration (10) adds new tables only (`user_access`, `invites`, `dns_records`, `scaling_groups`); no ALTER.
- Owner steps: redeploy `hc-guardrails` (SES permission), verify email addresses in SES, turn on the log archive.
