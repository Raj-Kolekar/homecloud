// Phase 10 (ADR-0012): DNS records you add in home.internal. Route 53 private hosted zone, done with what Docker has:
//  - ALIAS → an instance or service: an extra Docker DNS alias on its containers. Follows new addresses and every copy;
//    applied to running containers right away (they reconnect to their subnet network: a sub-second blip).
//  - CNAME → another home.internal name: resolved to the instance/service behind it and added as an alias the same way.
//  - A → fixed IPv4 addresses: /etc/hosts lines in containers of the chosen VPC (or every VPC) created from now on
//    (launch, scale out, deploy). Docker writes /etc/hosts at create time; a restart keeps the old file.
// Like the automatic names, aliases answer inside the target's subnet (Docker's DNS is per network).
import { dnsLabelProblem, ipv4Problem, type DnsRecord, type DnsType } from '@homecloud/shared';
import type { Db } from '../db.ts';
import type { Docker } from '../docker.ts';
import { HttpError } from '../net/store.ts';
import { randomBytes } from 'node:crypto';

export interface DnsRow { id: string; name: string; type: DnsType; target: string; vpc_id: string | null; created_by: string; created_at: number }
/** What the records point at: the live instances and services (id, name, subnet's VPC). */
export interface DnsWorld { resources: { id: string; name: string; kind: 'instance' | 'service'; vpcId: string | null }[]; vpcIds: Set<string> }

const ZONE = 'home.internal';

export class DnsRecords {
  private db: Db;
  constructor(db: Db) { this.db = db; }

  rows(): DnsRow[] { return this.db.prepare('SELECT * FROM dns_records ORDER BY name').all() as unknown as DnsRow[]; }

  /** The instance/service a name ends at (following CNAMEs), or null. */
  resolve(name: string, w: DnsWorld, depth = 0): { id: string; name: string } | null {
    if (depth > 8) return null;
    const r = w.resources.find((x) => x.name === name);
    if (r) return r;
    const rec = this.rows().find((x) => x.name === name);
    if (!rec) return null;
    if (rec.type === 'ALIAS') return w.resources.find((x) => x.id === rec.target) ?? null;
    if (rec.type === 'CNAME') return this.resolve(rec.target, w, depth + 1);
    return null;
  }

  create(b: { name: string; type: DnsType; target: string; vpcId?: string | null }, by: string, w: DnsWorld): DnsRow {
    const name = b.name.replace(new RegExp(`\\.${ZONE.replace('.', '\\.')}$`), '');
    const p = dnsLabelProblem(name);
    if (p) throw new HttpError(400, p);
    if (w.resources.some((x) => x.name === name)) throw new HttpError(409, `${name}.${ZONE} already points at the ${w.resources.find((x) => x.name === name)!.kind} ${name}.`);
    if (this.rows().some((x) => x.name === name)) throw new HttpError(409, `There is already a record for ${name}.${ZONE}.`);
    let target = b.target.trim();
    let vpc: string | null = null;
    if (b.type === 'ALIAS') {
      if (!w.resources.some((x) => x.id === target)) throw new HttpError(400, 'Pick an instance or service.');
    } else if (b.type === 'CNAME') {
      target = target.replace(new RegExp(`\\.${ZONE.replace('.', '\\.')}$`), '');
      if (target === name) throw new HttpError(400, 'A name can\'t point at itself.');
      if (!this.resolve(target, w)) throw new HttpError(400, `${target}.${ZONE} isn't an instance, a service or an Alias/CNAME record here.`);
    } else {
      const ips = target.split(/[\s,]+/).filter(Boolean);
      if (!ips.length || ips.length > 4) throw new HttpError(400, 'One to four IPv4 addresses.');
      const bad = ips.find((ip) => ipv4Problem(ip));
      if (bad) throw new HttpError(400, `${bad}: ${ipv4Problem(bad)}`);
      target = ips.join(',');
      vpc = b.vpcId ?? null;
      if (vpc && !w.vpcIds.has(vpc)) throw new HttpError(400, 'Pick a VPC (or all VPCs).');
    }
    const row: DnsRow = { id: `rec-${randomBytes(4).toString('hex')}`, name, type: b.type, target, vpc_id: vpc, created_by: by, created_at: Date.now() };
    this.db.prepare('INSERT INTO dns_records (id, name, type, target, vpc_id, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(row.id, row.name, row.type, row.target, row.vpc_id, row.created_by, row.created_at);
    return row;
  }

  remove(id: string): DnsRow {
    const row = this.rows().find((x) => x.id === id);
    if (!row) throw new HttpError(404, 'No such record.');
    const users = this.rows().filter((x) => x.type === 'CNAME' && x.target === row.name);
    if (users.length) throw new HttpError(409, `${users.map((u) => `${u.name}.${ZONE}`).join(', ')} point${users.length === 1 ? 's' : ''} at it. Delete ${users.length === 1 ? 'that' : 'those'} first.`);
    this.db.prepare('DELETE FROM dns_records WHERE id = ?').run(id);
    return row;
  }

  /** Extra Docker aliases for an instance or service's containers (Alias records and CNAMEs ending at it). */
  aliasesFor(resourceId: string, w: DnsWorld): string[] {
    const out: string[] = [];
    for (const r of this.rows()) {
      if (r.type === 'A') continue;
      if (this.resolve(r.name, w)?.id === resourceId) out.push(r.name, `${r.name}.${ZONE}`);
    }
    return out;
  }

  /** /etc/hosts lines for containers in a VPC: the A records for that VPC and for all VPCs. */
  hostsFor(vpcId: string | null): string[] {
    return this.rows().filter((r) => r.type === 'A' && (!r.vpc_id || r.vpc_id === vpcId))
      .flatMap((r) => r.target.split(',').map((ip) => `${r.name}.${ZONE}:${ip}`));
  }

  views(w: DnsWorld, vpcName: (id: string) => string | null): DnsRecord[] {
    return this.rows().map((r) => {
      const res = r.type === 'ALIAS' ? w.resources.find((x) => x.id === r.target) : null;
      return {
        id: r.id, custom: true, name: `${r.name}.${ZONE}`, type: r.type, target: r.target, subnet: null,
        value: r.type === 'ALIAS' ? (res ? `${res.kind} ${res.name}` : '(target gone)') : r.type === 'CNAME' ? `${r.target}.${ZONE}` : r.target.replace(/,/g, ', '),
        note: r.type === 'A' ? `in ${r.vpc_id ? (vpcName(r.vpc_id) ?? r.vpc_id) : 'every VPC'} · containers created from now on` : 'answers inside the target\'s subnet',
      };
    });
  }
}

/** Gives running containers of a resource their current aliases. Docker fixes aliases per network connection, so each
 *  container reconnects to its subnet network (a sub-second blip). Called only when a record for it changes. */
export async function applyAliases(docker: Docker, resourceId: string, aliases: string[]): Promise<number> {
  const mine = (await docker.running()).filter((c) => c.labels['hc.id'] === resourceId || c.labels['hc.service'] === resourceId);
  let n = 0;
  for (const c of mine) {
    const net = `hc-${c.labels['hc.subnet']}`;
    try {
      await docker.disconnectNetwork(net, c.name);
      // Back on the network whatever happens: with the new names, else with none (the next record change or a
      // restart adds them), so a slow Docker call can't leave a running container cut off.
      try { await docker.connectNetwork(net, c.name, aliases); } catch { await docker.connectNetwork(net, c.name, []); }
      n++;
    } catch { /* this copy keeps its old names; carry on with the others */ }
  }
  return n;
}
