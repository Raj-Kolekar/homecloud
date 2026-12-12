// Small in-process caches for answers that many Console tabs ask for every few seconds.
//  - single flight: callers that arrive while a refresh is running share that one call (no pile-up on Docker)
//  - `stale`: return the last value at once and refresh in the background (the page never waits on Docker)

export function cached<T>(fn: () => Promise<T>, ttlMs: number, opts: { stale?: boolean } = {}): (() => Promise<T>) & { refresh: () => Promise<T> } {
  let value: { v: T; at: number } | null = null;
  let flight: Promise<T> | null = null;
  const refresh = () => {
    flight ??= fn().then((v) => { value = { v, at: Date.now() }; return v; }).finally(() => { flight = null; });
    return flight;
  };
  const get = async () => {
    if (value && Date.now() - value.at < ttlMs) return value.v;
    if (value && opts.stale) { refresh().catch(() => {}); return value.v; }
    return refresh();
  };
  /** Forget the cached value and fetch now (after a change). */
  // A fetch that started before the change could return old data, so wait for it and fetch again.
  return Object.assign(get, { refresh: async () => { value = null; if (flight) await flight.catch(() => {}); return refresh(); } });
}
