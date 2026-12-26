# App services: parameters, secrets, queues, topics, KMS, AppConfig

## Parameter Store: save settings for my apps
HomeCloud's **Parameter Store** (AWS: SSM Parameter Store) keeps settings under names that look like paths, for example
`/web/db-url`. Open **Parameter Store → Create parameter**.

- **String:** plain text. **StringList:** values separated by commas. **SecureString:** encrypted with a KMS key; you must
  press Decrypt to see it, and that is written to the audit log.
- A name starts with `/` and has letters, digits, `_`, `-`, `.` and `/`, up to 200 characters.
- A value can be up to 4 KB.
- Changing a parameter makes a **new version**. The last 20 versions are kept in its history.

Use it in an instance or service with the variable value `ssm:/web/db-url`.

## Secrets: store passwords and rotate them
HomeCloud's **Secrets** page (AWS: Secrets Manager) keeps passwords encrypted with KMS. **Create secret** can generate a
password (12 to 64 characters, default 24) or store what you type: plain text, or JSON such as
`{"user":"app","password":"..."}`, up to 16 KB.

- **Show** reveals the value and writes that to the audit log.
- **New value** saves a new version. It becomes AWSCURRENT and the old one AWSPREVIOUS. 10 versions are kept.
- **Rotate** makes a new random password of 24 characters. It changes only the secret: you must change the password in
  the database or app yourself.

A secret that an instance or service uses can't be deleted: "web-1 uses this secret in their environment. Remove it there
first." Read-only users can't see secret values.

## Use a parameter or secret in an instance or service (environment variables)
In HomeCloud give an environment variable one of these values, and HomeCloud fills in the real value when it creates the
container:

```text
GREETING=ssm:/web/greeting
DB_PASSWORD=secret:db-password
DB_USER=secret:db#user
```

`secret:db#user` reads one field of a JSON secret. The Console shows only the reference, not the value. The parameter or
secret must exist first: "Environment DB_PASSWORD: secret db-password does not exist. Create it in Secrets Manager first."

Limits: 40 variables, 4 KB per value. Names use letters, digits and `_`. If a value can't be read when the container is
created, the instance waits ("Waiting for its environment") and tries again every 30 seconds.

## My app still uses the old secret or parameter after I changed it
HomeCloud reads `ssm:` and `secret:` values when it **creates** a container. A running container keeps the old value, and
so does an instance after Reboot, or after Stop and Start, because that is still the same container.

To use the new value:

- **Service:** scale it to 0 copies and back up, or deploy a new revision. New copies read the new value.
- **Instance:** terminate it and launch it again with the same settings. Keep its data on a volume, so nothing is lost.

Apps that read the value themselves over a VPC endpoint (`http://ssm.home.internal` or
`http://secretsmanager.home.internal`) get the new value at their next read, without a restart.

## KMS keys: which key encrypts my secrets
HomeCloud encrypts SecureString parameters, secrets and API keys with KMS keys (AWS: KMS). The key
`alias/homecloud-default` is made for you and is used unless you pick another one when you create the value. Create more
keys on the **KMS keys** page.

- **Disable** a key: values encrypted with it can't be read until you enable it again.
- **Schedule deletion:** the key is deleted after 7 days. You can cancel until then. A key that still encrypts parameters
  or secrets can't be deleted.
- The default key can't be disabled or deleted, because it protects your API keys.

KMS keys are always part of the nightly backup. Without them, encrypted values could never be read again.

## Queues: send work between parts of my app
HomeCloud queues work like Amazon SQS. Open **Queues → Create queue**.

- **Standard:** fast; a message can arrive more than once. **FIFO:** in order; the name must end in `.fifo`.
- **Visibility timeout:** how long a message stays hidden after someone picks it up (default 30 seconds).
- **Dead-letter queue:** messages that fail a number of times (default 5) move there. Create that queue first.

**Send / poll** lets you try it from the Console. **Purge** deletes all messages. Messages are kept for 4 days, but they
are held in memory: if hc-sqs restarts, waiting messages are lost. The queues themselves stay.

Apps in a VPC with endpoints on use `http://sqs.home.internal`. On the laptop:

```powershell
aws sqs list-queues --region home-1 --endpoint-url http://127.0.0.1:9324 --profile homecloud-api
```

Any saved profile works: the queue server doesn't check the key, but the aws CLI needs one to sign the request.

## Topics: publish once, deliver to many
A HomeCloud topic (AWS: SNS) delivers one message to all its subscriptions. Create it on the **Topics** page, press
**Subscribe**, and choose:

- **My phone:** the same ntfy push as your alarms.
- **A queue:** one of your HomeCloud queues.
- **A web address:** HomeCloud sends the message as a JSON POST. The address must be on the public internet. Private
  addresses (your VPCs, home network, the laptop, Tailscale) are refused: "that address is private".

Press **Publish** to send a test. "Last deliveries" shows what arrived or failed. To reach an app inside a VPC, subscribe a
queue and let the app read the queue. Alarms can publish to a topic too.

## AppConfig: feature flags and settings without a redeploy
HomeCloud's **AppConfig** page (AWS: AppConfig) changes an app's behavior while it runs.

1. **Create application**, for example `shop`, with its environments (default `production`, up to 5).
2. Add a **profile**: feature flags such as `{"new-checkout": {"enabled": false}}`, or any JSON, up to 64 KB.
3. Edit it to save a new version. Nothing changes for apps yet.
4. Deploy the version to an environment: **all at once**, or in **25 % steps** every 10 seconds. **Roll back** returns to
   the version before.

Your app reads it in a VPC with endpoints turned on, and should ask again from time to time:

```text
GET http://appconfig.home.internal/applications/shop/environments/production/configurations/flags?client_id=<id>
```

Use a fixed `client_id` per user or copy, so each one always gets the same version during a gradual rollout.

## API keys for the command line
A HomeCloud API key lets the `hc` CLI and the `aws` CLI sign in (AWS: IAM access keys). Open **Settings → API keys**, name
it, choose scopes and press **Create key**. The secret is shown once.

| Scope | Allows |
|---|---|
| `stacks` | create, update and delete stacks, plus read-only lists |
| `read` | read-only lists, parameters and secret values |
| `ssm` | read and write parameters |
| `secretsmanager` | read and write secrets |

A key can't do more than its owner. It stops when the owner is disabled. Keys never work for file downloads, container
logs, users, backups, updates, settings or the AWS pages. A bucket needs its own access key, made on the bucket's page.
