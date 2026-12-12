# ADR-0002: Run the 8 GB "lite" capacity profile

- **Status:** Superseded (v1 history). Replaced by ADR-0004 and ADR-0005 (v2, Windows + WSL2); Keycloak, Tempo and the CI job it budgets for were dropped in v2
- **Date:** 2026-11-26
- **Phase:** 0 (affects all)

## Context
The host has 7.4 GB usable RAM. The full design budget is ≈ 7.8 GB, which needs 16 GB.

## Decision
Use the design's lite profile (≈ 5.5 GB). Keycloak with a reduced JVM heap (≈ 512 MB), Tempo off by default
(enable on demand during tracing work), 7-day metrics/log retention, one CI job at a time, and every
container gets a `mem_limit`.

## Consequences
- Tracing demos (Phase 3) toggle Tempo on temporarily, or another component gets paused.
- Upgrading to 16 GB RAM (the laptop has 2 SO-DIMM slots) lets us go back to the full profile with no
  design changes. That's the cheapest capacity upgrade available.
