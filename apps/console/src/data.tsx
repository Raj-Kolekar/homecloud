// Live data: the host snapshot over Server-Sent Events, plus slower polls for health and the host view.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { usePoll } from './poll.ts';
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

  usePoll(() => refresh(), 10_000, [refresh]);

  useEffect(() => {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // Like usePoll: a hidden tab closes the stream (no snapshot every 2 s nobody sees) and reopens it when shown.
    const onVisible = () => {
      if (document.hidden) { es?.close(); es = null; clearTimeout(retry); }
      else if (!es) { clearTimeout(retry); connect(); }
    };
    const connect = () => {
      if (document.hidden) return;
      es = new EventSource('/api/v1/host/stream');
      es.addEventListener('snapshot', (ev) => {
        const s = JSON.parse((ev as MessageEvent<string>).data) as HostSnapshot;
        setSnapshot(s);
        setNet((n) => ({ rx: [...n.rx, s.network.rxBps].slice(-30), tx: [...n.tx, s.network.txBps].slice(-30) }));
        ok();
      });
      es.onerror = () => {
        es?.close();
        es = null;
        failed();
        retry = setTimeout(connect, 3000);
      };
    };
    connect();
    document.addEventListener('visibilitychange', onVisible);
    return () => { document.removeEventListener('visibilitychange', onVisible); es?.close(); clearTimeout(retry); };
  }, []);

  const setHealthOverride = useCallback((name: string, state: PlatformHealthItem['state'] | null) => {
    if (state) overrides.current.set(name, state);
    else overrides.current.delete(name);
    setHealth((h) => h?.map((i) => (i.name === name ? { ...i, state: state ?? i.state } : i)) ?? h);
  }, []);

  const value = useMemo(() => ({ snapshot, view, health, apiDown, lastOkAt, net, refresh, setHealthOverride }), [snapshot, view, health, apiDown, lastOkAt, net, refresh, setHealthOverride]);
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** RAM numbers the meter and tiles agree on: the WSL2 VM is where HomeCloud and its workloads live. */
export function useRam() {
  const { view } = useLive();
  if (!view) return null;
  const used = view.wsl.memTotalBytes - view.wsl.memAvailableBytes;
  return { used, total: view.wsl.memTotalBytes, limit: view.limits.workloadRamBytes, ratio: used / view.wsl.memTotalBytes };
}
