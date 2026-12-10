// Phase 7 (ADR-0006): the real AWS side. Views shared by hc-api and the Console.

export const AWS_REGION_DEFAULT = 'ap-south-1';

export type AwsConnState = 'off' | 'ok' | 'wrong-account' | 'error';
export interface AwsStatus {
  state: AwsConnState; message: string; region: string;
  /** The account HomeCloud is allowed to use (HC_AWS_ACCOUNT_ID) and the one the key really belongs to. */
  expectedAccount: string | null; account: string | null; arn: string | null;
}

export interface AwsParamDef { name: string; type: string; default: string | null; allowed: string[] | null; description: string; pattern: string | null }
export type AwsStackKind = 'guardrails' | 'always-on' | 'on-demand' | 'lab';
export interface AwsStackView {
  name: string; title: string; description: string; kind: AwsStackKind; cost: string;
  /** hc-guardrails is deployed by the owner in the AWS console; HomeCloud only reads it. */
  managed: boolean;
  params: AwsParamDef[];
  status: string | null; statusReason: string | null; updatedAt: number | null;
  outputs: Record<string, string>; parameters: Record<string, string>;
  /** Other stacks this one needs (deploy those first). */
  needs: string[];
}
export interface AwsChange { action: string; logicalId: string; type: string; replacement: string | null; details: string[] }
export interface AwsPreview { changeSetId: string; changes: AwsChange[]; noChanges: boolean }
export interface AwsEventView { ts: number; logicalId: string; type: string; status: string; reason: string }

export interface BurstView {
  exists: boolean; instanceId: string | null; state: string | null; type: string | null; market: 'spot' | 'on-demand' | null;
  publicIp: string | null; privateIp: string | null; tailnetName: string | null; launchedAt: number | null;
  /** About what it costs: per hour while running, per month for its disk while stopped. */
  usdPerHour: number | null; diskUsdPerMonth: number; autoStopAt: string;
  tailscaleKeySet: boolean;
}

export interface CostsView {
  /** null until the first read. Cost Explorer is read at most once a day ($0.01 per request). */
  takenAt: number | null; currency: string;
  monthToDate: number | null; forecastMonthEnd: number | null;
  budget: { limit: number; actual: number; forecast: number | null } | null;
  byService: { service: string; amount: number }[];
  daily: { day: string; amount: number }[];
  nextRefreshAllowedAt: number | null;
}

/** On-demand Linux prices in ap-south-1 (USD/hour). Spot is shown as "about 35 % of this". */
export const EC2_PRICES: Record<string, number> = { 't3.micro': 0.0112, 't3.small': 0.0224, 't3.medium': 0.0448, 't3.large': 0.0896 };
export const SPOT_FACTOR = 0.35;
export const PUBLIC_IPV4_USD_PER_HOUR = 0.005;
export const GP3_USD_PER_GB_MONTH = 0.0912;

/** What the burst instance costs per hour while it runs (instance + its public IPv4). */
export function burstUsdPerHour(type: string, market: 'spot' | 'on-demand'): number | null {
  const p = EC2_PRICES[type];
  if (p === undefined) return null;
  return +((market === 'spot' ? p * SPOT_FACTOR : p) + PUBLIC_IPV4_USD_PER_HOUR).toFixed(4);
}

/** "12-digit AWS account id" check shared by the Console and hc-api. */
export const checkAccountId = (s: string) => (/^\d{12}$/.test(s) ? null : 'An AWS account id is 12 digits.');
