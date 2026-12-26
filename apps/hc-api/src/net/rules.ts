// Renders the desired firewall for all VPCs as iptables-restore text. Pure function: hc-api renders it,
// hc-netd applies it (it holds NET_ADMIN, hc-api doesn't). See docs/v2/02-phase-plans.md.
//
// filter table, chain HC-VPC (jumped to from the top of Docker's DOCKER-USER chain):
//   1. replies of allowed connections pass                         (stateful, like AWS security groups)
//   2. a "data" subnet may not send anything outside its VPC        (isolated subnet)
//   3. new connections INTO a subnet that has security groups → HC-SG-<id>: allow listed sources/ports, drop the rest
//   4. subnets of the same VPC may reach each other                 (the AWS "local" route)
//   5. any other NEW connection into a subnet is dropped          (other VPCs, the LAN: Docker's own guard is off, see docker.ts)
//   6. RETURN: everything else continues to Docker's rules (internet egress, masquerade)
// nat table, chain HC-NAT (top of POSTROUTING): traffic inside a VPC keeps its real source address (no masquerade).
import { createHash } from 'node:crypto';
import type { NetdRuleset, SgProtocol, SubnetType } from '@homecloud/shared';
import { bridgeOf } from './store.ts';

export interface RuleInput {
  vpcs: { id: string; name: string; cidr: string }[];
  subnets: { id: string; vpc_id: string; name: string; cidr: string; type: SubnetType; state: string }[];
  rules: { sg_id: string; protocol: SgProtocol; port_from: number | null; port_to: number | null; source: string; description: string }[];
  attachments: { sg_id: string; subnet_id: string }[];
}

// Comments go into iptables-restore input, one rule per line: a line break would start a new command there
// (security review 2026-12-12, M1). Control characters, quotes and backslashes are dropped.
// iptables takes at most 255 bytes and refuses an empty comment, which would stop the whole ruleset from applying: cut by
// bytes (a Devanagari letter is 3), and fall back to a word.
const q = (s: string) => {
  const chars = [...s.replace(/["\\\x00-\x1f\x7f]/g, '').trim()];
  while (Buffer.byteLength(chars.join('')) > 250) chars.pop();
  return `"${chars.join('') || 'rule'}"`;
};

export function renderRuleset(input: RuleInput): NetdRuleset {
  const live = input.subnets.filter((s) => s.state === 'available' || s.state === 'drifted');
  const vpcCidr = new Map(input.vpcs.map((v) => [v.id, v.cidr]));
  const filter: string[] = ['*filter', ':HC-VPC - [0:0]'];
  const chains = ['HC-VPC'];
  const body: string[] = [];

  body.push(`-A HC-VPC -m conntrack --ctstate RELATED,ESTABLISHED -m comment --comment ${q('replies of allowed connections')} -j ACCEPT`);

  // 2. isolated subnets
  for (const s of live.filter((x) => x.type === 'data')) {
    const vc = vpcCidr.get(s.vpc_id);
    if (!vc) continue;
    body.push(`-A HC-VPC -i ${bridgeOf(s.id)} ! -d ${vc} -m comment --comment ${q(`data subnet ${s.name}: nothing leaves the VPC`)} -j DROP`);
  }

  // 3. security groups (inbound, per subnet)
  const sgCidrs = (sgId: string): string[] =>
    input.attachments.filter((a) => a.sg_id === sgId).map((a) => live.find((s) => s.id === a.subnet_id)?.cidr).filter((c): c is string => !!c);
  const sgChains: string[] = [];
  for (const s of live) {
    const sgIds = input.attachments.filter((a) => a.subnet_id === s.id).map((a) => a.sg_id);
    if (sgIds.length === 0) continue;
    const chain = `HC-SG-${s.id.split('-')[1]}`;
    filter.push(`:${chain} - [0:0]`);
    chains.push(chain);
    body.push(`-A HC-VPC -o ${bridgeOf(s.id)} ! -i ${bridgeOf(s.id)} -m conntrack --ctstate NEW -m comment --comment ${q(`subnet ${s.name}: check security groups`)} -j ${chain}`);
    for (const r of input.rules.filter((x) => sgIds.includes(x.sg_id))) {
      const sources = r.source.startsWith('sg-') ? sgCidrs(r.source) : [r.source];
      for (const src of sources) {
        const proto = r.protocol === 'all' ? '' : ` -p ${r.protocol}`;
        const ports = (r.protocol === 'tcp' || r.protocol === 'udp') && r.port_from !== null
          ? ` --dport ${r.port_from}${r.port_to !== null && r.port_to !== r.port_from ? `:${r.port_to}` : ''}`
          : '';
        const note = r.description || `${r.protocol}${ports ? ' ' + ports.trim().split(' ')[1] : ''} from ${r.source}`;
        sgChains.push(`-A ${chain} -s ${src}${proto}${ports} -m comment --comment ${q(note)} -j ACCEPT`);
      }
    }
    sgChains.push(`-A ${chain} -m comment --comment ${q('security groups: default deny')} -j DROP`);
  }

  // 4. same-VPC routing between subnets
  for (const a of live) {
    for (const b of live) {
      if (a.id === b.id || a.vpc_id !== b.vpc_id) continue;
      body.push(`-A HC-VPC -i ${bridgeOf(a.id)} -o ${bridgeOf(b.id)} -m comment --comment ${q(`${a.name} -> ${b.name} (same VPC)`)} -j ACCEPT`);
    }
  }
  // 5. nothing else may open a connection into a subnet
  for (const s of live) {
    body.push(`-A HC-VPC -o ${bridgeOf(s.id)} ! -i ${bridgeOf(s.id)} -m comment --comment ${q(`subnet ${s.name}: only its own VPC may connect in`)} -j DROP`);
  }
  body.push('-A HC-VPC -j RETURN');

  const filterText = [...filter, ...body, ...sgChains, 'COMMIT', ''].join('\n');
  const natLines = ['*nat', ':HC-NAT - [0:0]'];
  for (const v of input.vpcs) {
    if (!live.some((s) => s.vpc_id === v.id)) continue;
    natLines.push(`-A HC-NAT -s ${v.cidr} -d ${v.cidr} -m comment --comment ${q(`${v.name}: keep real source inside the VPC`)} -j ACCEPT`);
  }
  natLines.push('-A HC-NAT -j RETURN', 'COMMIT', '');
  const natText = natLines.join('\n');
  const hash = createHash('sha256').update(filterText).update(natText).digest('hex').slice(0, 16);
  return { hash, filter: filterText, nat: natText, chains };
}
