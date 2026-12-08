# ADR-0001: Host OS — Ubuntu Server 24.04 on bare metal

- **Status:** Superseded by ADR-0005 (owner keeps Windows; HomeCloud runs in WSL2)
- **Date:** 2026-11-26
- **Phase:** 0

## Context
The server laptop (HP Pavilion Gaming 15-ec1xxx, Ryzen 5 4600H, 7.4 GB RAM) currently runs
Windows 11 Home with no WSL or Docker. The design assumes Ubuntu Server 24.04 with LUKS, UFW,
logind lid-ignore and Tailscale SSH. RAM is the scarcest resource (NFR-07).

## Options considered
1. **Ubuntu Server 24.04 bare metal (wipe Windows)** — ~0.5 GB OS overhead, no desktop, real UFW/LUKS/systemd,
   matches design 1:1, Ansible-reproducible. Con: loses Windows on this machine.
2. **Windows 11 Home + WSL2 + Docker** — keeps Windows. Cons: Windows + WSL VM eat ~3 GB of 8 GB; Home has no
   Hyper-V/BitLocker management; UFW/logind don't apply; WSL networking (NAT) complicates Tailscale;
   Windows Update reboots; not reproducible with Ansible.
3. **Dual boot** — keeps both, but the server must always be booted into Ubuntu, so it adds complexity for no benefit.

## Decision
Option 1. The laptop is dedicated to being the server. Windows remains on your main PC, which acts as
the admin machine (browser, SSH over Tailscale, and optionally Ansible).

## Consequences
- Phase 0 includes a manual OS install (tasks 0.B).
- Until the install, docs/Ansible can be developed here, but nothing can be verified.
- LUKS means reboots need the passphrase typed at the console; TPM2/Clevis auto-unlock is a Phase 4 option.
