# ADR-0008: Backups, encrypted on the laptop, to the hc-backup S3 bucket

- **Status:** Accepted
- **Date:** 2026-12-10
- **Phase:** 8.1 (owner's first Phase 8 pick)

## Context
Nothing protected HomeCloud's real data: the hc-api database, the KMS master keys (without which every SecureString,
secret and API key is unreadable), volumes and buckets. Phase 7 created `hc-backup` (versioned, private, Glacier IR after
30 days) in the owner's personal AWS account. Backups go off-site, so they must be unreadable to AWS and to anyone holding
the bucket, and restorable on a new laptop when this one is lost.

## Options considered
1. **restic / kopia in a container**: mature, dedup, encryption. Another always-on service (RAM), its own repository
   format and password handling, and it can't read the Docker volumes and the KMS container without broad mounts.
2. **S3 server-side encryption only**: easy, but AWS (and anyone with the key) can read the data.
3. **Own small engine in hc-api**: VACUUM INTO, tar through the Docker API, AES-256-GCM streams, a keyed hash per object,
   a passphrase-derived key. Uses what hc-api already has (Docker proxy, Garage client, AWS SDK, KMS).

## Decision
Option 3.
- Key: scrypt(passphrase, salt; N=2^15, r=8, p=1) → 32 bytes. The passphrase is never stored. hc-api keeps the key
  KMS-sealed for unattended nightly runs; a restore needs only the passphrase (salt and a check value are in `run.json`).
- File format `HCB1 | iv | AES-256-GCM | tag`; manifest and object names encrypted too. Objects are stored once under
  HMAC(key, bucket/key/size/mtime): unchanged objects are reused, changed ones uploaded again.
- `run.json` is written last, so incomplete runs are recognisable and pruned after a day. Keep the last 30 runs; objects no
  kept run uses are deleted (S3 versioning keeps them 90 more days). If any kept manifest can't be read, nothing is deleted.
- Nightly at 02:00 (HC_TZ), caught up within 6 h if hc-api was down, one retry after an hour (a failure is audited; the phone push comes if the retry
  fails too), `hc_backup_last_success_timestamp` for alarms.
- **Restore drill** in the Console (download, decrypt, verify every hash, `integrity_check`, delete the copy).
  **Real restore** only through `cli.ts backup-restore`, into `/data/restore/<run>/`, with printed swap steps the owner runs.
- The homecloud IAM user may only Put/Get/Delete under `hc-backup-*/homecloud/*` (hc-guardrails updated).

## Consequences
- Forgetting the passphrase makes the backups useless, by design. The Console says so when it's set.
- Changing the passphrase affects new runs only; older runs need the old one (the drill says so).
- Volume and bucket backups read everything once per run for volumes, but only changed objects for buckets.
- `secrets/*.env` are not backed up (they hold the keys to everything); the owner keeps them, or recreates them with the
  scripts. A restore on a new laptop: install, run the secrets scripts, `backup-restore`, swap.

## Update 2026-12-12: as built
- 02:00 and "keep 30 runs" are defaults; the owner can change both in the Console (keep 3–365 runs).
- The restore drill fully checks the database, KMS and volume archives and a random sample of up to 25 bucket objects.
