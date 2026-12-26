# Real AWS, costs, backups and updates

## Connect my AWS account
HomeCloud can create real AWS resources in your **personal** account, region ap-south-1 (Mumbai). Set it up once:

1. In the AWS console turn on MFA for the root user.
2. CloudFormation → Create stack → upload `aws/cfn/hc-guardrails.yaml`. It makes the budget alerts and the IAM user
   `homecloud`.
3. IAM → Users → `homecloud` → Security credentials → Create access key.
4. In WSL, store the key. The script asks for your account id, the key id and the secret (hidden):

```bash
cd ~/homecloud && ./scripts/aws-credentials.sh
docker compose -f stacks/console.yml up -d hc-api
```

5. In the Console open **AWS stacks** and press **Check again**.

HomeCloud uses the key only if it belongs to the account id you typed. Otherwise: "This key belongs to account …, not ….
HomeCloud will not use it."

## AWS stacks: what each one is and what it costs
The HomeCloud **AWS stacks** page deploys these CloudFormation stacks in your real AWS account:

| Stack | What it makes | Cost |
|---|---|---|
| `hc-guardrails` | budget alerts, the `homecloud` IAM user, the CloudFormation role | $0 |
| `hc-network` | VPC `10.20.0.0/16`, a public and a private subnet, no NAT Gateway | about $0 |
| `hc-backup` | the S3 bucket for backups | cents per GB a month |
| `hc-burst` | one EC2 instance that joins your Tailscale network | per hour while it runs |
| `hc-labs-lambda` | a small Lambda function to try and delete | free tier |

You deploy and change `hc-guardrails` yourself in the AWS console; HomeCloud may not touch it. `hc-burst` needs
`hc-network` first. Press **Deploy**, then **Preview changes**, read the change set, and press **Deploy**. Nothing happens
in AWS before that last click.

## Burst compute: run an EC2 instance when the laptop is too small
HomeCloud's `hc-burst` stack is one EC2 instance in AWS that joins your tailnet as `burst-1`. It has no open inbound ports.

1. Deploy `hc-network`.
2. Create an auth key in Tailscale (admin page → Settings → Keys; it starts with `tskey-auth-`) and paste it on the **AWS
   stacks** page.
3. Deploy `hc-burst`. Choose `t3.micro`, `t3.small` (default), `t3.medium` or `t3.large`, and spot (default, cheaper) or
   on-demand.
4. Press **Start** and **Stop** when you need it. It also shows up on the Instances page.

It stops by itself every night at **23:00** India time, even when the laptop is off. A `t3.small` spot instance costs about
$0.013 per hour while it runs, and its 16 GB disk about $1.46 a month also while it is stopped. Delete the stack to pay
nothing.

## See AWS costs and the budget
The HomeCloud **Costs & budgets** page (AWS: Cost Explorer and Budgets) shows this month so far, the month-end forecast,
the budget, what runs right now, cost per day, and cost per service for the last 30 days.

The numbers are read from AWS once a day, because each read costs $0.01. You can refresh by hand at most once an hour:
"Cost Explorer charges per request, so HomeCloud reads it at most once an hour." AWS itself reports costs with a delay,
so today's use can show up tomorrow.

The budget `homecloud-monthly` is $10 a month by default. AWS emails you at 50, 80 and 100 % of it, and when the forecast
goes over 100 %. It only warns; it doesn't stop anything.

## Delete an AWS stack and stop its cost
On HomeCloud's **AWS stacks** page press the delete button of the stack and type its name. Everything it made in AWS is
removed and its cost stops. Two exceptions:

- `hc-backup`: the stack goes, but the bucket and your backups are **kept**. Delete the bucket yourself in the AWS console
  if you really want that.
- `hc-guardrails`: HomeCloud can't delete it. Use the AWS console.

If another stack needs it you get, for example, "hc-burst uses hc-network. Delete it first." A stack that failed to create
shows `ROLLBACK_COMPLETE`: delete it, then deploy again.

## Turn on backups
HomeCloud backs itself up to your own S3 bucket every night at **02:00** India time, encrypted on the laptop first with AES-256-GCM (AWS:
AWS Backup).

1. Connect AWS and deploy `hc-backup` on the **AWS stacks** page.
2. On the **Backups** page set a **passphrase** of at least 12 characters. Keep it in your password manager. HomeCloud
   never stores it, and without it the backups can't be read.
3. Under **What's backed up**, tick the volumes and buckets you want, then Save. The HomeCloud database and the KMS keys
   are always included.
4. Press **Back up now**, then **Restore drill** on the finished run.

The last 30 runs are kept; you can choose 3 to 365, and another time. If the laptop was off at 02:00, the backup starts
when it is back, up to 6 hours late. A failed backup is tried once more after an hour; then you get a push.

## Test a backup with a restore drill
A backup you never tested may not work. On HomeCloud's **Backups** page press **Restore drill** on a run. HomeCloud
downloads it, decrypts it, and checks the database, the KMS keys, every volume and up to 25 random bucket files. Then it
deletes the copy. Your live data isn't touched. Do this about once a month.

If it says "This run was made with a different passphrase", the run is older than your last passphrase change. It can
still be restored on the command line with the old passphrase.

## Restore a backup
HomeCloud never overwrites live data by itself, so a restore is a command you run in WSL. It also works on a new laptop,
with only the AWS key and the backup passphrase.

```bash
docker exec -it hc-api node src/cli.ts backup-list
docker exec -it hc-api node src/cli.ts backup-restore --run <id>
```

The run is decrypted into `/data/restore/<id>/` inside hc-api, and the command prints the exact next steps: stop hc-api
and hc-kms, swap in the database, the KMS keys and each volume, and start again. The current database and KMS keys are
kept as `before-restore`; a volume's current files are overwritten, so copy them first if you need them. Bucket files are in the `buckets` folder there; upload them again yourself.

To bring back one deleted photo or file, use the bucket's **Recently deleted** list instead, if versioning was on. The
whole plan for a new laptop is in `docs/runbooks/backup-and-recovery.md`.

## What is not in the backup
HomeCloud's nightly backup does **not** contain:

- volumes and buckets you didn't tick under **What's backed up**;
- files inside instances that are not on a volume;
- the files `secrets/*.env` on the laptop (they unlock everything): keep a copy in your password manager;
- metrics (kept 30 days on the laptop);
- logs, unless you turn on the log archive;
- messages waiting in queues.

## Keep logs longer: the log archive
HomeCloud keeps logs for 7 days. Turn on **Backups → Log archive** to store each day in S3 as well, every day at **03:00**
India time. Each day is compressed, encrypted with your backup passphrase's key, and put in S3 Glacier Deep Archive, at
about $0.001 per GB a month (AWS: exporting CloudWatch Logs to S3).

**Archive waiting days now** sends the last days at once. To read an old day: restore its file under `homecloud/logs/` in
S3 (Bulk, up to 48 hours), download it, and decrypt it:

```bash
docker exec -it hc-api node src/cli.ts logs-decrypt --in <file>
```

It needs `hc-backup`, a passphrase and the AWS connection.

## Update HomeCloud to a new version
HomeCloud's **Updates** page installs versions that GitHub has built and tested. First paste a GitHub token: a classic
token with only the scope `read:packages`.

Press **Check now**, then **Update now**. HomeCloud saves a copy of its database, switches to the new version and checks
that it is healthy. If not, it goes back to the old version by itself. The Console may be gone for about a minute; your
instances and services keep running. The history list has **Go back**, which installs the version you had before.

If the page says **older than yours**, GitHub hasn't finished building your newest commits yet (that takes a few minutes after
a push), or they aren't pushed. HomeCloud never installs an older version over a newer one. Wait, then press **Check now**.

Choose what happens every night at **03:30** India time: **Off**, **Tell me** (default) or **Install automatically**, and
the channel `dev` or `main`. A version that changes the database is never installed automatically. You must tick
"Includes database changes" yourself.
