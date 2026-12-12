// The one way the Console polls the API. Rules it enforces, so no page can loop or pile up requests:
//  - never overlapping: the next run is scheduled only after the previous one finished (a slow API can't stack calls)
//  - a fixed timer, never "re-run when the data changes" (that pattern caused the Phase 2 request storm)
//  - paused while the tab is hidden (phone in your pocket), runs once as soon as it's visible again
//  - late answers are dropped: `alive()` is false after unmount or after `deps` changed
//  - `refresh()` runs it now (after a click); if a run is in flight, it runs once more right after
import { useCallback, useEffect, useRef } from 'react';

export type Alive = () => boolean;

export function usePoll(fn: (alive: Alive) => Promise<unknown> | void, ms: number, deps: readonly unknown[]): () => void {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const msRef = useRef(ms);
  msRef.current = ms;
  const runRef = useRef<() => void>(() => {});

  useEffect(() => {
    let stopped = false;
    let running = false;
    let again = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = () => !stopped;
    const run = async () => {
      clearTimeout(timer);
      if (stopped) return;
      if (running) { again = true; return; }
      if (document.hidden) return; // resumed by visibilitychange
      running = true;
      try { await fnRef.current(alive); } catch { /* the page shows its own error state */ } finally { running = false; }
      if (stopped) return;
      if (again) { again = false; void run(); return; }
      timer = setTimeout(() => void run(), msRef.current);
    };
    runRef.current = () => void run();
    const onVisible = () => { if (!document.hidden) void run(); };
    document.addEventListener('visibilitychange', onVisible);
    void run();
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisible); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  return useCallback(() => runRef.current(), []);
}
