import { useLive } from '../data.tsx';
import { Learn, Skeleton } from '../components/ui.tsx';

const TONE = { ok: 'var(--green)', degraded: 'var(--amber)', down: 'var(--red)' } as const;
const WORD = { ok: 'OK', degraded: 'Slow', down: 'Down' } as const;

export function HealthStrip() {
  const { health, apiDown } = useLive();
  if (!health && !apiDown) return <Skeleton className="h-[46px]" />;
  const items = apiDown ? [{ name: 'hc-api', state: 'down' as const, latencyMs: null, detail: 'unreachable' }] : health ?? [];
  return (
    <div className="bg-surface border border-line rounded-xl shadow-card px-4 py-3 flex flex-wrap items-center gap-x-[22px] gap-y-1.5">
      <span className="label flex items-center gap-1.5">Platform <Learn tip="platform" /></span>
      {items.map((h) => (
        <span key={h.name} className="inline-flex items-center gap-2" title={h.detail}>
          <span className="size-2 rounded-full" style={{ background: TONE[h.state], boxShadow: `0 0 0 3px color-mix(in srgb, ${TONE[h.state]} 18%, transparent)` }} />
          <span className="font-mono text-[12px]">{h.name}</span>
          <span className="font-medium text-[12px]" style={{ color: TONE[h.state] }}>{h.name === 'hc-api' && apiDown ? 'Unreachable' : WORD[h.state]}</span>
          {h.latencyMs !== null && <span className="text-faint text-[11.5px]">{h.latencyMs} ms</span>}
        </span>
      ))}
    </div>
  );
}
