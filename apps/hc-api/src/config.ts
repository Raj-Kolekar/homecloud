import { fileURLToPath } from 'node:url';

// All runtime settings come from environment variables (stacks/console.yml + secrets/hc.env).
export interface Config {
  port: number;
  host: string;
  dataDir: string;
  agentToken: string;
  dockerUrl: string;
  consoleHealthUrl: string | null;
  sessionIdleMin: number;
  cookieSecure: boolean;
  defaultWorkloadRamGiB: number;
  /** Extra blocks VPCs may not overlap, e.g. the home Wi-Fi (Phase 2). */
  reservedCidrs: string[];
  /** Phase 3 load balancer: shared config folder, Traefik's internal API, and its container name (null = no LB). */
  lbDir: string | null;
  lbApiUrl: string | null;
  lbContainer: string | null;
  /** Phase 4 storage (Garage). Null admin URL = no buckets on this host. */
  garage: { adminUrl: string; s3Url: string; adminToken: string; keyId: string; secret: string } | null;
  s3PublicEndpoint: string;
  /** Phase 5 monitoring endpoints (null = not on this host). */
  vmUrl: string | null;
  vlUrl: string | null;
  ntfyUrl: string | null;
  /** Phase 6 app services (null = not on this host). */
  kmsUrl: string | null;
  sqsUrl: string | null;
  /** Shared secret hc-lb adds to VPC-endpoint requests (/vpce/*), so only hc-lb can claim "this came from VPC x". */
  vpceToken: string | null;
  /** Phase 7 (ADR-0006): the owner's personal account. Without an expected account id, the key is never used. */
  /** Phase 8.2: hc-updater (self-update), null = not on this host. */
  updater: { url: string; token: string } | null;
  aws: { enabled: boolean; region: string; accountId: string | null; templateDir: string; stopAt: string; timeZone: string };
  /** Phase 9 (ADR-0010): the Assistant's model server (hc-ai / Ollama), its models, and the docs it knows. */
  ai?: { url: string; chatModel: string; embedModel: string; knowledgeDir: string; /** Off-topic cut-off (0..1); calibrate with `cli.ts assistant-eval`. */ gate?: number } | null;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const agentToken = env.HC_AGENT_TOKEN ?? '';
  if (agentToken.length < 32) throw new Error('HC_AGENT_TOKEN must be set (32+ chars); see scripts/phase1-secrets.sh');
  return {
    port: Number(env.PORT ?? 3001),
    host: env.HOST ?? '0.0.0.0',
    dataDir: env.DATA_DIR ?? './data',
    agentToken,
    dockerUrl: (env.DOCKER_URL ?? 'http://hc-docker-proxy:2375').replace(/\/$/, ''),
    consoleHealthUrl: env.CONSOLE_HEALTH_URL ?? null,
    sessionIdleMin: Number(env.SESSION_IDLE_MIN ?? 30),
    cookieSecure: (env.COOKIE_SECURE ?? 'true') !== 'false',
    defaultWorkloadRamGiB: Number(env.WORKLOAD_RAM_GIB ?? 2.5),
    reservedCidrs: (env.HC_RESERVED_CIDRS ?? '192.168.1.0/24').split(',').map((s) => s.trim()).filter(Boolean),
    lbDir: env.LB_DIR || null,
    lbApiUrl: (env.LB_API_URL || '').replace(/\/$/, '') || null,
    lbContainer: env.LB_CONTAINER || null,
    garage: env.GARAGE_ADMIN_URL && env.GARAGE_ADMIN_TOKEN && env.HC_S3_KEY_ID && env.HC_S3_SECRET
      ? { adminUrl: env.GARAGE_ADMIN_URL, s3Url: env.GARAGE_S3_URL ?? 'http://hc-garage:3900', adminToken: env.GARAGE_ADMIN_TOKEN, keyId: env.HC_S3_KEY_ID, secret: env.HC_S3_SECRET }
      : null,
    s3PublicEndpoint: env.S3_PUBLIC_ENDPOINT ?? 'http://127.0.0.1:3900',
    vmUrl: env.VM_URL || null,
    vlUrl: env.VL_URL || null,
    ntfyUrl: env.NTFY_URL || null,
    kmsUrl: env.KMS_URL || null,
    sqsUrl: env.SQS_URL || null,
    vpceToken: env.HC_VPCE_TOKEN && env.HC_VPCE_TOKEN.length >= 32 ? env.HC_VPCE_TOKEN : null,
    updater: env.UPDATER_URL && (env.HC_UPDATER_TOKEN ?? '').length >= 32 ? { url: env.UPDATER_URL.replace(/\/$/, ''), token: env.HC_UPDATER_TOKEN! } : null,
    ai: env.AI_URL ? {
      url: env.AI_URL.replace(/\/$/, ''),
      chatModel: env.AI_CHAT_MODEL || 'qwen2.5:3b',
      embedModel: env.AI_EMBED_MODEL || 'nomic-embed-text',
      // In the image: /app/knowledge (Dockerfile). Locally: the repo root, which has the same layout.
      knowledgeDir: env.KNOWLEDGE_DIR || fileURLToPath(new URL('../../../', import.meta.url)),
      gate: env.AI_GATE ? Number(env.AI_GATE) : undefined,
    } : null,
    aws: {
      enabled: !!(env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY),
      region: env.AWS_REGION || 'ap-south-1',
      accountId: /^\d{12}$/.test(env.HC_AWS_ACCOUNT_ID ?? '') ? env.HC_AWS_ACCOUNT_ID! : null,
      // repo/aws/cfn from source; /app/aws/cfn in the image (same relative path)
      templateDir: env.AWS_TEMPLATE_DIR || fileURLToPath(new URL('../../../aws/cfn', import.meta.url)),
      stopAt: /^\d{2}:\d{2}$/.test(env.HC_AWS_STOP_AT ?? '') ? env.HC_AWS_STOP_AT! : '23:00',
      timeZone: env.HC_TZ || 'Asia/Kolkata',
    },
  };
}
