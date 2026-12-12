#!/usr/bin/env bash
# Phase 7 (ADR-0006): store the "homecloud" IAM user's access key for hc-api. Run inside WSL from ~/homecloud:
#   ./scripts/aws-credentials.sh
# Asks for the 12-digit account id of YOUR PERSONAL account, the key id and the secret (typed hidden; nothing is
# printed). Writes secrets/aws.env (gitignored, mode 600). hc-api refuses any key whose account differs from the id.
# Then restart hc-api:  docker compose -f stacks/console.yml up -d hc-api
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p secrets
out=secrets/aws.env

read -r -p "AWS account id (12 digits, personal account): " account
[[ "$account" =~ ^[0-9]{12}$ ]] || { echo "That isn't a 12-digit account id." >&2; exit 1; }
read -r -p "Access key id of the homecloud user (AKIA...): " key_id
[[ "$key_id" =~ ^AKIA[A-Z0-9]{16}$ ]] || { echo "That doesn't look like an IAM user access key id (AKIA + 16 characters)." >&2; exit 1; }
read -r -s -p "Secret access key (hidden): " secret; echo
[[ ${#secret} -eq 40 ]] || { echo "A secret access key is 40 characters." >&2; exit 1; }

umask 077
cat > "$out" <<ENV
# Written by scripts/aws-credentials.sh. Gitignored. The homecloud IAM user (hc-guardrails), personal account only.
HC_AWS_ACCOUNT_ID=$account
AWS_ACCESS_KEY_ID=$key_id
AWS_SECRET_ACCESS_KEY=$secret
ENV
chmod 600 "$out"
unset secret
echo "Saved $out. Restart hc-api: docker compose -f stacks/console.yml up -d hc-api"
