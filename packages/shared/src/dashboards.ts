// Custom dashboards (AWS: CloudWatch dashboards). A dashboard is a name and a list of metric widgets (a MetricsQL query
// shown as a line chart). Stored in hc-api's settings table, so no database migration is needed.
import { z } from 'zod';

export const WIDGET_UNITS = ['percent', 'ratio', 'bytes', 'bps', 'cpu', 'count'] as const;
export type WidgetUnit = (typeof WIDGET_UNITS)[number];
export const WIDGET_UNIT_LABEL: Record<WidgetUnit, string> = {
  percent: 'Percent (0–100)', ratio: 'Ratio (0–1, shown as %)', bytes: 'Bytes', bps: 'Bytes per second', cpu: 'CPU cores', count: 'Plain number',
};

export const MAX_DASHBOARDS = 50;
export const MAX_WIDGETS = 24;

export const DashboardWidget = z.object({
  id: z.string().regex(/^w[0-9a-z]{4,16}$/),
  title: z.string().trim().min(1).max(60),
  query: z.string().trim().min(1).max(500),
  unit: z.enum(WIDGET_UNITS),
  threshold: z.number().finite().nullable(),
});
export type DashboardWidget = z.infer<typeof DashboardWidget>;

export const DashboardInput = z.object({
  name: z.string().max(80),
  widgets: z.array(DashboardWidget).max(MAX_WIDGETS).default([]),
});
export type DashboardInput = z.infer<typeof DashboardInput>;

export interface DashboardView {
  id: string; name: string; widgets: DashboardWidget[];
  createdAt: number; updatedAt: number; createdBy: string;
}

/** 1–60 characters: letters, digits, spaces, - _ . ( ); unique (case-insensitive). */
export function checkDashboardName(name: string, taken: string[]): { error: string | null; fix: string | null } {
  const n = name.trim();
  if (!n) return { error: 'Give it a name, e.g. "Web shop".', fix: null };
  if (n.length > 60) return { error: 'Keep it to 60 characters.', fix: n.slice(0, 60).trim() };
  if (!/^[\p{L}\p{N} _\-.()]+$/u.test(n)) {
    const fix = n.replace(/[^\p{L}\p{N} _\-.()]+/gu, ' ').replace(/\s+/g, ' ').trim();
    return { error: 'Letters, digits, spaces and - _ . ( ) only.', fix: fix || null };
  }
  if (taken.some((t) => t.toLowerCase() === n.toLowerCase())) {
    for (let i = 2; ; i++) { const f = `${n} ${i}`; if (!taken.some((t) => t.toLowerCase() === f.toLowerCase())) return { error: 'You already have a dashboard with this name.', fix: f }; }
  }
  return { error: null, fix: null };
}
