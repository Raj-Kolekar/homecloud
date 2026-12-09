#!/bin/sh
# HomeCloud: let WSL's mirrored localhost reach ports Docker publishes on 127.0.0.1 (ADR-0005).
#
# With WSL mirrored networking, localhost traffic from Windows arrives on the "loopback0" interface, not "lo".
# Docker 28+ then breaks it twice:
#   1. raw PREROUTING drops traffic to a 127.0.0.1-published port unless it arrives on "lo";
#   2. nat PREROUTING DNATs it straight to the container with source 127.0.0.1, so the reply can't come back.
# Two narrow exceptions fix both, only for destination 127.0.0.1 arriving on loopback0:
#   raw  PREROUTING: ACCEPT  (skip Docker's drop)
#   nat  PREROUTING: RETURN  (skip Docker's DNAT, so docker-proxy listening on 127.0.0.1 answers instead)
# Traffic from the LAN (eth*) or any other interface still hits Docker's rules unchanged.
#
# Idempotent: adds the rules if missing and moves them back to position 1 if Docker inserted rules above them.
set -eu
TAG=homecloud-wsl-loopback

# Not on WSL mirrored networking: nothing to do.
ip link show loopback0 >/dev/null 2>&1 || exit 0

ensure_top() { # ensure_top <table> <target>
  table=$1; target=$2
  first=$(iptables -t "$table" -S PREROUTING | sed -n 2p)
  case "$first" in *"$TAG"*) return 0 ;; esac
  while iptables -t "$table" -D PREROUTING -i loopback0 -d 127.0.0.1/32 -m comment --comment "$TAG" -j "$target" 2>/dev/null; do :; done
  iptables -t "$table" -I PREROUTING 1 -i loopback0 -d 127.0.0.1/32 -m comment --comment "$TAG" -j "$target"
  logger -t hc-loopback-fix "inserted $table PREROUTING exception ($target) for loopback0 -> 127.0.0.1"
}

ensure_top raw ACCEPT
ensure_top nat RETURN
