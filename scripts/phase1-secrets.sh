#!/usr/bin/env bash
# Phase 1: creates the shared token that hc-agent (Windows) uses to talk to hc-api (WSL). Run inside WSL:
#   ./scripts/phase1-secrets.sh
# Writes:
#   secrets/hc.env                                  HC_AGENT_TOKEN=...   (gitignored, chmod 600)
#   %LOCALAPPDATA%\HomeCloud\agent.token on Windows  (read by the HomeCloud-Agent task)
# Safe to re-run: an existing token is kept unless you pass --rotate.
set -euo pipefail
cd "$(dirname "$0")/.."

cmd=/mnt/c/Windows/System32/cmd.exe
[ -x "$cmd" ] || { echo "Run this inside WSL (needs $cmd)"; exit 1; }
win_local=$("$cmd" /c 'echo %LOCALAPPDATA%' 2>/dev/null | tr -d '\r')
win_dir="$(wslpath "$win_local")/HomeCloud"
win_token="$win_dir/agent.token"
env_file=secrets/hc.env

token=""
if [ "${1:-}" != "--rotate" ]; then
  [ -f "$env_file" ] && token=$(sed -n 's/^HC_AGENT_TOKEN=//p' "$env_file")
  [ -z "$token" ] && [ -f "$win_token" ] && token=$(tr -d '\r\n' < "$win_token")
fi
if [ -z "$token" ]; then
  token=$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')
  echo "Generated a new hc-agent token."
fi

umask 077
mkdir -p secrets "$win_dir"
printf 'HC_AGENT_TOKEN=%s\n' "$token" > "$env_file"
printf '%s' "$token" > "$win_token"
chmod 600 "$env_file"
echo "Wrote $env_file and $win_local\HomeCloud\agent.token (same token)."
echo "If hc-api or hc-agent were already running, restart them so they pick it up."
