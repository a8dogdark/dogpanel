import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { formatBytes, formatDuration, percent, type DashboardDTO, type MetricSampleDTO } from '@dogpanel/shared';
import { useAuth } from '../lib/auth';
import { useQuery, timeAgo } from '../lib/hooks';
import { Icon, type IconName } from '../components/Icon';
import { LineChart, Sparkline } from '../components/Charts';
import { Alert, Badge, Card, ErrorBox, Loading, Meter, PageHead } from '../components/ui';

function Stat({ icon, label, value, sub, children }: { icon: IconName; label: string; value: string; sub?: string; children?: React.ReactNode }) {
  return (
    <div className="card stat">
      <div className="stat__top">
        {label}
        <span className="stat__icon">
          <Icon name={icon} />
        </span>
      </div>
      <div className="stat__value">{value}</div>
      {children}
      {sub && <div className="stat__sub">{sub}</div>}
    </div>
  );
}

/** Mantiene un historial corto en memoria para las mini-gráficas en vivo. */
function useLiveHistory(d: DashboardDTO | undefined) {
  const [hist, setHist] = useState<{ cpu: number[]; mem: number[]; rx: number[]; tx: number[] }>({ cpu: [], mem: [], rx: [], tx: [] });
  const prev = useRef<{ ts: number; rx: number; tx: number } | null>(null);
  useEffect(() => {
    const m = d?.metrics;
    if (!m) return;
    const p = prev.current;
    let rxRate = 0;
    let txRate = 0;
    if (p && m.ts > p.ts) {
      const dt = (m.ts - p.ts) / 1000;
      rxRate = Math.max(0, (m.network.rxBytes - p.rx) / dt);
      txRate = Math.max(0, (m.network.txBytes - p.tx) / dt);
    }
    prev.current = { ts: m.ts, rx: m.network.rxBytes, tx: m.network.txBytes };
    setHist((h) => ({
      cpu: [...h.cpu, m.cpu.usage].slice(-40),
      mem: [...h.mem, percent(m.memory.used, m.memory.total)].slice(-40),
      rx: p ? [...h.rx, rxRate].slice(-40) : h.rx,
      tx: p ? [...h.tx, txRate].slice(-40) : h.tx,
    }));
  }, [d]);
  return hist;
}

export function DashboardPage() {
  const { allow } = useAuth();
  const q = useQuery<DashboardDTO>('/dashboard', { interval: 10_000 });
  const history = useQuery<MetricSampleDTO[]>(allow('server.status') || allow('stats.view') ? '/metrics/history?hours=24' : null, { interval: 120_000 });
  const live = useLiveHistory(q.data);

  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  const d = q.data;
  const m = d.metrics;
  const root = m?.disks.find((x) => x.mount === '/') ?? m?.disks[0];
  const h = history.data ?? [];

  return (
    <div className="stack">
      <PageHead
        title="Dashboard"
        subtitle={d.info ? `${d.info.hostname} · ${d.info.os.prettyName} · ${d.info.arch} · kernel ${d.info.kernel}` : 'Resumen del servidor'}
        actions={
          <Badge tone={d.agentOnline ? 'ok' : 'danger'}>{d.agentOnline ? 'Agente conectado' : 'Agente desconectado'}</Badge>
        }
      />

      {d.alerts.length > 0 && (
        <div className="stack" style={{ gap: 8 }}>
          {d.alerts.map((a, i) => (
            <Alert key={i} level={a.level} title={a.title}>
              {a.message}
            </Alert>
          ))}
        </div>
      )}

      {allow('server.status') && (
      <>
      <div className="grid grid--stats">
        <Stat icon="cpu" label="CPU" value={m ? `${m.cpu.usage.toFixed(1)}%` : '—'} sub={m ? `${m.cpu.cores} núcleos · carga ${m.cpu.load.map((l) => l.toFixed(2)).join(' / ')}` : undefined}>
          <Sparkline values={live.cpu} max={100} />
        </Stat>
        <Stat
          icon="memory"
          label="Memoria RAM"
          value={m ? `${percent(m.memory.used, m.memory.total).toFixed(0)}%` : '—'}
          sub={m ? `${formatBytes(m.memory.used)} de ${formatBytes(m.memory.total)} · swap ${formatBytes(m.memory.swapUsed)}` : undefined}
        >
          <Sparkline values={live.mem} max={100} color="var(--info)" />
        </Stat>
        <Stat icon="disk" label={`Disco ${root?.mount ?? ''}`} value={root ? `${percent(root.used, root.total).toFixed(0)}%` : '—'} sub={root ? `${formatBytes(root.used)} de ${formatBytes(root.total)} (${root.fs})` : undefined}>
          {root && <Meter value={root.used} max={root.total} />}
        </Stat>
        <Stat
          icon="network"
          label="Red"
          value={live.rx.length ? `${formatBytes(live.rx.at(-1) ?? 0)}/s` : '—'}
          sub={m ? `↓ ${formatBytes(m.network.rxBytes)} · ↑ ${formatBytes(m.network.txBytes)} total · uptime ${formatDuration(m.uptime)}` : undefined}
        >
          <Sparkline values={live.rx} color="var(--ok)" />
        </Stat>
      </div>

      </>
      )}

      {allow('stats.view') && <div className="grid grid--counts">
        {(
          [
            ['globe', 'Sitios', d.counts.sites, '/sites'],
            ['database', 'Bases de datos', d.counts.databases, '/databases'],
            ['archive', 'Backups', d.counts.backups, '/backups'],
            ['clock', 'Tareas cron', d.counts.cronJobs, '/cron'],
            ['key', 'Cuentas SFTP', d.counts.sftp, '/sftp'],
          ] as Array<[IconName, string, number, string]>
        ).map(([icon, label, n, to]) => (
          <Link key={label} to={to} className="card stat" style={{ color: 'inherit', textDecoration: 'none' }}>
            <div className="stat__top">
              {label}
              <span className="stat__icon">
                <Icon name={icon} />
              </span>
            </div>
            <div className="stat__value">{n}</div>
          </Link>
        ))}
      </div>}

      {allow('server.status') && <div className="grid grid--2">
        <Card title="Uso últimas 24 h" icon="activity">
          {h.length > 1 ? (
            <LineChart
              labels={h.map((s) => new Date(s.ts).toLocaleTimeString('es', { hour: '2-digit', minute: '2-digit' }))}
              max={100}
              format={(v) => `${v.toFixed(0)}%`}
              series={[
                { label: 'CPU', color: 'var(--brand)', values: h.map((s) => s.cpu) },
                { label: 'RAM', color: 'var(--info)', values: h.map((s) => percent(s.memUsed, s.memTotal)) },
                { label: 'Disco', color: 'var(--ok)', values: h.map((s) => percent(s.diskUsed, s.diskTotal)) },
              ]}
            />
          ) : (
            <p className="muted">El historial se genera automáticamente cada minuto. Vuelva en unos minutos.</p>
          )}
        </Card>
        <Card title="Servicios" icon="server" actions={<Link to="/services">Gestionar</Link>} flush>
          <div className="table-wrap">
            <table className="table">
              <tbody>
                {d.services.length === 0 && (
                  <tr>
                    <td className="muted">No se detectaron servicios gestionables.</td>
                  </tr>
                )}
                {d.services.map((s) => (
                  <tr key={s.name}>
                    <td>
                      <strong>{s.label}</strong> <span className="faint small mono">{s.name}</span>
                    </td>
                    <td className="right">
                      <Badge tone={s.active === 'active' ? 'ok' : s.active === 'failed' ? 'danger' : 'warn'}>{s.active}</Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      </div>}

      <div className="grid grid--2">
        {allow('server.status') && <Card title="Almacenamiento" icon="disk">
          <div className="stack" style={{ gap: 12 }}>
            {m?.disks.map((x) => (
              <div key={x.mount}>
                <div className="row row--between small">
                  <span className="mono">
                    {x.mount} <span className="faint">({x.fs})</span>
                  </span>
                  <span className="muted">
                    {formatBytes(x.used)} / {formatBytes(x.total)}
                  </span>
                </div>
                <Meter value={x.used} max={x.total} />
              </div>
            ))}
          </div>
        </Card>}
        {allow('audit.view') && <Card title="Actividad reciente" icon="activity" flush actions={<Link to="/security">Auditoría</Link>}>
          <ul className="activity">
            {d.activity.length === 0 && <li className="muted">Sin actividad registrada.</li>}
            {d.activity.map((a) => (
              <li key={a.id}>
                <span className={`dot ${a.success ? '' : 'dot--fail'}`} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="truncate">
                    <strong>{a.username ?? 'sistema'}</strong> <span className="mono small">{a.action}</span> {a.target && <span className="muted">{a.target}</span>}
                  </div>
                </div>
                <span className="small faint nowrap">{timeAgo(a.createdAt)}</span>
              </li>
            ))}
          </ul>
        </Card>}
      </div>
    </div>
  );
}
