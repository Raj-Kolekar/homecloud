// Can hc-api look up internet names? Without it email, AWS, backups and updates fail while every container still looks
// healthy: for three days in December 2026 the sweep said "all OK" and no report could be mailed.
import { lookup } from 'node:dns/promises';
import type { PlatformHealthItem } from '@homecloud/shared';

const TIMEOUT_MS = 3000;

export async function dnsCheck(host: string, resolve: (h: string) => Promise<unknown> = lookup, timeoutMs = TIMEOUT_MS): Promise<PlatformHealthItem> {
  const t = performance.now();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      resolve(host),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'timeout' })), timeoutMs); }),
    ]);
    return { name: 'internet names', state: 'ok', latencyMs: Math.round(performance.now() - t) };
  } catch (e) {
    const code = (e as { code?: string }).code ?? (e as Error).message;
    return {
      name: 'internet names', state: 'degraded', latencyMs: null,
      detail: `can't look up ${host} (${code}), so email, AWS and backups don't work. If the laptop is online, restart hc-api on the Hardware page.`,
    };
  } finally { clearTimeout(timer); }
}
