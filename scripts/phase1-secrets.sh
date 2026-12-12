#!/usr/bin/env bash
# Creates the local secrets HomeCloud needs and keeps the ones that already exist. Run inside WSL:
#   ./scripts/phase1-secrets.sh            (safe to re-run: existing values are kept, missing ones are added)
#   ./scripts/phase1-secrets.sh --rotate   (new hc-agent token; the other values stay)
# Writes:
#   secrets/hc.env (gitignored, chmod 600):
#     HC_AGENT_TOKEN       hc-agent (Windows) / hc-netd / VictoriaMetrics → hc-api          (Phase 1)
#     GARAGE_RPC_SECRET    Garage node secret                                                 (Phase 4)
#     GARAGE_ADMIN_TOKEN   hc-api → Garage admin API                                          (Phase 4)
#     HC_S3_KEY_ID / HC_S3_SECRET   hc-api's own S3 key, imported into Garage on first start  (Phase 4)
#     HC_VPCE_TOKEN        hc-lb → hc-api header for VPC-endpoint requests                  (Phase 6)
#     HC_UPDATER_TOKEN     hc-api → hc-updater                                               (Phase 8.2)
#   %LOCALAPPDATA%\HomeCloud\agent.token on Windows (same value as HC_AGENT_TOKEN)
set -euo pipefail
cd "$(dirname "$0")/.."

cmd=/mnt/c/Windows/System32/cmd.exe
[ -x "$cmd" ] || { echo "Run this inside WSL (needs $cmd)"; exit 1; }
win_local=$("$cmd" /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r')
win_dir="$(wslpath "$win_local")/HomeCloud"
win_token="$win_dir/agent.token"
env_file=secrets/hc.env

umask 077
mkdir -p secrets "$win_dir"
touch "$env_file"

get() { sed -n "s/^$1=//p" "$env_file" | head -1; }
set_kv() { # replace or append KEY=VALUE without printing the value
  if grep -q "^$1=" "$env_file"; then sed -i "s|^$1=.*|$1=$2|" "$env_file"; else printf '%s=%s\n' "$1" "$2" >> "$env_file"; fi
}
hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }

# hc-agent token (kept unless --rotate; falls back to the Windows copy)
token=""
if [ "${1:-}" != "--rotate" ]; then
  token=$(get HC_AGENT_TOKEN)
  [ -z "$token" ] && [ -f "$win_token" ] && token=$(tr -d '\r\n' < "$win_token")
fi
if [ -z "$token" ]; then
  token=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
  echo "Generated a new hc-agent token."
fi
set_kv HC_AGENT_TOKEN "$token"
printf '%s' "$token" > "$win_token"

added=()
[ -n "$(get GARAGE_RPC_SECRET)" ]  || { set_kv GARAGE_RPC_SECRET "$(hex 32)"; added+=(GARAGE_RPC_SECRET); }
[ -n "$(get GARAGE_ADMIN_TOKEN)" ] || { set_kv GARAGE_ADMIN_TOKEN "$(hex 24)"; added+=(GARAGE_ADMIN_TOKEN); }
[ -n "$(get HC_S3_KEY_ID)" ]       || { set_kv HC_S3_KEY_ID "GK$(hex 12)"; added+=(HC_S3_KEY_ID); }
[ -n "$(get HC_S3_SECRET)" ]       || { set_kv HC_S3_SECRET "$(hex 32)"; added+=(HC_S3_SECRET); }
[ -n "$(get HC_VPCE_TOKEN)" ]      || { set_kv HC_VPCE_TOKEN "$(hex 32)"; added+=(HC_VPCE_TOKEN); }
[ -n "$(get HC_UPDATER_TOKEN)" ]   || { set_kv HC_UPDATER_TOKEN "$(hex 32)"; added+=(HC_UPDATER_TOKEN); }

# Phase 8.2: host facts the updater needs (your user id, the docker group), and the folder it deploys into.
mkdir -p "$HOME/homecloud-deploy"
cat > stacks/.env <<HOSTENV
# Written by scripts/phase1-secrets.sh (gitignored). hc-updater runs as you, with the docker group.
HC_UID=$(id -u)
HC_DOCKER_GID=$(getent group docker | cut -d: -f3)
HOSTENV

chmod 600 "$env_file"
echo "Wrote $env_file and $win_local\\HomeCloud\\agent.token."
[ ${#added[@]} -gt 0 ] && echo "Added: ${added[*]}"
echo "If the stack was already running, recreate it so the containers pick up new values."
