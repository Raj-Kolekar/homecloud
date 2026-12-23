#!/usr/bin/env bash
# Exit checks for the Linux side. Run inside the host: ./scripts/verify-host.sh
# Detects WSL2 (ADR-0005, default) vs bare-metal Ubuntu (ADR-0001, superseded) and runs the matching checks.
# The Windows side has its own checks: scripts/windows/verify-host.ps1
set -uo pipefail

pass=0; fail=0
check() { # check "<description>" <command...>
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then echo "PASS  $desc"; pass=$((pass+1))
  else echo "FAIL  $desc"; fail=$((fail+1)); fi
}

if grep -qi microsoft /proc/sys/kernel/osrelease 2>/dev/null; then profile=wsl; else profile=ubuntu; fi
echo "Profile: $profile"

check "Ubuntu 24.04+"                 bash -c '. /etc/os-release && [ "$ID" = ubuntu ] && dpkg --compare-versions "$VERSION_ID" ge 24.04'
check "systemd is PID 1"              bash -c '[ "$(ps -p 1 -o comm=)" = systemd ]'
check "Unattended upgrades enabled"   grep -q 'Unattended-Upgrade "1"' /etc/apt/apt.conf.d/20auto-upgrades

if [ "$profile" = wsl ]; then
  check "Running on WSL 2"              bash -c 'grep -qi "microsoft.*WSL2\|WSL2" /proc/sys/kernel/osrelease'
  check "/etc/wsl.conf has systemd=true" grep -Eq '^\s*systemd\s*=\s*true' /etc/wsl.conf
  check "Docker waits for the name server" test -s /etc/systemd/system/docker.service.d/10-homecloud-wait-dns.conf
  check "Windows PATH not appended"     bash -c '! echo "$PATH" | grep -q "/mnt/c/"'
  check "Loopback exception on top (raw)" bash -c '! ip link show loopback0 >/dev/null 2>&1 || sudo iptables -t raw -S PREROUTING | sed -n 2p | grep -q homecloud-wsl-loopback'
  check "Loopback exception on top (nat)" bash -c '! ip link show loopback0 >/dev/null 2>&1 || sudo iptables -t nat -S PREROUTING | sed -n 2p | grep -q homecloud-wsl-loopback'
  check "hc-loopback-fix timer enabled"   bash -c '[ "$(systemctl is-enabled hc-loopback-fix.timer)" = enabled ]'
else
  check "Root disk on LUKS (dm-crypt)"  bash -c 'lsblk -o TYPE | grep -q crypt'
  check "Lid switch ignored"            grep -Eq '^HandleLidSwitch=ignore' /etc/systemd/logind.conf
  check "Sleep targets masked"          bash -c '[ "$(systemctl is-enabled sleep.target 2>/dev/null)" = masked ]'
  check "SSH password auth disabled"    bash -c 'sudo sshd -T | grep -q "^passwordauthentication no"'
  check "UFW active, default deny in"   bash -c 'sudo ufw status verbose | grep -q "Status: active" && sudo ufw status verbose | grep -q "deny (incoming)"'
  check "UFW allows tailscale0"         bash -c 'sudo ufw status | grep -q tailscale0'
  check "Tailscale connected"           bash -c 'tailscale status --json | jq -e ".BackendState == \"Running\""'
fi

check "Docker running"                docker info
check "Docker starts at boot"         bash -c '[ "$(systemctl is-enabled docker)" = enabled ]'
check "Compose v2 available"          docker compose version
check "Docker address pool set"       bash -c 'jq -e ".[\"default-address-pools\"] | length > 0" /etc/docker/daemon.json'
check "Networks hc-platform, hc-obs"  bash -c 'for n in hc-platform hc-obs; do docker network inspect $n >/dev/null || exit 1; done'
check "hc-obs is internal"            bash -c '[ "$(docker network inspect -f "{{.Internal}}" hc-obs)" = true ]'
check "No container port on 0.0.0.0" bash -c '! docker ps --format "{{.Ports}}" | grep -Eq "0\.0\.0\.0:|\[::\]:|:::"'
check "No bind mounts from /mnt/c"    bash -c 'ids=$(docker ps -q); [ -z "$ids" ] || ! docker inspect -f "{{range .Mounts}}{{.Source}} {{end}}" $ids | grep -q "/mnt/"'

echo "----"; echo "$pass passed, $fail failed"
[ "$fail" -eq 0 ]
