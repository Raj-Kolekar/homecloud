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
| `hc-backup` | S3 bucket, versioning, block public access, lifecycle → Glacier after 30 days | always on, cents |
| `hc-burst` | Launch template + spot EC2 in the public subnet, SG with no inbound, Tailscale in user data | on demand |
| `hc-labs-*` | One experiment each (Lambda, SQS, RDS, ALB…) | create → delete |

- Region **`ap-south-1`**. Default budget **$10/month**.
- Tags on everything: `project=homecloud`, `stack=<name>`.
- hc-api uses change sets for create/update, `DeleteStack`, and EC2 `Start/StopInstances`. It polls stack events for the Console.
- Credentials: a dedicated IAM principal limited to CloudFormation + the services above, scoped by tag where supported.
  Keys are SOPS-encrypted in `secrets/aws.enc.env`. Root account: MFA, no access keys.
- Cost controls: auto-stop of on-demand stacks at 23:00, $/hour of running resources in the Console, and Cost Explorer read once a day (it's billed per request).
- Burst EC2 joins the tailnet. Tailscale subnet routes connect `10.10.0.0/16` ↔ `10.20.0.0/16`.

## Consequences
- We avoid NAT Gateway, EKS, idle public IPv4 and always-on ALB by design. The burst EC2 public IPv4 (~$0.005/h) is paid only while it runs.
- To move to a new account, deploy `hc-guardrails` → `hc-network` → the rest. Opening new accounts only to get fresh credits
  may break AWS terms. The default is to keep one account and delete idle stacks.
- Phase 7 can be pulled forward if the credits are close to expiring. It depends only on Phase 1.
