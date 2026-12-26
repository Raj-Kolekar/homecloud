# Runbook: 12-hourly health sweep, fix log and report email

Owner request (2026-12-14): every day at **00:00 and 12:00 (IST)** check every HomeCloud component, fix what crashed,
keep a record of every fix, validate it once, escalate repeats, deploy fixes locally and commit them (the owner
pushes), and email a report.

## How it works (two layers)

| | hc-api health sweep | Claude scheduled run |
|---|---|---|
| When | 00:00 and 12:00 IST (catches up within 6 h if hc-api was down) | 00:10 and 12:10 IST (+ up to ~15 min); only while the Claude desktop app is open and the laptop awake. A missed run happens at the next app start |
| Checks | every platform container (state, healthcheck, crashes since the last sweep via Docker's restart count, OOM), the `/v1/platform/health` checks (Docker, hc-agent freshness, hc-netd, hc-lb, Console, and internet names: a DNS lookup from hc-api, when AWS is connected), error-like log lines per container (12 h), workloads parked by the crash-loop guard | the sweep's result + logs (`docker logs`, hc-api errors, `hc-agent.log`), the Windows tasks, things hc-api can't see (hc-api itself down) |
| May do | **safe actions only**: restart a platform container, validate within 2 min | safe actions, restart the `HomeCloud-Agent` task, **one small code fix** with a test → `npm test` + `npm run typecheck` → commit on `dev` → local deploy → validate |
| Never | restart hc-api itself or hc-ai (GPU watchdog), restart a container Docker is already restarting (crash loop), > 3 sweep restarts / container / 24 h, touch user workloads | push, touch AWS or secrets, edit the DB or migrations, delete data, fix an escalated failure |
| Email | fallback: the sweep's own report if no Claude report arrives within 60 min (180 min once the run has started) | the full report (`ops-report`), mailed by hc-api through SES |

Code: `apps/hc-api/src/ops/` (`sweep.ts`, `fixlog.ts`, `service.ts`, `report.ts`, `cli.ts`), `scripts/ops/deploy-local.sh`.
The Claude run's instructions: [health-sweep-task-prompt.md](health-sweep-task-prompt.md).

### Fix log and the recurring-failure rule
- One capped JSON list (300 entries) in the settings table (`opsFixLog`); no migration.
- Each entry: time, slot, **signature** (`unhealthy:hc-logs`, `crashed:hc-kms`, `oom:hc-ai`, `stale:hc-agent`,
  `code:hc-api:<what>` …), component, summary, who (sweep/claude), action, fix, validation (passed/failed/pending/n/a),
  commit, **count** (occurrences of the signature in the last 7 days, this one included).
- **The 3rd occurrence within 7 days is escalated**: no more restarts or patches for it; the report puts it under
  "NEEDS YOU" and your phone gets an ntfy push. When you've dealt with it:
  `docker exec hc-api node src/cli.ts ops-clear --signature <signature>` (counting starts again).

### Commands (WSL)
```bash
docker exec hc-api node src/cli.ts ops-status          # last sweep, report/email state, fix log (7 days), escalations
docker exec hc-api node src/cli.ts ops-sweep --wait    # sweep now (also a safe way to test)
docker exec hc-api node src/cli.ts ops-clear --signature down:hc-logs
bash ~/homecloud/scripts/ops/deploy-local.sh           # deploy committed dev (refuses new migrations, rolls back if unhealthy)
```

### Local deploy (`scripts/ops/deploy-local.sh`)
Fast-forwards `~/homecloud` to the Windows repo's committed `dev`, then `docker compose up -d --build --wait` for only
the services whose code changed. Refuses: not on dev, local changes, history that isn't a fast-forward, **new database
migrations** (exit 4: ADR-0009, you install those). Unhealthy after the build → back to the previous commit (exit 5).
hc-agent changes run from the Windows repo: restart the `HomeCloud-Agent` task.

## Email through Amazon SES (you do these steps; ~10 minutes)

Use your **personal** AWS account only (the one in `secrets/aws.env` → `HC_AWS_ACCOUNT_ID`), never the work account.
HomeCloud already signs SES calls itself (Phase 10 alarm email) and the `homecloud` IAM user is allowed `ses:SendEmail`;
these steps verify your address and narrow that permission to it.

1. **Sign in** to the AWS console with your personal account. Top right: check the 12-digit account ID matches
   `HC_AWS_ACCOUNT_ID`. Region selector: **Asia Pacific (Mumbai) ap-south-1** (HomeCloud's `AWS_REGION`).
2. **Verify your address** (it is both sender and recipient): Amazon SES → *Configuration* → *Identities* →
   **Create identity** → *Email address* → your personal address → **Create identity**. Open the email from AWS
   (subject "Amazon Web Services – Email Address Verification Request") and click the link within 24 h. Back in
   *Identities* the status shows **Verified**.
3. **Sandbox is fine; no production access needed.** A new SES account is in the sandbox: it sends only to verified
   addresses, up to 200 emails per 24 h and 1 per second. HomeCloud sends 2 reports a day plus alarm emails (capped
   at 20 an hour) to your own verified address, so the sandbox covers it. Request production access only if you ever
   want to email other people; AWS reviews those requests by hand.
4. **Limit the IAM permission to that one identity**: CloudFormation → stack **hc-guardrails** → *Update* →
   *Replace existing template* → *Upload a template file* → `aws/cfn/hc-guardrails.yaml` from this repo → *Next* →
   set **SesIdentity** = your address (leave the other parameters as they are) → *Next* → tick "I acknowledge that AWS
   CloudFormation might create IAM resources with custom names" → **Submit**, and wait for `UPDATE_COMPLETE`.
   The `homecloud` user can now call `ses:SendEmail` only for `identity/<your address>` (nothing else in SES).
5. **Turn it on in HomeCloud**: Console → *Settings* → **Alarm email + health reports** → From = To = your address →
   **Turn on** → **Send test email**. The same switch and addresses are used for alarms and the health reports.
6. **Check your inbox and the Spam folder.** The mail is sent by Amazon SES "on behalf of" a gmail/outlook-style
   address; that domain didn't sign it, so the first one may land in Spam. Mark it *Not spam* (or add a filter for
   subjects starting `[HomeCloud]`).

If the test fails: `Email address is not verified` = step 2 not finished (or a different region); `not authorized to
perform ses:SendEmail` = step 4 used a different address than step 5; `account guard` errors = the key in
`secrets/aws.env` is not your personal account's.

## Known limits of this laptop (can't be fixed in HomeCloud's code)
Checked on 2026-12-27 from the Windows event log, the battery history in HomeCloud's own metrics and the fix log. These
keep showing up in the health report. They need a hardware or driver change, not a code change.

| What you see | Cause | What fixes it |
|---|---|---|
| Slow pages, "Hardware numbers are late", hc-agent push timeouts, checks that time out (`memory-pressure:windows`) | **Memory.** 8 GB (7.4 usable) is shared by Windows, the browser, the Claude app and HomeCloud's Linux VM (4.5 GB). Windows often has under 0.7 GB free. **Can't be improved in software: it depends on memory.** | A second memory module: one 8 GB DDR4-3200 stick is fitted, the second slot is free, and the laptop takes up to 32 GB. Until then, close browser tabs and big apps. |
| The laptop was off for hours (`power-off:windows`) | **Wall power was lost** on 7 nights of 8. The battery lasts about 4 hours, Windows shuts down at 7 %, and the laptop does not switch on by itself when power returns. | Keep the charger in a socket that stays on and check the adapter. Create the alarm **Running on battery**, so your phone tells you after 5 minutes. A full battery can't last a night. |
| Blue screens (`bluescreen:windows`, `gpu-reset:windows`) | **Drivers.** The NVIDIA graphics driver hung on 7 of the last 14 days (blue screen 0x133), and the 26 Dec blue screen (0x9F) names the Realtek audio driver. | A clean install of the NVIDIA driver and the current Realtek audio driver and BIOS from HP. To test whether the Assistant's GPU use triggers it, stop `hc-ai` for a few days. |

HomeCloud comes back by itself after each of these (the boot task starts WSL and every container).

## Troubleshooting
- No email at all: `ops-status` → `report.lastError`; the email switch in Settings; `docker logs hc-api | grep -i ses`.
- Report says "No Claude follow-up arrived": the Claude app was closed or the laptop asleep at that time.
- A container keeps being restarted: it escalates on the 3rd time in 7 days; read `docker logs <name>` and fix the cause.
