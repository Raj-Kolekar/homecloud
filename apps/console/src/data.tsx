// Live data: the host snapshot over Server-Sent Events, plus slower polls for health and the host view.
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { HostSnapshot, HostView, PlatformHealthItem } from '@homecloud/shared';
import { api } from './api.ts';

interface Live {
  snapshot: HostSnapshot | null;
  view: HostView | null;
  health: PlatformHealthItem[] | null;
  apiDown: boolean;
  lastOkAt: number | null;
  net: { rx: number[]; tx: number[] };
  refresh: () => Promise<void>;
  setHealthOverride: (name: string, state: PlatformHealthItem['state'] | null) => void;
}

const Ctx = createContext<Live | null>(null);
export const useLive = (): Live => {
  const c = useContext(Ctx);
  if (!c) throw new Error('useLive outside <LiveProvider>');
  return c;
};

export function LiveProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<HostSnapshot | null>(null);
  const [view, setView] = useState<HostView | null>(null);
  const [health, setHealth] = useState<PlatformHealthItem[] | null>(null);
  const [apiDown, setApiDown] = useState(false);
  const [lastOkAt, setLastOkAt] = useState<number | null>(null);
  const [net, setNet] = useState<{ rx: number[]; tx: number[] }>({ rx: [], tx: [] });
  const overrides = useRef(new Map<string, PlatformHealthItem['state']>());
  const fails = useRef(0);

  const ok = () => { fails.current = 0; setApiDown(false); setLastOkAt(Date.now()); };
  const failed = () => { if (++fails.current >= 2) setApiDown(true); };

  const refresh = useCallback(async () => {
    try {
      const [v, h] = await Promise.all([api<HostView>('/v1/host', { quiet401: true }), api<PlatformHealthItem[]>('/v1/platform/health', { quiet401: true })]);
      setView(v);
      if (v.snapshot) setSnapshot((s) => s ?? v.snapshot);
      setHealth(h.map((i) => (overrides.current.has(i.name) ? { ...i, state: overrides.current.get(i.name)! } : i)));
      ok();
    } catch (e) {
      if ((e as { status?: number }).status === 401) return;
      failed();
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const connect = () => {
      es = new EventSource('/api/v1/host/stream');
      es.addEventListener('snapshot', (ev) => {
        const s = JSON.parse((ev as MessageEvent<string>).data) as HostSnapshot;
        setSnapshot(s);
        setNet((n) => ({ rx: [...n.rx, s.network.rxBps].slice(-30), tx: [...n.tx, s.network.txBps].slice(-30) }));
        ok();
      });
      es.onerror = () => {
        es?.close();
        failed();
        retry = setTimeout(connect, 3000);
      };
    };
    connect();
    return () => { es?.close(); clearTimeout(retry); };
  }, []);

  const setHealthOverride = useCallback((name: string, state: PlatformHealthItem['state'] | null) => {
    if (state) overrides.current.set(name, state);
    else overrides.current.delete(name);
    setHealth((h) => h?.map((i) => (i.name === name ? { ...i, state: state ?? i.state } : i)) ?? h);
  }, []);

  return <Ctx.Provider value={{ snapshot, view, health, apiDown, lastOkAt, net, refresh, setHealthOverride }}>{children}</Ctx.Provider>;
}

/** RAM numbers the meter and tiles agree on: the WSL2 VM is where HomeCloud and its workloads live. */
export function useRam() {
  const { view } = useLive();
  if (!view) return null;
  const used = view.wsl.memTotalBytes - view.wsl.memAvailableBytes;
  return { used, total: view.wsl.memTotalBytes, limit: view.limits.workloadRamBytes, ratio: used / view.wsl.memTotalBytes };
}
