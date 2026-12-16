# ADR-0007: App services (Parameter Store, Secrets Manager, KMS, SQS, SNS, AppConfig) in Phase 6

- **Status:** Accepted 2026-12-10 (built; images pinned: nsmithuk/local-kms:3.12.0, softwaremill/elasticmq-native:1.6.15, postgres:17.6-alpine, ollama/ollama:0.13.0)
- **Date:** 2026-12-10
- **Phase:** 6

## Context
After Phases 1–5 HomeCloud has networks, compute, storage and monitoring. The owner asked which other AWS services can run
locally and named SQS, Secrets Manager, Parameter Store, AppConfig and KMS (emulated with third-party help). They chose to fold
them into Phase 6, next to Templates + CLI, so one template can create a queue, a secret and a service together.
Constraints: 7.4 GB RAM laptop (workload limit 2.5 GB, platform ≈ 1.2–1.4 GB), WSL2 + Docker, nothing on `0.0.0.0`, the `aws` CLI
should work against HomeCloud where it's cheap to support, and workloads in private/data subnets must reach these services
without internet access.

## Options considered
1. **LocalStack** (all-in-one AWS emulator): one container, broad coverage. Heavy (500 MB+), many features paid or limited,
   and it hides how each service works, which is the point of HomeCloud.
2. **One small tool per service**: real API compatibility for the hard parts (`local-kms` for KMS, ElasticMQ for SQS),
   hc-api for the simple stateful ones. Small RAM, but more parts to wire.
3. **Everything inside hc-api**: least RAM, but re-implementing the SQS wire protocol and KMS crypto ourselves is risky.

## Decision
Option 2.

| Service | Built with | Why |
|---|---|---|
| KMS | **`nsmithuk/local-kms`** (Go, KMS API) internal only, keys in a volume | Real KMS calls (Encrypt, Decrypt, GenerateDataKey); tiny |
| Parameter Store | **hc-api** (paths, String / StringList / SecureString, versions, history) | Simple key/value; SecureString uses KMS envelope encryption |
| Secrets Manager | **hc-api** (JSON values, AWSCURRENT / AWSPREVIOUS versions, generate + rotate, encrypted with KMS) | Same store pattern; unlocks a Postgres image with a real password |
| SQS | **ElasticMQ native** (`softwaremill/elasticmq-native`, GraalVM, no JVM) on `127.0.0.1:9324` | Full SQS API, so `aws sqs` and SDKs work; ~50 MB |
| SNS | **hc-api** topics → ntfy (phone), SQS, HTTP | Fan-out on top of Phase 5's push |
| AppConfig | **hc-api** apps → environments → profiles (JSON / feature flags, versions, gradual deployments) | AWS's model is mostly bookkeeping; no tool needed |
| Access for workloads | **VPC endpoints** (hc-lb attached to a VPC's subnets; `ssm.`, `secretsmanager.`, `sqs.`, `sns.`, `appconfig.home.internal`) | Like AWS interface endpoints: data subnets keep "no internet" and still read secrets |
| Access for tools | **IAM-lite access keys** (Settings, scoped per service, SigV4 checked by hc-api) for the `hc` CLI and the common `aws ssm` / `aws secretsmanager` calls | One kind of key for both CLIs |

Secrets and parameters reach containers as environment variables written `ssm:/path` / `secret:name#key`, resolved when the
container starts (values never stored in container labels or logs).

## Consequences
- Two new containers (≈ 70 MB total); hc-api gains a small AWS-JSON endpoint (`X-Amz-Target`) for SSM and Secrets Manager.
- Honest limit: `local-kms` keeps its master keys on the laptop's disk (protected by Windows device encryption / BitLocker),
  so it teaches KMS, it doesn't replace an HSM.
- Templates (Phase 6 part B) get resource types for all of these: `HC::SSM::Parameter`, `HC::SecretsManager::Secret`,
  `HC::SQS::Queue`, `HC::SNS::Topic`, `HC::AppConfig::…`.
- Phase 6 becomes the biggest phase; it is split into parts A (app services) and B (templates + CLI), each with its own demo.

## Notes from building it (2026-12-10)
- **Envelope encryption**: every SecureString, secret version and API-key secret gets its own data key from KMS
  (`GenerateDataKey`), is sealed with AES-256-GCM in hc-api, and only `{encrypted data key, iv, tag, data}` is stored.
  Disabling a key really blocks reads (local-kms answers that as "does not exist / not allowed"; hc-api says it plainly).
- **API keys** keep their secret KMS-encrypted (SigV4 needs the server to know it, as AWS IAM does), cached 60 s.
- **Doors**: `/v1/*` (Console), `/aws` (SigV4, `ssm` + `secretsmanager` JSON 1.1, SNS `Publish`/`ListTopics`), `/vpce/*`
  (only through hc-lb, which adds a shared `X-HC-VPCE` header; the caller's `X-Real-Ip` → its VPC, which must have endpoints on).
  Workloads in an endpoint VPC may read parameters/secrets/AppConfig and use queues/topics without keys, like an instance role.
- **SNS http subscriptions** may not point at HomeCloud's own containers or the host (no dot-less names; 127/8, 10/8, 172.16/12, 192.168/16, 169.254/16,
  100.64/10 (tailnet), 198.18/15, multicast and IPv6 private ranges are refused, and delivery connects to the address that
  was checked, against DNS rebinding), so a published message can't reach the Docker proxy or the home network.
- **SQS honest limit**: ElasticMQ keeps queue definitions on disk, messages in memory.
- **GPU** (owner request: "my GPU is sitting idle"): `g.small` (2 CPU, 1.5 GB, NVIDIA `DeviceRequests`), at most 3 GPU
  workloads so the 4 GB card isn't overbooked; needs the NVIDIA Container Toolkit (`ansible --tags gpu`, run by the owner).
- **Stacks** call hc-api's own routes in-process (`app.inject` with a per-process token), so templates get exactly the
  Console's checks, audit entries and reconciler kicks. Rollback = apply the previous template (or nothing).

## Update 2026-12-12: which routes an API key can use (as built)
API keys are for the `hc` CLI and the `aws` CLI. They sign requests with AWS Signature V4 (the body is signed too) and
are checked against an **exact list of routes**, never URL prefixes:
- **`stacks` scope**: everything under `/v1/stacks` (validate, preview, create, update, delete templates), plus the
  read-only lists below.
- **`read` scope**: only these `GET` lists and details: instances, services (and their events), VPCs, subnets,
  security groups, buckets and object listings, volumes, queues, topics, alarms, AppConfig applications.
- **`ssm` / `secretsmanager` scopes**: the AWS-compatible door `POST /aws` (Parameter Store and Secrets Manager
  actions, as the `aws` CLI sends them); `read` there allows only the read actions.
- **Never with a key** (Console only): file downloads, container logs, AppConfig contents, users and invites, backups,
  updates, real AWS stacks, settings. Anything else answers `403` "API keys can use /v1/stacks and read-only lists".
- A key can't do more than its owner can now (ADR-0011): a disabled owner's keys stop working; a Read-only owner's
  keys are read-only.

## Update 2026-12-12: choosing the KMS key
- SecureString parameters and secrets can be encrypted with any **enabled** KMS key, not only `alias/homecloud-default`
  (AWS: `KeyId` / `KmsKeyId`): in the Console (a "KMS key" picker, default first), in templates (`KeyId` on
  `HC::SSM::Parameter`, `KmsKeyId` on `HC::SecretsManager::Secret`) and through `/aws`.
- A disabled, scheduled-for-deletion or unknown key is refused before anything is stored, with the reason; a key id is
  stored as its alias. A new version of a parameter **keeps its key** unless another is chosen (before, it silently
  went back to the default). A key in use still can't be deleted.

## Update 2026-12-16: corrections (checked against the code)
- **When `ssm:` / `secret:` values are read:** when HomeCloud *creates* a container, not at every start. Stop + Start or
  Reboot keeps the old value. To pick up a new value: scale the service to 0 and back up (or deploy a new revision);
  terminate and relaunch an instance.
- **Read-only owners and `/aws`:** a key whose owner is Read-only is refused at `/aws` completely (that door serves secret
  values); it still works for the read-only `/v1` lists.
- **SNS through `/aws`:** `Publish` and `ListTopics` need a key with the `ssm` or `stacks` scope.
- **KMS key in templates:** fixed 2026-12-16. The template check refused `KeyId` / `KmsKeyId` ("unknown property")
  although the stack engine supported them; it accepts them now.
