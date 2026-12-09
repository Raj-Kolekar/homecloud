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
  };
}
