// AreaChart + Sparkline (design: 14 % area fill, 1.5 px non-scaling line, shared crosshair + tooltip).
import { useEffect, useId, useMemo, useRef, useState } from 'react';

export function AreaChart({ data, max, color, height = 96, hover, onHover, label }: {
  data: number[]; max: number; color: string; height?: number; hover: number | null; onHover: (f: number | null) => void; label: (i: number) => string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const gid = useId().replace(/:/g, '');
  const W = 300;
  const H = 80;
  const n = data.length;
  // Built once per data change, not on every hover move or live-stream render.
  const { pts, line, area } = useMemo(() => {
    const pts = data.map((v, i) => [n > 1 ? (i / (n - 1)) * W : 0, H - Math.min(1, v / (max || 1)) * (H - 2) - 1] as const);
    const l = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
    return { pts, line: l, area: n ? `${l} L${W},${H} L0,${H} Z` : '' };
  }, [data, max, n]);
  const idx = hover !== null && n ? Math.round(hover * (n - 1)) : null;

  return (
    <div
      ref={ref}
      className="relative select-none"
      style={{ height }}
      onMouseMove={(e) => {
        const r = ref.current!.getBoundingClientRect();
        onHover(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)));
      }}
      onMouseLeave={() => onHover(null)}
    >
      {n === 0 ? (
        <div className="h-full grid place-items-center text-faint text-[12px]">Collecting data…</div>
      ) : (
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-full block">
          <defs>
            <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor={color} stopOpacity={0.32} />
              <stop offset="1" stopColor={color} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={0} x2={W} y1={H * f} y2={H * f} stroke="var(--border)" strokeWidth={1} vectorEffect="non-scaling-stroke" strokeDasharray="3 4" />)}
          <path d={area} fill={`url(#${gid})`} />
          <path d={line} fill="none" stroke={color} strokeWidth={1.75} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
        </svg>
      )}
      {idx !== null && hover !== null && (
        <>
          <div className="absolute top-0 bottom-0 pointer-events-none border-l border-dashed" style={{ left: `${(idx / Math.max(1, n - 1)) * 100}%`, borderColor: 'var(--muted)' }} />
          <span className="absolute size-2 -ml-1 -mt-1 rounded-full pointer-events-none ring-2 ring-[var(--surface)]"
            style={{ left: `${(idx / Math.max(1, n - 1)) * 100}%`, top: `${(pts[idx]![1] / H) * 100}%`, background: color }} />
          <div
            className="absolute top-1 pointer-events-none bg-surface border border-line2 rounded-md shadow-[var(--shadow)] px-2 py-1 text-[11.5px] font-mono whitespace-nowrap"
            style={hover > 0.6 ? { right: `${(1 - hover) * 100 + 1}%` } : { left: `${hover * 100 + 1}%` }}
          >
            {label(idx)}
          </div>
        </>
      )}
    </div>
  );
}

export function Sparkline({ data, color, height = 40 }: { data: number[]; color: string; /** px, or '100%' to fill a sized parent */ height?: number | string }) {
  const W = 120;
  const H = 40;
  const max = Math.max(1, ...data);
  const n = data.length;
  const line = data.map((v, i) => `${i ? 'L' : 'M'}${n > 1 ? ((i / (n - 1)) * W).toFixed(1) : 0},${(H - (v / max) * (H - 2) - 1).toFixed(1)}`).join(' ');
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full block" style={{ height }}>
      {n > 1 && <path d={`${line} L${W},${H} L0,${H} Z`} fill={color} opacity={0.14} />}
      {n > 1 && <path d={line} fill="none" stroke={color} strokeWidth={1.5} vectorEffect="non-scaling-stroke" />}
    </svg>
  );
}

/** Several lines over time, with an optional dashed threshold (alarm preview).
 *  Hover: a standard vertical crosshair, a dot on every line, and a floating tooltip with every series (two columns when
 *  there are many). Click pins the tooltip so it can be scrolled and read; click again or Esc releases it. The legend
 *  below never changes on hover, so the box never grows or jumps. */
export function LineChart({ series, height = 180, format, threshold, empty = 'No data in this time range.' }: {
  series: { label: string; points: [number, number][] }[]; height?: number; format: (v: number) => string; threshold?: number | null; empty?: string;
}) {
  const [hoverRaw, setHover] = useState<number | null>(null);
  const [pinned, setPinned] = useState<number | null>(null);
  useEffect(() => {
    if (pinned === null) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setPinned(null); };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [pinned]);
  const hover = pinned ?? hoverRaw;
  const all = series.flatMap((s) => s.points);
  if (all.length === 0) return <div className="grid place-items-center text-[12.5px] text-faint border border-dashed border-line rounded-lg" style={{ height }}>{empty}</div>;
  const t0 = Math.min(...all.map((p) => p[0]));
  const t1 = Math.max(...all.map((p) => p[0]));
  const vals = all.map((p) => p[1]).concat(threshold ?? []);
  const lo = Math.min(0, ...vals);
  const hi = Math.max(...vals) * 1.1 || 1;
  const W = 600;
  const H = height;
  const x = (t: number) => (t1 === t0 ? W / 2 : ((t - t0) / (t1 - t0)) * W);
  const yy = (v: number) => H - 18 - ((v - lo) / (hi - lo || 1)) * (H - 30);
  const colors = ['var(--accent)', 'var(--green)', 'var(--amber)', 'var(--purple)', 'var(--blue)', 'var(--red)', 'var(--orange)'];
  const at = hover === null ? null : t0 + hover * (t1 - t0);
  const nearest = (pts: [number, number][]) => (at === null || pts.length === 0 ? null : pts.reduce((b, p) => (Math.abs(p[0] - at) < Math.abs(b[0] - at) ? p : b)));
  const hits = at === null ? [] : series.map((s, i) => ({ s, i, p: nearest(s.points) })).filter((h): h is { s: typeof series[number]; i: number; p: [number, number] } => !!h.p)
    .sort((a, b) => b.p[1] - a.p[1]);
  const snapT = hits[0]?.p[0] ?? at;
  const left = snapT === null ? 0 : (x(snapT) / W) * 100;
  return (
    <div>
      <div className={`relative select-none ${pinned === null ? 'cursor-crosshair' : 'cursor-pointer'}`} style={{ height }} onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); setHover(Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))); }}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest('[data-chart-tip]')) return; // scrolling/reading the pinned tooltip
          setPinned((p) => (p !== null ? null : hoverRaw));
        }}>
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-full block">
          {[0.25, 0.5, 0.75].map((f) => <line key={f} x1={0} x2={W} y1={yy(lo + (hi - lo) * f)} y2={yy(lo + (hi - lo) * f)} stroke="var(--line)" strokeWidth={1} vectorEffect="non-scaling-stroke" />)}
          {threshold !== undefined && threshold !== null && (
            <line x1={0} x2={W} y1={yy(threshold)} y2={yy(threshold)} stroke="var(--red)" strokeDasharray="6 4" strokeWidth={1.5} vectorEffect="non-scaling-stroke" />
          )}
          {series.map((s, i) => (
            <polyline key={s.label} fill="none" stroke={colors[i % colors.length]} strokeWidth={1.8} vectorEffect="non-scaling-stroke"
              points={s.points.map((p) => `${x(p[0]).toFixed(1)},${yy(p[1]).toFixed(1)}`).join(' ')} />
          ))}
        </svg>
        {snapT !== null && (
          <>
            <div className="absolute top-0 pointer-events-none border-l border-dashed" style={{ left: `${left}%`, bottom: 18, borderColor: 'var(--muted)' }} />
            {hits.map((h) => (
              <span key={h.s.label} className="absolute size-2 -ml-1 -mt-1 rounded-full pointer-events-none ring-2 ring-[var(--surface)]"
                style={{ left: `${(x(h.p[0]) / W) * 100}%`, top: `${(yy(h.p[1]) / H) * 100}%`, background: colors[h.i % colors.length] }} />
            ))}
            <div data-chart-tip className={`absolute top-1 z-10 bg-surface border rounded-md shadow-[var(--shadow)] px-2.5 py-1.5 text-[11.5px] min-w-[140px] overflow-auto ${pinned === null ? 'pointer-events-none border-line2' : 'border-accent'} ${hits.length > 8 ? 'max-w-[min(560px,90%)]' : 'max-w-[300px]'}`}
              style={{ ...(left > 60 ? { right: `${100 - left + 1.5}%` } : { left: `${left + 1.5}%` }), maxHeight: Math.max(80, height - 8) }}>
              <div className="font-mono text-faint mb-1 flex items-center gap-2 whitespace-nowrap">
                {new Date(snapT).toLocaleString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', day: 'numeric', month: 'short' })}
                <span className="ml-auto font-sans">{pinned !== null ? 'pinned · click chart or Esc' : hits.length > 8 ? `${hits.length} series · click to pin` : ''}</span>
              </div>
              <div className={hits.length > 8 ? 'grid grid-cols-2 gap-x-4' : ''}>
                {hits.map((h) => (
                  <div key={h.s.label} className="flex items-center gap-1.5 whitespace-nowrap min-w-0">
                    <span className="size-2 rounded-sm shrink-0" style={{ background: colors[h.i % colors.length] }} />
                    <span className="text-muted truncate" title={h.s.label}>{h.s.label}</span><span className="ml-auto pl-2 font-mono">{format(h.p[1])}</span>
                  </div>
                ))}
              </div>
            </div>
          </>
        )}
        <div className="absolute bottom-0 inset-x-0 flex justify-between text-[11px] text-faint font-mono px-0.5 pointer-events-none">
          <span>{new Date(t0).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          <span>max {format(Math.max(...all.map((p) => p[1])))}{threshold !== undefined && threshold !== null ? ` · threshold ${format(threshold)}` : ''}</span>
          <span>{new Date(t1).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
        </div>
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2 text-[11.5px]">
        {series.map((s, i) => (
          <span key={s.label} className="inline-flex items-center gap-1.5 min-w-0"><span className="size-2 rounded-sm shrink-0" style={{ background: colors[i % colors.length] }} /><span className="text-muted truncate max-w-[180px]">{s.label}</span></span>
        ))}
      </div>
    </div>
  );
}
