# ADR-0006: Hybrid AWS with on/off CloudFormation stacks

- **Status:** Accepted (region and budget amount are defaults the owner can change)
- **Date:** 2026-12-08
- **Phase:** 7 (the budget alarm should be set up now, by hand, in the AWS console)

## Context
Some things are too heavy for the laptop or only worth learning on the real service (VPC + Internet Gateway, Lambda, RDS,
ALB, off-site backups, burst compute). The owner has a personal AWS account (~$100 credits) and wants everything
rebuildable in any account and switched on only when needed.

## Options considered
1. **Terraform**: multi-cloud, but needs state storage. The owner asked for CloudFormation.
2. **CDK**: adds a build step and hides the template we want to learn.
3. **Plain CloudFormation YAML** driven by hc-api through the AWS SDK: native, no state file, "delete stack" means the cost stops.

## Decision
Option 3. Templates live in `aws/cfn/`, one stack each:

| Stack | Contents | Lifetime |
|---|---|---|
| `hc-guardrails` | AWS Budgets (50/80/100% e-mails), IAM principal for HomeCloud | always on, $0 |
| `hc-network` | VPC `10.20.0.0/16`, public `10.20.1.0/24`, private `10.20.2.0/24`, IGW, routes, **no NAT Gateway** | always on, ~$0 |
| `hc-backup` | S3 bucket, versioning, block public access, lifecycle → Glacier Instant Retrieval after 30 days | always on, cents |
| `hc-burst` | Launch template + spot EC2 in the public subnet, SG with no inbound, Tailscale in user data | on demand |
| `hc-labs-*` | One experiment each (built so far: Lambda) | create → delete |

- Region **`ap-south-1`**. Default budget **$10/month**.
- Tags on everything: `project=homecloud`, `stack=<name>`.
- hc-api uses change sets for create/update, `DeleteStack`, and EC2 `Start/StopInstances`. It polls stack events for the Console.
- Credentials: a dedicated IAM principal limited to CloudFormation + the services above, scoped by tag where supported.
  Keys are SOPS-encrypted in `secrets/aws.enc.env`. Root account: MFA, no access keys.
- Cost controls: auto-stop of the burst EC2 instance at 23:00, $/hour of running resources in the Console, and Cost Explorer read once a day (it's billed per request).
- Burst EC2 joins the tailnet. It advertises `10.20.0.0/16` to the tailnet; routing from AWS into the home VPCs (Docker bridges inside WSL) was not set up.

## Consequences
- We avoid NAT Gateway, EKS, idle public IPv4 and always-on ALB by design. The burst EC2 public IPv4 (~$0.005/h) is paid only while it runs.
- To move to a new account, deploy `hc-guardrails` → `hc-network` → the rest. Opening new accounts only to get fresh credits
  may break AWS terms. The default is to keep one account and delete idle stacks.
- Phase 7 can be pulled forward if the credits are close to expiring. It depends only on Phase 1.

## Notes from building it (2026-12-10)
- Owner decisions: **personal account only** (never the work account); hc-api signs in as a **scoped IAM user**
  (`homecloud`), created by `hc-guardrails`, which the owner deploys by hand. Keys: `secrets/aws.env` (gitignored, mode 600)
  via `scripts/aws-credentials.sh` with hidden input. (Plain gitignored env file, like `hc.env`; SOPS stays a later option.)
- **Account guard**: `HC_AWS_ACCOUNT_ID` is required; if `sts:GetCallerIdentity` says another account, every AWS route
  answers 409 and nothing is called.
- **Execution role** `hc-cfn-exec`: hc-api passes it to CloudFormation, so the user itself can't create resources outside
  a `hc-*` stack. The user may not change `hc-guardrails` (explicit Deny).
- **AWS SDK v3** (locked at 3.1188.0; 7 clients + `lib-storage`, S3 added for Phase 8.1 backups) instead of our own signer: CloudFormation and EC2 speak XML query APIs,
  and retries/pagination matter when real money is involved. Behind a small `AwsApi` interface (fake in tests).
- **Costs**: Cost Explorer read at most once a day (2 `GetCostAndUsage` + 1 forecast ≈ $0.03/day), manual refresh at
  most once an hour; Budgets is free. Stored in the settings table (no schema change).
- **Burst**: spot (persistent, stop on interruption) by default, IMDSv2, no inbound SG, role may read only
  `/homecloud/tailscale-authkey`; Tailscale from its signed dnf repo; EventBridge Scheduler stops it at 23:00
  Asia/Kolkata; hc-api also stops it once per day after 23:00 (and doesn't fight a manual start later that night).
- `hc-backup` keeps the bucket on stack delete (`DeletionPolicy: Retain`).
- `yaml` raised to 2.9.1 (GHSA-48c2-rrv3-qjmp: deep nesting could overflow the stack).

## Update 2026-12-12: as built
- The IAM principal is an IAM **user** `homecloud` (access key in a gitignored chmod-600 `secrets/aws.env`, created by
  `scripts/aws-credentials.sh`; SOPS was planned, not used), plus the execution role `hc-cfn-exec`.
- The account guard itself makes one call: STS `GetCallerIdentity`. Nothing else is called unless the account id matches.
