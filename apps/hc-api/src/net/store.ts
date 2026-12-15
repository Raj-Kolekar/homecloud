// Network resources in SQLite, with the IPAM rules applied on every write.
// Errors are thrown as HttpError with a message written for a person, not a machine.
import { randomBytes } from 'node:crypto';
import {
  checkName as sharedCheckName, checkSubnet, checkVpc, cidr as parse, describe, parseCidr, reservedRanges,
  type SecurityGroupView, type SgProtocol, type SgRuleView, type SubnetState, type SubnetType, type SubnetView, type VpcView,
} from '@homecloud/shared';
import type { Db } from '../db.ts';

export class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export interface VpcRow { id: string; name: string; cidr: string; tags: string; created_at: number; endpoints: number }
export interface SubnetRow {
  id: string; vpc_id: string; name: string; cidr: string; type: SubnetType; state: SubnetState; state_detail: string | null;
  docker_network_id: string | null; tags: string; created_at: number;
}
interface SgRow { id: string; vpc_id: string; name: string; description: string; created_at: number }
interface RuleRow { id: string; sg_id: string; protocol: SgProtocol; port_from: number | null; port_to: number | null; source: string; description: string }

const newId = (prefix: string) => `${prefix}-${randomBytes(4).toString('hex')}`;

/** Linux bridge name for a subnet (max 15 chars): hc-<8 hex>. */
export const bridgeOf = (subnetId: string) => `hc-${subnetId.split('-')[1]}`;
/** Docker network name for a subnet. */
export const networkOf = (subnetId: string) => `hc-${subnetId}`;

function checkName(name: string, what: string): void {
  const c = sharedCheckName(name);
  if (!c.ok) throw new HttpError(400, `${what} name: ${c.error}${c.fix ? ` Try "${c.fix}".` : ''}`);
}

export class NetStore {
  private db: Db;
  private reserved: string[];

  private listeners = new Set<() => void>();

  constructor(db: Db, homeLan: string[] = ['192.168.1.0/24']) {
    this.db = db;
    this.reserved = homeLan;
  }

  /** Calls `fn` after any write that can change the firewall rules. Returns the function that stops it. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }
  /** Every method below that writes ends with this: hc-netd is waiting for it (net/routes.ts). */
  private changed(): void { for (const fn of [...this.listeners]) fn(); }

  // ------------------------------------------------------------ VPCs
  vpcRows(): VpcRow[] {
    return this.db.prepare('SELECT * FROM vpcs ORDER BY created_at').all() as unknown as VpcRow[];
  }

  vpcRow(id: string): VpcRow {
    const row = this.db.prepare('SELECT * FROM vpcs WHERE id = ?').get(id) as VpcRow | undefined;
    if (!row) throw new HttpError(404, `No VPC ${id}.`);
    return row;
  }

  vpcView(row: VpcRow): VpcView {
    const count = (table: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE vpc_id = ?`).get(row.id) as { n: number }).n;
    return { id: row.id, name: row.name, cidr: row.cidr, tags: JSON.parse(row.tags), createdAt: row.created_at, subnets: count('subnets'), securityGroups: count('security_groups'), endpoints: !!row.endpoints };
  }

  createVpc(name: string, cidrText: string, tags: Record<string, string> = {}): VpcRow {
    checkName(name, 'VPC');
    if (this.db.prepare('SELECT 1 FROM vpcs WHERE name = ?').get(name)) throw new HttpError(409, `A VPC called ${name} already exists.`);
    const existing = this.vpcRows().map((v) => ({ name: v.name, cidr: v.cidr }));
    const check = checkVpc(cidrText, existing, reservedRanges(this.reserved));
    if (!check.ok || !check.cidr) throw new HttpError(400, check.problems.join(' '));
    const row: VpcRow = { id: newId('vpc'), name, cidr: check.cidr.text, tags: JSON.stringify(tags), created_at: Date.now(), endpoints: 0 };
    this.db.prepare('INSERT INTO vpcs (id, name, cidr, tags, created_at) VALUES (?, ?, ?, ?, ?)').run(row.id, row.name, row.cidr, row.tags, row.created_at);
    this.changed();
    return row;
  }

  deleteVpc(id: string): VpcRow {
    const row = this.vpcRow(id);
    const v = this.vpcView(row);
    if (v.subnets > 0 || v.securityGroups > 0) {
      throw new HttpError(409, `Delete its ${v.subnets} subnet(s) and ${v.securityGroups} security group(s) first.`);
    }
    this.db.prepare('DELETE FROM vpcs WHERE id = ?').run(id);
    this.changed();
    return row;
  }

  // ------------------------------------------------------------ subnets
  subnetRows(vpcId?: string): SubnetRow[] {
    return (vpcId
      ? this.db.prepare('SELECT * FROM subnets WHERE vpc_id = ? ORDER BY cidr').all(vpcId)
      : this.db.prepare('SELECT * FROM subnets ORDER BY vpc_id, cidr').all()) as unknown as SubnetRow[];
  }

  subnetOrNull(id: string): SubnetRow | null {
    return (this.db.prepare('SELECT * FROM subnets WHERE id = ?').get(id) as SubnetRow | undefined) ?? null;
  }

  subnetRow(id: string): SubnetRow {
    const row = this.db.prepare('SELECT * FROM subnets WHERE id = ?').get(id) as SubnetRow | undefined;
    if (!row) throw new HttpError(404, `No subnet ${id}.`);
    return row;
  }

  subnetView(row: SubnetRow): SubnetView {
    const d = describe(parse(row.cidr));
    const sgs = (this.db.prepare('SELECT sg_id FROM sg_attachments WHERE subnet_id = ?').all(row.id) as { sg_id: string }[]).map((r) => r.sg_id);
    return {
      id: row.id, vpcId: row.vpc_id, name: row.name, cidr: row.cidr, type: row.type, state: row.state, stateDetail: row.state_detail,
      gateway: d.gateway, usable: d.usable, bridge: bridgeOf(row.id), dockerNetwork: networkOf(row.id), securityGroupIds: sgs, createdAt: row.created_at,
    };
  }

  createSubnet(vpcId: string, name: string, cidrText: string, type: SubnetType): SubnetRow {
    const vpc = this.vpcRow(vpcId);
    checkName(name, 'Subnet');
    if (this.db.prepare('SELECT 1 FROM subnets WHERE vpc_id = ? AND name = ?').get(vpcId, name)) {
      throw new HttpError(409, `${vpc.name} already has a subnet called ${name}.`);
    }
    const siblings = this.subnetRows(vpcId).map((s) => ({ name: s.name, cidr: s.cidr }));
    const check = checkSubnet(cidrText, { name: vpc.name, cidr: vpc.cidr }, siblings);
    if (!check.ok || !check.cidr) throw new HttpError(400, check.problems.join(' '));
    if (check.cidr.prefix > 28) throw new HttpError(400, 'Subnets must be /28 or bigger.');
    const row: SubnetRow = {
      id: newId('subnet'), vpc_id: vpcId, name, cidr: check.cidr.text, type, state: 'pending', state_detail: null,
      docker_network_id: null, tags: '{}', created_at: Date.now(),
    };
    this.db.prepare('INSERT INTO subnets (id, vpc_id, name, cidr, type, state, tags, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.vpc_id, row.name, row.cidr, row.type, row.state, row.tags, row.created_at);
    this.changed();
    return row;
  }

  setSubnetState(id: string, state: SubnetState, detail: string | null = null, networkId?: string | null): void {
    if (networkId !== undefined) {
      this.db.prepare('UPDATE subnets SET state = ?, state_detail = ?, docker_network_id = ? WHERE id = ?').run(state, detail, networkId, id);
    } else {
      this.db.prepare('UPDATE subnets SET state = ?, state_detail = ? WHERE id = ?').run(state, detail, id);
    }
    this.changed();
  }

  removeSubnetRow(id: string): void {
    // Terminated instances are only kept as history (1 h); they must not pin a subnet that is being deleted.
    this.db.prepare("DELETE FROM instances WHERE subnet_id = ? AND desired = 'terminated'").run(id);
    this.db.prepare('DELETE FROM subnets WHERE id = ?').run(id);
    this.changed();
  }

  // ------------------------------------------------------------ security groups
  sgRows(vpcId?: string): SgRow[] {
    return (vpcId
      ? this.db.prepare('SELECT * FROM security_groups WHERE vpc_id = ? ORDER BY name').all(vpcId)
      : this.db.prepare('SELECT * FROM security_groups ORDER BY vpc_id, name').all()) as unknown as SgRow[];
  }

  sgRow(id: string): SgRow {
    const row = this.db.prepare('SELECT * FROM security_groups WHERE id = ?').get(id) as SgRow | undefined;
    if (!row) throw new HttpError(404, `No security group ${id}.`);
    return row;
  }

  sgView(row: SgRow): SecurityGroupView {
    const rules = (this.db.prepare('SELECT * FROM sg_rules WHERE sg_id = ? ORDER BY rowid').all(row.id) as unknown as RuleRow[]).map(
      (r): SgRuleView => ({ id: r.id, protocol: r.protocol, portFrom: r.port_from, portTo: r.port_to, source: r.source, description: r.description }),
    );
    const subnetIds = (this.db.prepare('SELECT subnet_id FROM sg_attachments WHERE sg_id = ?').all(row.id) as { subnet_id: string }[]).map((r) => r.subnet_id);
    return { id: row.id, vpcId: row.vpc_id, name: row.name, description: row.description, rules, subnetIds, createdAt: row.created_at };
  }

  createSg(vpcId: string, name: string, description: string): SgRow {
    this.vpcRow(vpcId);
    checkName(name, 'Security group');
    if (this.db.prepare('SELECT 1 FROM security_groups WHERE vpc_id = ? AND name = ?').get(vpcId, name)) {
      throw new HttpError(409, `That VPC already has a security group called ${name}.`);
    }
    const row: SgRow = { id: newId('sg'), vpc_id: vpcId, name, description: description.slice(0, 200), created_at: Date.now() };
    this.db.prepare('INSERT INTO security_groups (id, vpc_id, name, description, created_at) VALUES (?, ?, ?, ?, ?)').run(row.id, row.vpc_id, row.name, row.description, row.created_at);
    this.changed();
    return row;
  }

  deleteSg(id: string): SgRow {
    const row = this.sgRow(id);
    const usedAsSource = this.db.prepare('SELECT 1 FROM sg_rules WHERE source = ? AND sg_id != ?').get(id, id);
    if (usedAsSource) throw new HttpError(409, 'Another security group uses this one as a source. Remove that rule first.');
    this.db.prepare('DELETE FROM security_groups WHERE id = ?').run(id);
    this.changed();
    return row;
  }

  addRule(sgId: string, rule: { protocol: SgProtocol; portFrom?: number | null; portTo?: number | null; source: string; description?: string }): RuleRow {
    const sg = this.sgRow(sgId);
    const vpc = this.vpcRow(sg.vpc_id);
    let portFrom: number | null = null;
    let portTo: number | null = null;
    if (rule.protocol === 'tcp' || rule.protocol === 'udp') {
      portFrom = rule.portFrom ?? null;
      portTo = rule.portTo ?? portFrom;
      if (portFrom === null || portTo === null || portFrom < 1 || portTo > 65535 || portFrom > portTo) {
        throw new HttpError(400, 'Ports must be between 1 and 65535, and "from" can\'t be bigger than "to".');
      }
    }
    let source = rule.source.trim();
    if (source.startsWith('sg-')) {
      const other = this.sgRow(source);
      if (other.vpc_id !== sg.vpc_id) throw new HttpError(400, 'A source security group must be in the same VPC.');
    } else {
      if (source === 'vpc') source = vpc.cidr;
      if (/^\d+\.\d+\.\d+\.\d+$/.test(source)) source = `${source}/32`;
      const c = parseCidr(source);
      if (!c.ok) throw new HttpError(400, c.hint ? `${c.error} Did you mean ${c.hint}?` : c.error);
      source = c.cidr.text;
    }
    const row: RuleRow = { id: newId('sgr'), sg_id: sgId, protocol: rule.protocol, port_from: portFrom, port_to: portTo, source, description: (rule.description ?? '').slice(0, 200) };
    this.db.prepare('INSERT INTO sg_rules (id, sg_id, protocol, port_from, port_to, source, description) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(row.id, row.sg_id, row.protocol, row.port_from, row.port_to, row.source, row.description);
    this.changed();
    return row;
  }

  removeRule(sgId: string, ruleId: string): void {
    const r = this.db.prepare('DELETE FROM sg_rules WHERE id = ? AND sg_id = ?').run(ruleId, sgId);
    if (!r.changes) throw new HttpError(404, `No rule ${ruleId} in ${sgId}.`);
    this.changed();
  }

  attach(sgId: string, subnetId: string): void {
    const sg = this.sgRow(sgId);
    const subnet = this.subnetRow(subnetId);
    if (sg.vpc_id !== subnet.vpc_id) throw new HttpError(400, 'The security group and the subnet must be in the same VPC.');
    this.db.prepare('INSERT OR IGNORE INTO sg_attachments (sg_id, subnet_id) VALUES (?, ?)').run(sgId, subnetId);
    this.changed();
  }

  detach(sgId: string, subnetId: string): void {
    this.db.prepare('DELETE FROM sg_attachments WHERE sg_id = ? AND subnet_id = ?').run(sgId, subnetId);
    this.changed();
  }

  ruleRows(): RuleRow[] {
    return this.db.prepare('SELECT * FROM sg_rules ORDER BY rowid').all() as unknown as RuleRow[];
  }

  attachments(): { sg_id: string; subnet_id: string }[] {
    return this.db.prepare('SELECT sg_id, subnet_id FROM sg_attachments').all() as { sg_id: string; subnet_id: string }[];
  }
}
