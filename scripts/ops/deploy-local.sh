#!/usr/bin/env bash
# Local deploy of committed `dev` work into the live stack (WSL). Used by the 12-hourly health-check run after a fix,
# and fine to run by hand:  wsl -d Ubuntu-24.04 -- bash -lc '~/homecloud/scripts/ops/deploy-local.sh [service ...]'
#
# ~/homecloud is a clone whose `origin` is the Windows repo, so this deploys what is COMMITTED on Windows `dev`.
# Guards:
#   - ~/homecloud must be on dev with no local changes; fast-forward only (never merges or rewrites history)
#   - a version with new database migrations is never installed (ADR-0009): exit 4, the owner does it
#   - builds and restarts only the services whose code changed (or the ones you name), `--wait` for healthchecks
#   - when a service does not come up healthy: back to the previous commit, rebuilt, exit 5
# Never pushes anywhere.
set -euo pipefail

STACK=stacks/console.yml
cd "$HOME/homecloud"
say() { printf '[deploy-local] %s\n' "$*"; }

[ "$(git rev-parse --abbrev-ref HEAD)" = dev ] || { say "~/homecloud is not on dev; refusing."; exit 2; }
[ -z "$(git status --porcelain --untracked-files=no)" ] || { say "~/homecloud has local changes; refusing."; exit 2; }

git fetch -q origin dev
old=$(git rev-parse HEAD)
new=$(git rev-parse origin/dev)
git merge-base --is-ancestor "$old" "$new" || { say "origin/dev is not ahead of $old (history differs); refusing."; exit 2; }

# ---- migrations: the code's MIGRATION_COUNT vs the live database's schema_version
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git show "$new:apps/hc-api/src/db.ts" > "$tmp/db.ts"
chmod -R a+rX "$tmp"
want=$(docker run --rm --network none -v "$tmp:/x:ro" --entrypoint node homecloud/hc-api:dev \
  -e "import('/x/db.ts').then((m) => console.log(m.MIGRATION_COUNT))")
have=$(docker exec hc-api node -e "const { DatabaseSync } = require('node:sqlite'); console.log(new DatabaseSync('/data/hc.db', { readOnly: true }).prepare('SELECT v FROM schema_version').get().v)")
if [ "$want" -gt "$have" ]; then
  say "dev ${new:0:7} has database migrations $((have + 1))..$want: not installed automatically (ADR-0009). The owner deploys it."
  exit 4
fi

# ---- which services
if [ "$#" -gt 0 ]; then
  services="$*"
else
  changed=$(git diff --name-only "$old" "$new")
  services=""
  add() { case " $services " in *" $1 "*) ;; *) services="$services $1" ;; esac; }
  while IFS= read -r f; do
    case "$f" in
      apps/hc-api/*|packages/shared/*|docs/*|README.md|CLAUDE.md) add hc-api ;;   # docs are baked in for the Assistant
    esac
    case "$f" in
      apps/console/*|packages/shared/*) add hc-console ;;
      apps/hc-netd/*) add hc-netd ;;
      apps/hc-updater/*) add hc-updater ;;
      stacks/*|config/*) add hc-api ;;
    esac
  done <<< "$changed"
  services=$(echo "$services" | xargs)
  if echo "$changed" | grep -q '^apps/hc-agent/'; then
    say "hc-agent changed: it runs from the Windows repo; restart the Windows task HomeCloud-Agent to load it."
  fi
fi

if [ "$old" != "$new" ]; then git merge -q --ff-only "$new"; say "~/homecloud ${old:0:7} -> ${new:0:7}"; else say "already at ${new:0:7}"; fi
if [ -z "$services" ]; then say "no container needs a rebuild."; exit 0; fi

say "building + starting: $services"
if docker compose -f "$STACK" up -d --build --wait --wait-timeout 300 $services; then
  say "OK: $services healthy at ${new:0:7}"
  exit 0
fi
say "FAILED to come up healthy; rolling back to ${old:0:7}"
git reset -q --hard "$old"
docker compose -f "$STACK" up -d --build --wait --wait-timeout 300 $services || say "rollback build also failed: needs the owner"
exit 5
