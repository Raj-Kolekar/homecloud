import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { Construction } from 'lucide-react';
import type { AuditEntry } from '@homecloud/shared';
import { api } from '../api.ts';
import { findItem } from '../nav.ts';
import { Button, Card, PageHeader, Segmented } from '../components/ui.tsx';
import { inputCls } from '../components/forms.tsx';
import { ActivityTable } from './Overview.tsx';

export function Audit() {
  const [rows, setRows] = useState<AuditEntry[] | null>(null);
  const [more, setMore] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [result, setResult] = useState<'all' | 'OK' | 'FAILED'>('all');
  const params = (extra = '') => `/v1/audit?limit=50${q ? `&q=${encodeURIComponent(q)}` : ''}${result !== 'all' ? `&result=${result}` : ''}${extra}`;
  const load = () => {
    setError(null);
    api<AuditEntry[]>(params()).then((r) => { setRows(r); setMore(r.length === 50); }).catch((e) => setError((e as Error).message));
  };
  // Re-query when the filters change (they are user choices, not fetched data).
  useEffect(load, [q, result]); // eslint-disable-line react-hooks/exhaustive-deps
  async function loadMore() {
    const last = rows?.[rows.length - 1];
    if (!last) return;
    const r = await api<AuditEntry[]>(params(`&before=${last.id}`));
    setRows([...(rows ?? []), ...r]);
    setMore(r.length === 50);
  }
  return (
    <>
      <PageHeader title="Audit log" sub="Every sign-in and every change, with who did it and from which device. AWS: CloudTrail" />
      <Card className="!py-3">
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); setQ(text.trim()); }}>
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Search who, action, resource or detail (e.g. web-1, DeleteSubnet, raj)" className={`${inputCls} !h-8 flex-1 min-w-[240px]`} />
          <Button type="submit"><Search size={14} />Search</Button>
          <Segmented value={result} onChange={setResult} options={[{ value: 'all', label: 'All' }, { value: 'OK', label: 'OK' }, { value: 'FAILED', label: 'Failed' }]} />
          {(q || result !== 'all') && <Button variant="ghost" onClick={() => { setText(''); setQ(''); setResult('all'); }}>Clear</Button>}
        </form>
      </Card>
      <Card className="!p-0 overflow-hidden">
        {error ? (
          <div className="px-4 py-6 flex items-center justify-between gap-3"><span className="text-red">Couldn’t load the audit log: {error}</span><Button small onClick={load}>Retry</Button></div>
        ) : <ActivityTable rows={rows} />}
        {more && rows && rows.length > 0 && <div className="p-3 text-center"><Button small onClick={loadMore}>Load older</Button></div>}
      </Card>
    </>
  );
}

export function Placeholder({ view, go }: { view: string; go: (k: string) => void }) {
  const it = findItem(view);
  return (
    <div className="max-w-[720px] w-full mx-auto mt-10 bg-surface border border-dashed border-line2 rounded-2xl shadow-card px-6 py-12 flex flex-col items-center text-center gap-3">
      <span className="size-12 rounded-xl grid place-items-center bg-accent-bg text-accent"><Construction size={22} /></span>
      <div className="text-[16px] font-semibold">{it?.label ?? 'Coming soon'}</div>
      <div className="text-muted max-w-[460px]">{it?.explainer}</div>
      {it?.aws && <div className="font-mono text-[12px] text-faint">AWS: {it.aws} · arrives in Phase {it.phase}</div>}
      <Button onClick={() => go('overview')}>Back to Overview</Button>
    </div>
  );
}
