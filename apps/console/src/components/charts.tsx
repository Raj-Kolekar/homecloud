// AreaChart + Sparkline (design: 14 % area fill, 1.5 px non-scaling line, shared crosshair + tooltip).
import { useId, useRef } from 'react';

export function AreaChart({ data, max, color, height = 96, hover, onHover, label }: {
  data: number[]; max: number; color: string; height?: number; hover: number | null; onHover: (f: number | null) => void; label: (i: number) => string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const gid = useId().replace(/:/g, '');
  const W = 300;
  const H = 80;
  const n = data.length;
  const pts = data.map((v, i) => [n > 1 ? (i / (n - 1)) * W : 0, H - Math.min(1, v / (max || 1)) * (H - 2) - 1] as const);
  const line = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = n ? `${line} L${W},${H} L0,${H} Z` : '';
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
          <div className="absolute top-0 bottom-0 w-px bg-line2 pointer-events-none" style={{ left: `${hover * 100}%` }} />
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

export function Sparkline({ data, color, height = 40 }: { data: number[]; color: string; height?: number }) {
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
