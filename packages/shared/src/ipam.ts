// IPAM: IPv4 CIDR maths and the rules HomeCloud uses for VPCs and subnets (Phase 2).
// Shared by hc-api (enforces) and the Console (live validation while typing), so both always agree.
// Background: docs/explainers/HomeCloud-Networking-Basics.pdf, chapters 4 and 5.

export interface Cidr {
  /** Network address as an unsigned 32-bit number. */
  ip: number;
  prefix: number;
  /** Normalised text, e.g. "10.10.1.0/24". */
  text: string;
}

export type ParseResult = { ok: true; cidr: Cidr } | { ok: false; error: string; hint?: string };

export interface NamedCidr { name: string; cidr: string }

// ---------------------------------------------------------------- basics
export function ipToInt(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

export function intToIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

export function mask(prefix: number): number {
  return prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
}

/** Number of addresses in a block: 2^(32 - prefix). */
export function size(prefix: number): number {
  return 2 ** (32 - prefix);
}

/** Parses "a.b.c.d/p". Rejects host bits (10.10.1.5/24) with a hint for the aligned block. */
export function parseCidr(input: string): ParseResult {
  const s = input.trim();
  const m = /^([\d.]+)\/(\d{1,2})$/.exec(s);
  if (!m) return { ok: false, error: 'Not a valid CIDR. Use a.b.c.d/prefix, for example 10.10.0.0/16.' };
  const ip = ipToInt(m[1]!);
  const prefix = Number(m[2]);
  if (ip === null) return { ok: false, error: 'Each of the four numbers must be between 0 and 255.' };
  if (prefix > 32) return { ok: false, error: 'The number after the slash must be between 0 and 32.' };
  const net = (ip & mask(prefix)) >>> 0;
  if (net !== ip) {
    const aligned = `${intToIp(net)}/${prefix}`;
    return { ok: false, error: `${s} doesn't start at the beginning of its block.`, hint: aligned };
  }
  return { ok: true, cidr: { ip, prefix, text: `${intToIp(ip)}/${prefix}` } };
}

/** Parses or throws: for values already validated (e.g. read back from the database). */
export function cidr(input: string): Cidr {
  const r = parseCidr(input);
  if (!r.ok) throw new Error(`invalid CIDR ${input}: ${r.error}`);
  return r.cidr;
}

export function first(c: Cidr): number {
  return c.ip;
}

export function last(c: Cidr): number {
  return (c.ip + size(c.prefix) - 1) >>> 0;
}

export function contains(outer: Cidr, inner: Cidr): boolean {
  return first(inner) >= first(outer) && last(inner) <= last(outer);
}

export function containsIp(c: Cidr, ip: string): boolean {
  const n = ipToInt(ip);
  return n !== null && n >= first(c) && n <= last(c);
}

export function overlaps(a: Cidr, b: Cidr): boolean {
  return first(a) <= last(b) && first(b) <= last(a);
}

/** HomeCloud's gateway is the first usable address (.1 in a /24). Null for /31 and /32. */
export function gateway(c: Cidr): string | null {
  return c.prefix <= 30 ? intToIp(first(c) + 1) : null;
}

/** Addresses left for devices: total minus network, gateway and broadcast (AWS keeps 5; we keep 3). */
export function usable(c: Cidr): number {
  if (c.prefix === 32) return 1;
  if (c.prefix === 31) return 2;
  return size(c.prefix) - 3;
}

export function describe(c: Cidr) {
  return {
    cidr: c.text,
    firstIp: intToIp(first(c)),
    lastIp: intToIp(last(c)),
    size: size(c.prefix),
    usable: usable(c),
    gateway: gateway(c),
  };
}

// ---------------------------------------------------------------- HomeCloud rules
export const PRIVATE_RANGES: NamedCidr[] = [
  { name: 'private 10.0.0.0/8', cidr: '10.0.0.0/8' },
  { name: 'private 172.16.0.0/12', cidr: '172.16.0.0/12' },
  { name: 'private 192.168.0.0/16', cidr: '192.168.0.0/16' },
];

/** Blocks a VPC may never overlap (docs/v2/02-phase-plans.md › Phase 2 › Reserved ranges). */
export function reservedRanges(homeLan: string[] = ['192.168.1.0/24']): NamedCidr[] {
  return [
    { name: 'loopback', cidr: '127.0.0.0/8' },
    { name: 'Docker default', cidr: '172.17.0.0/16' },
    { name: "HomeCloud's Docker pool", cidr: '172.18.0.0/15' },
    { name: 'Tailscale', cidr: '100.64.0.0/10' },
    { name: 'the AWS VPC', cidr: '10.20.0.0/16' },
    ...homeLan.map((c) => ({ name: 'your home Wi-Fi', cidr: c })),
  ];
}

export const VPC_PREFIX = { min: 16, max: 24 } as const;
export const SUBNET_PREFIX = { min: 16, max: 28 } as const;

export interface Check { ok: boolean; cidr: Cidr | null; problems: string[]; hint?: string }

function base(input: string): Check | { cidr: Cidr } {
  const r = parseCidr(input);
  if (!r.ok) return { ok: false, cidr: null, problems: [r.hint ? `${r.error} Did you mean ${r.hint}?` : r.error], hint: r.hint };
  return { cidr: r.cidr };
}

/** Validates a new VPC block against the reserved ranges and the existing VPCs. */
export function checkVpc(input: string, existing: NamedCidr[], reserved: NamedCidr[] = reservedRanges()): Check {
  const b = base(input);
  if (!('cidr' in b) || !b.cidr) return b as Check;
  const c = b.cidr;
  const problems: string[] = [];
  if (c.prefix < VPC_PREFIX.min || c.prefix > VPC_PREFIX.max) {
    problems.push(`A VPC must be between /${VPC_PREFIX.min} (65,536 addresses) and /${VPC_PREFIX.max} (256).`);
  }
  if (!PRIVATE_RANGES.some((r) => contains(cidr(r.cidr), c))) {
    problems.push('A VPC must use private addresses: inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16.');
  }
  for (const r of [...reserved, ...existing]) {
    if (overlaps(cidr(r.cidr), c)) problems.push(`Overlaps ${r.name} (${r.cidr}).`);
  }
  return { ok: problems.length === 0, cidr: c, problems };
}

/** Validates a new subnet block: inside its VPC, right size, no overlap with sibling subnets. */
export function checkSubnet(input: string, vpc: NamedCidr, siblings: NamedCidr[]): Check {
  const b = base(input);
  if (!('cidr' in b) || !b.cidr) return b as Check;
  const c = b.cidr;
  const v = cidr(vpc.cidr);
  const problems: string[] = [];
  if (c.prefix < SUBNET_PREFIX.min || c.prefix > SUBNET_PREFIX.max) {
    problems.push(`A subnet must be between /${SUBNET_PREFIX.min} and /${SUBNET_PREFIX.max} (16 addresses).`);
  }
  if (!contains(v, c)) problems.push(`Must be inside ${vpc.name} (${vpc.cidr}).`);
  for (const s of siblings) {
    if (overlaps(cidr(s.cidr), c)) problems.push(`Overlaps subnet ${s.name} (${s.cidr}).`);
  }
  return { ok: problems.length === 0, cidr: c, problems };
}

/** First block of the given size inside the VPC that no sibling uses, or null when the VPC is full. */
export function nextFreeSubnet(vpc: string, siblings: string[], prefix = 24): string | null {
  const v = cidr(vpc);
  if (prefix < v.prefix || prefix > 32) return null;
  const step = size(prefix);
  const taken = siblings.map(cidr);
  for (let ip = first(v); ip <= last(v); ip += step) {
    const candidate: Cidr = { ip: ip >>> 0, prefix, text: `${intToIp(ip >>> 0)}/${prefix}` };
    if (!taken.some((t) => overlaps(t, candidate))) return candidate.text;
  }
  return null;
}
