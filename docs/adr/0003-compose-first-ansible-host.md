# ADR-0003: Docker Compose first, host managed by Ansible

- **Status:** Accepted (v1), amended by ADR-0004 (workloads are created by hc-api through the Docker API) and ADR-0005 (Ansible runs inside WSL2). The planned move to K3s was dropped in v2
- **Date:** 2026-11-26
- **Phase:** 0

## Context
We need to rebuild the host reproducibly (FR-01, NFR-05) and run containers with little RAM.

## Options considered
1. **Compose + Ansible**: low overhead, teaches container fundamentals, and the playbook doubles as DR documentation.
2. **K3s from day one**: about 0.5–1 GB of extra overhead and a steeper learning curve before anything is demoable.
3. **Nomad**: a niche skill with less overlap with AWS/EKS.

## Decision
Option 1 for Phases 0–4. Move to K3s in Phase 5 (ADR to follow). Ansible runs in `local` mode on the
laptop by default, and can also run over Tailscale SSH from the main PC.

## Consequences
- One Compose file per stack under `stacks/`, sharing named external networks.
- Ansible roles must be idempotent. Re-running the playbook is the Phase 0 exit test.
