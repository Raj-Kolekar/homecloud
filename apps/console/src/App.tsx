import { useCallback, useEffect, useState } from 'react';
import { AGENT_CADENCE, type SessionInfo } from '@homecloud/shared';
import { api, SESSION_EXPIRED } from './api.ts';
import { LiveProvider, useLive, useRam } from './data.tsx';
import { OverlayProvider } from './components/overlays.tsx';
import { Banner, Button } from './components/ui.tsx';
import { Shell, type Region } from './shell/Shell.tsx';
import { Login } from './pages/Login.tsx';
import { Overview } from './pages/Overview.tsx';
import { Hardware } from './pages/Hardware.tsx';
import { Audit, Placeholder } from './pages/Misc.tsx';
import { AllSecurityGroups, AllSubnets, VpcDetail, VpcList } from './pages/Networks.tsx';
import { SettingsPage } from './pages/Settings.tsx';
import { BucketDetail, BucketList, VolumeList } from './pages/Storage.tsx';
import { AlarmsPage, LogsPage, MetricsPage } from './pages/Monitoring.tsx';
import { DashboardDetail } from './pages/Dashboards.tsx';
import { ImagesPage, InstanceDetail, InstanceList, ServiceDetail, ServiceList } from './pages/Compute.tsx';
import { DnsPage } from './pages/Dns.tsx';
import { ScalingPage } from './pages/Scaling.tsx';
import { AppConfigPage, KmsPage, ParametersPage, QueuesPage, SecretsPage, TopicsPage } from './pages/AppServices.tsx';
import { StackDetail, StackList } from './pages/Stacks.tsx';
import { AwsPage, CostsPage } from './pages/Aws.tsx';
import { BackupsPage } from './pages/Backups.tsx';
import { UpdatesPage } from './pages/Updates.tsx';
import { AssistantPage } from './pages/Assistant.tsx';
import { UsersPage } from './pages/Users.tsx';
import { JoinPage } from './pages/Join.tsx';
import { gb } from './format.ts';

const viewFromHash = () => window.location.hash.replace(/^#\/?/, '') || 'overview';

export function App() {
  const [session, setSession] = useState<SessionInfo | null | 'loading'>('loading');
  const [expired, setExpired] = useState(false);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => (localStorage.getItem('hc-theme') as 'dark' | 'light') || 'dark');

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('hc-theme', theme);
  }, [theme]);

  const check = useCallback(() => {
    api<SessionInfo>('/v1/session', { quiet401: true }).then(setSession).catch(() => setSession(null));
  }, []);
  useEffect(check, [check]);
  // An invite link (#/join/<token>) opens the join page, signed in or not (ADR-0011).
  const [join, setJoin] = useState(() => /^#\/join\/([\w-]{20,100})$/.exec(window.location.hash)?.[1] ?? null);
  useEffect(() => {
    const on = () => setJoin(/^#\/join\/([\w-]{20,100})$/.exec(window.location.hash)?.[1] ?? null);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  useEffect(() => {
    const on = () => { setExpired(true); setSession(null); };
    window.addEventListener(SESSION_EXPIRED, on);
    return () => window.removeEventListener(SESSION_EXPIRED, on);
  }, []);

  return (
    <OverlayProvider>
      {join ? <JoinPage token={join} onDone={() => { window.location.hash = '#/overview'; setJoin(null); check(); }} />
      : session === 'loading' ? null : session ? (
        <LiveProvider>
          <Main
            session={session}
            theme={theme}
            setTheme={setTheme}
            onSignOut={() => { void api('/v1/auth/logout', { method: 'POST', quiet401: true }).finally(() => { setExpired(false); setSession(null); }); }}
          />
        </LiveProvider>
      ) : (
        <Login expired={expired} onDone={() => { setExpired(false); check(); }} />
      )}
    </OverlayProvider>
  );
}

function Main({ session, theme, setTheme, onSignOut }: { session: SessionInfo; theme: 'dark' | 'light'; setTheme: (t: 'dark' | 'light') => void; onSignOut: () => void }) {
  const [view, setView] = useState(viewFromHash);
  const [region, setRegion] = useState<Region>('all');
  useEffect(() => {
    const on = () => setView(viewFromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const go = (k: string) => { window.location.hash = `#/${k}`; };
  const [base = 'overview', rawParam] = view.split('/');
  // '/new' is a create form's own address (SlideOver); the page under it is the plain list.
  const param = rawParam === 'new' ? undefined : rawParam;

  return (
    <Shell view={base === 'dashboards' ? 'metrics' : base} go={go} region={region} setRegion={setRegion} theme={theme} setTheme={setTheme} username={session.username} onSignOut={onSignOut} banners={<Banners go={go} readOnly={session.role === 'viewer'} />}>
      {base === 'overview' ? <Overview go={go} region={region} />
        : base === 'hardware' ? <Hardware />
        : base === 'audit' ? <Audit />
        : base === 'vpcs' ? (param ? <VpcDetail key={param} id={param} go={go} /> : <VpcList go={go} />)
        : base === 'subnets' ? <AllSubnets go={go} />
        : base === 'sgs' ? <AllSecurityGroups go={go} />
        : base === 'instances' ? (param ? <InstanceDetail key={param} id={param} go={go} /> : <InstanceList go={go} />)
        : base === 'services' ? (param ? <ServiceDetail key={param} id={param} go={go} /> : <ServiceList go={go} />)
        : base === 'images' ? <ImagesPage go={go} />
        : base === 'dns' ? <DnsPage />
        : base === 'settings' ? <SettingsPage theme={theme} setTheme={setTheme} go={go} />
        : base === 'buckets' ? (param ? <BucketDetail key={param} name={decodeURIComponent(param)} go={go} /> : <BucketList go={go} />)
        : base === 'volumes' ? <VolumeList go={go} />
        : base === 'logs' ? <LogsPage />
        : base === 'metrics' ? <MetricsPage key="metrics" tab={param} go={go} />
        : base === 'dashboards' ? (param ? <DashboardDetail key={param} id={param} go={go} /> : <MetricsPage key="metrics" tab="custom" go={go} />)
        : base === 'alarms' ? <AlarmsPage go={go} />
        : base === 'parameters' ? <ParametersPage />
        : base === 'secrets' ? <SecretsPage />
        : base === 'kms' ? <KmsPage />
        : base === 'queues' ? <QueuesPage />
        : base === 'topics' ? <TopicsPage />
        : base === 'appconfig' ? <AppConfigPage />
        : base === 'backups' ? <BackupsPage go={go} />
        : base === 'updates' ? <UpdatesPage />
        : base === 'assistant' ? <AssistantPage />
        : base === 'users' ? <UsersPage />
        : base === 'scaling' ? <ScalingPage go={go} />
        : base === 'aws' ? <AwsPage go={go} />
        : base === 'costs' ? <CostsPage go={go} />
        : base === 'templates' ? (param ? <StackDetail key={param} name={decodeURIComponent(param)} go={go} /> : <StackList go={go} />)
        : <Placeholder view={base} go={go} />}
    </Shell>
  );
}

function Banners({ go, readOnly }: { go: (k: string) => void; readOnly: boolean }) {
  const { apiDown, lastOkAt, refresh, snapshot, view } = useLive();
  const ram = useRam();
  const [retrying, setRetrying] = useState(false);
  const mins = lastOkAt ? Math.max(1, Math.round((Date.now() - lastOkAt) / 60000)) : null;
  return (
    <>
      {readOnly && <Banner kind="warning" lead="Read-only access.">You can look at everything; buttons that change things will say you can't. Secret values and files stay hidden.</Banner>}
      {apiDown && (
        <Banner
          kind="error"
          lead="hc-api is unreachable."
          action={<Button small variant="danger" disabled={retrying} onClick={() => { setRetrying(true); void refresh().finally(() => setRetrying(false)); }}>{retrying ? 'Retrying…' : 'Retry'}</Button>}
        >
          {mins ? `Showing data from ${mins} min ago. ` : ''}Your apps keep running; only management is paused.
        </Banner>
      )}
      {!apiDown && view && view.ageSec !== null && view.ageSec > AGENT_CADENCE.staleSec && (
        <Banner kind="warning" lead="Hardware numbers are late.">
          Last update {view.ageSec} s ago. Usually Windows is short of memory for a moment (e.g. while the Assistant loads its model) and catches up by itself; if it lasts minutes, check the HomeCloud-Agent task on Windows.
        </Banner>
      )}
      {ram && ram.ratio >= 0.92 && (
        <Banner kind="warning" lead={`RAM almost full (${gb(ram.used)} / ${gb(ram.total)} GB).`} action={<Button small onClick={() => go('hardware')}>Open Hardware</Button>}>
          Stop something, or raise the WSL memory cap.
        </Banner>
      )}
      {snapshot?.battery.onBattery && (
        <Banner kind="warning" lead="Running on battery.">
          Mains power is out{snapshot.battery.minutesLeft ? `; about ${Math.floor(snapshot.battery.minutesLeft / 60)} h ${snapshot.battery.minutesLeft % 60} min left at current load` : ''}.
        </Banner>
      )}
    </>
  );
}
