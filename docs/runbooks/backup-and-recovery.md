# Backup and recovery (owner runbook)

The laptop is a single point of failure. The goal: lose the laptop (theft, dead SSD, a bad update) and rebuild **almost
everything** on a new machine in about an hour, for well under $1 a month. Decisions: ADR-0008 (backups), ADR-0012
(log archive).

## 1. How AWS does it (what to say in an interview)

AWS splits backup by kind of data, and AWS Backup is the one place that schedules and keeps most of it:

| Kind of data | AWS mechanism | Notes |
|---|---|---|
| Servers (EC2) and disks (EBS) | EBS snapshots / AMIs via **AWS Backup** plans | Incremental at block level; copy to another Region for disaster recovery |
| Databases (RDS, Aurora, DynamoDB) | Automated backups + **point-in-time recovery** (PITR), manual snapshots | PITR = restore to any second in the retention window |
| Objects (S3) | **Versioning** + lifecycle to cheaper classes (Glacier IR / Deep Archive); **Cross-Region Replication**; Object Lock for ransomware | Versioning undoes deletes and overwrites |
| Files (EFS / FSx) | AWS Backup | |
| Secrets and keys | Secrets Manager / KMS are multi-AZ; keys can be multi-Region | You don't "back up" KMS keys; you protect them from deletion |
| Configuration | **Infrastructure as Code** (CloudFormation / Terraform) in Git | Rebuild the setup; back up only the data |
| Logs | CloudWatch Logs retention, **export to S3** → Glacier | Compliance archives |

The vocabulary: **RPO** (how much data you can lose: e.g. 24 h with nightly backups) and **RTO** (how long recovery
takes). The **3-2-1 rule**: 3 copies, 2 kinds of media, 1 off-site. Untested backups don't count: run **restore drills**.

## 2. How HomeCloud does it

| What | How it is protected | Where | RPO | Cost |
|---|---|---|---|---|
| Control-plane database (VPCs, instances, users, alarms, …) | Nightly encrypted backup (`VACUUM INTO`, consistent) | S3 `hc-backup-*` | 24 h | cents |
| KMS master keys (without them no secret can be read) | Nightly encrypted backup of hc-kms data | S3 `hc-backup-*` | 24 h | cents |
| Volumes (instance disks) | Nightly encrypted backup, **if ticked** | S3 | 24 h | per GB |
| Buckets (photos, files) | Nightly, only changed objects, **if ticked**; also versioning in HomeCloud (30 days) | S3 | 24 h | per GB |
| Logs | Kept 7 days locally; **each day archived** at 03:00 (Phase 10) | S3 Deep Archive | 1 day | ~$0.001/GB-month |
| Metrics | Kept 30 days, not backed up (rebuilds itself) | n/a | n/a | n/a |
| Code, templates, config | Git (GitHub) + CI images on ghcr.io | GitHub | every push | free |
| `secrets/*.env` (agent token, AWS key, garage keys) | **Not** in backups by design (they unlock everything). Keep a copy in your password manager | your password manager | when changed | free |
| Backup passphrase | Never stored by HomeCloud. **Only in your password manager** | your password manager | n/a | free |

Everything uploaded is encrypted on the laptop with AES-256-GCM before it leaves (key from your passphrase via scrypt),
so AWS can't read it. `hc-backup` is versioned and private; objects move to Glacier Instant Retrieval after 30 days; 30
runs are kept. Rough cost with ~5 GB of photos: **about $0.10–0.30 a month**.

## 3. Set it up (once, ~15 minutes)

1. **AWS stacks** page → deploy **hc-backup** (creates the bucket). `hc-guardrails` must be up to date first; you deploy or
   update that one yourself in the AWS console (HomeCloud may not change it).
2. **Backups** page → set a **passphrase** (a long sentence). Save it in your password manager *now*: without it the
   backups are useless, by design.
3. **Backups → What's backed up** → tick **every volume and bucket** you care about (the database and KMS keys are always
   included). This is the step that makes it "everything".
4. **Back up now**, wait for it to finish, then **Restore drill** on that run: it downloads, decrypts and checks the
   database, the KMS keys, the volumes and up to 25 random bucket objects, without touching live data. Green = your
   backups really work.
5. **Backups → Log archive** → Turn on (then "Archive waiting days now" to send the last 6 days).
6. Put a copy of `~/homecloud/secrets/*.env` in your password manager (as secure notes).
7. **Alarms** → create "Backup is late": metric `time() - hc_backup_last_success_timestamp`, `>` `93600` (26 h), so you
   hear about a missed night. With **Settings → Alarm email** on, it reaches your inbox as well as your phone.

## 4. Disaster recovery: new laptop (RTO ≈ 1 hour)

1. Windows + WSL2 + Tailscale: `scripts/windows/setup-host.ps1`, then `wsl --install -d Ubuntu-24.04` and copy
   `config/wsl/wsl.conf` to `/etc/wsl.conf`. In WSL, `git clone` the repo to `~/homecloud` and run
   `cd ansible && ansible-playbook site.yml -K`: it installs Docker and creates the `hc-platform` network the stack needs
   (see "Run it yourself" in the README). Run `setup-host.ps1` once more afterwards, so Docker waits for the name server.
2. Recreate `secrets/*.env` from your password manager (or rerun `scripts/setup-secrets.sh` and `scripts/aws-credentials.sh`).
3. Start the stack: `docker compose -f stacks/console.yml up -d --build`.
4. List and restore the latest run (asks for the passphrase):
   `docker exec -it hc-api node src/cli.ts backup-list` → `docker exec -it hc-api node src/cli.ts backup-restore --run <id>`
   It decrypts into `/data/restore/<id>/` and prints the exact swap commands (database, KMS data, volumes). Bucket
   files land in `/data/restore/<id>/buckets/<bucket>/`; you upload them again in the Console or with the aws CLI. HomeCloud never overwrites live data on its own.
5. Run the printed swap commands, restart, sign in: VPCs, instances, services, secrets and (after the upload) photos come back.
6. Old logs: restore the day's object in S3 (Bulk, up to 48 h), download it, `node src/cli.ts logs-decrypt --in <file>`.

What you'd lose: at most the last day of changes (RPO 24 h), and metrics history.

## 5. Drills

Every month: **Backups → Restore drill** on the newest run (two minutes). Every six months: a real restore into a
scratch folder with `backup-restore`, to rehearse step 4.
