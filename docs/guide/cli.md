# Command line: the hc CLI and the aws CLI

## Install and set up the hc CLI
`hc` is HomeCloud's command line. It is part of the HomeCloud folder (the repository) and needs Node 26. Open a terminal in
that folder and run this once, so `hc` works in every new terminal:

```powershell
npm install -g ./apps/hc-cli
```

1. In the Console open **Settings → API keys**, create a key with the scopes you need and copy the command it shows.
2. Run it. It looks like this:

```powershell
hc configure --endpoint http://127.0.0.1:3001 --key-id <key-id> --secret <secret>
hc stack list
```

On the laptop the endpoint is `http://127.0.0.1:3001`. From another device on Tailscale it is
`https://<laptop>.<tailnet>.ts.net/api`. The settings are saved in `.homecloud/config.json` in your home folder. The
variables `HC_ENDPOINT`, `HC_ACCESS_KEY_ID` and `HC_SECRET_ACCESS_KEY` override them.

## hc commands: stacks
With the HomeCloud `hc` CLI and a key with the `stacks` scope you can manage stacks from templates, as with
`aws cloudformation`:

```bash
hc stack validate -f templates/web-demo.yaml              # check the file, show the creation order
hc stack preview web-demo -f templates/web-demo.yaml      # what would change
hc stack deploy web-demo -f templates/web-demo.yaml       # preview, ask, then create or update
hc stack deploy web-demo -f templates/web-demo.yaml --param Copies=3 --yes
hc stack list
hc stack events web-demo
hc stack delete web-demo                                  # removes everything the stack made
```

`deploy` and `delete` ask before they start; `--yes` skips the question. They print events until the stack is done, and
end with an error code if it failed or was rolled back. `-p` is short for `--param`.

## hc commands: lists, parameters and secrets
The HomeCloud `hc` CLI also lists resources (scope `read` or `stacks`) and reads parameters and secrets (scopes `ssm`,
`secretsmanager` or `read`; writing needs `ssm`):

```bash
hc instance ls
hc service ls
hc vpc ls
hc bucket ls
hc queue ls
hc ssm get /web/greeting
hc ssm get /web/db-url --decrypt                  # SecureString
hc ssm put /web/greeting hello --overwrite        # a new version
hc ssm put /web/db-url <value> --secure           # SecureString
hc secret get db-password
hc help
```

The CLI can't launch instances or create services directly. Put them in a template and use `hc stack deploy`.

## Use the aws CLI with HomeCloud
The normal `aws` CLI works with three HomeCloud addresses on the laptop. Install it once with
`winget install -e --id Amazon.AWSCLI` and open a new terminal. Use region `home-1`.

| Service | `--endpoint-url` | Key |
|---|---|---|
| S3 (buckets) | `http://127.0.0.1:3900` | access key from the bucket's page |
| Parameter Store, Secrets Manager, SNS publish | `http://127.0.0.1:3001/aws` | API key from Settings |
| SQS (queues) | `http://127.0.0.1:9324` | not checked by HomeCloud |

Always add `--profile`: without it the aws CLI uses your real AWS account, or finds no key. Don't run `aws login` for
HomeCloud: that signs in to real AWS.

## Use aws ssm and aws secretsmanager with HomeCloud
HomeCloud parameters and secrets need an **API key** (starts with `HCAK`, from **Settings → API keys**), not a bucket's access
key (starts with `GK`). Save it once under its own name:

```powershell
aws configure set aws_access_key_id <key-id> --profile homecloud-api
aws configure set aws_secret_access_key <secret> --profile homecloud-api
aws configure set region home-1 --profile homecloud-api
aws configure set endpoint_url http://127.0.0.1:3001/aws --profile homecloud-api
```

Then, for example:

```powershell
aws ssm get-parameter --name /demo/greeting --profile homecloud-api
aws secretsmanager get-secret-value --secret-id db-password --profile homecloud-api
aws sns publish --topic-arn arn:aws:sns:home-1:000000000000:alerts --message hi --profile homecloud-api
```

## Which aws commands does HomeCloud support
HomeCloud speaks only a part of the AWS API. Anything else answers "is not supported by HomeCloud".

- **ssm:** get-parameter, get-parameters, get-parameters-by-path, describe-parameters, put-parameter, delete-parameter.
- **secretsmanager:** get-secret-value, list-secrets, describe-secret, create-secret, put-secret-value, rotate-secret.
- **sns:** publish and list-topics. The key needs the `ssm` or `stacks` scope.
- **sqs:** the queue commands of ElasticMQ, the queue server.
- **s3:** the commands of Garage, the storage server. It has no versioning.

There is no `aws ec2`, `aws ecs` or `aws cloudformation` for HomeCloud: use the Console or the `hc` CLI. KMS keys are
managed in the Console only.

## Admin commands on the laptop (cli.ts)
Some HomeCloud jobs are run in WSL inside the hc-api container, because they must work when nobody can sign in. Passwords
and passphrases are asked for, never typed in the command.

```bash
docker exec -it hc-api node src/cli.ts create-admin --username <name>
docker exec -it hc-api node src/cli.ts reset-password --username <name>
docker exec -it hc-api node src/cli.ts reset-totp --username <name>      # lost authenticator
docker exec hc-api node src/cli.ts list-users
docker exec hc-api node src/cli.ts delete-user --username <name>       # when nobody can sign in to delete them
docker exec hc-api node src/cli.ts backup-list
docker exec -it hc-api node src/cli.ts backup-restore --run <id>
docker exec -it hc-api node src/cli.ts logs-decrypt --in <file>          # a log archive from S3
docker exec hc-api node src/cli.ts ops-status                            # last health check
docker exec hc-api node src/cli.ts ops-sweep --wait                      # health check now
docker exec hc-api node src/cli.ts ops-clear --signature <failure>       # a repeated failure is fixed: count again
```

`reset-password` and `reset-totp` sign that user out everywhere.
