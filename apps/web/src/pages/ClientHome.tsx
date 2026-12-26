import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { formatBytes, type MyOverviewDTO, type MyServicesDTO, type PublicPlanDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { fmtDate, useQuery } from '../lib/hooks';
import { money, periodText } from './Public';
import { Icon, type IconName } from '../components/Icon';
import { Alert, Badge, Button, Card, ErrorBox, Field, Input, Loading, Meter, Modal, Select } from '../components/ui';

interface Tile {
  to: string;
  label: string;
  icon: IconName;
  hint: string;
  keywords?: string;
}

/** Secciones de iconos del panel del cliente (cada icono abre la herramienta correspondiente). */
const SECTIONS: Array<{ title: string; tiles: Tile[] }> = [
  {
    title: 'Sitios web y dominios',
    tiles: [
      { to: '/sites', label: 'Sitios web', icon: 'globe', hint: 'Sus dominios y su configuración', keywords: 'php versión wordpress html' },
      { to: '/php', label: 'PHP', icon: 'cog', hint: 'Parámetros, zona horaria y extensiones', keywords: 'php extensiones memoria subida zona horaria timezone' },
      { to: '/installer', label: 'Instalador de aplicaciones', icon: 'download', hint: 'WordPress, Drupal, tiendas y más', keywords: 'instalar wordpress joomla drupal prestashop opencart woocommerce nextcloud grav softaculous' },
      { to: '/apps', label: 'Aplicaciones', icon: 'app', hint: 'Arranque sus aplicaciones Node.js y Python', keywords: 'node python npm pip dependencias' },
      { to: '/domains', label: 'Dominios', icon: 'dns', hint: 'Dominios adicionales, subdominios y alias', keywords: 'subdominio alias addon' },
      { to: '/mail', label: 'Correo', icon: 'mail', hint: 'Buzones de sus dominios', keywords: 'email correo imap smtp buzón' },
      { to: '/ssl', label: 'SSL / TLS', icon: 'lock', hint: 'Certificados gratuitos Let’s Encrypt', keywords: 'https certificado candado' },
    ],
  },
  {
    title: 'Archivos',
    tiles: [
      { to: '/files', label: 'Administrador de archivos', icon: 'folder', hint: 'Suba, edite y organice sus archivos', keywords: 'subir editar carpeta' },
      { to: '/sftp', label: 'Cuentas SFTP', icon: 'key', hint: 'Acceso seguro para subir archivos', keywords: 'ftp filezilla' },
      { to: '/backups', label: 'Copias de seguridad', icon: 'archive', hint: 'Cree y programe backups', keywords: 'backup respaldo' },
    ],
  },
  {
    title: 'Bases de datos',
    tiles: [{ to: '/databases', label: 'Bases de datos', icon: 'database', hint: 'MariaDB y PostgreSQL con sus usuarios', keywords: 'mysql mariadb postgres sql' }],
  },
  {
    title: 'Avanzado',
    tiles: [
      { to: '/logs', label: 'Registros', icon: 'logs', hint: 'Accesos y errores de sus sitios', keywords: 'logs errores visitas' },
      { to: '/cron', label: 'Tareas cron', icon: 'clock', hint: 'Programe comandos automáticos', keywords: 'programar tareas' },
      { to: '/tasks', label: 'Actividad reciente', icon: 'tasks', hint: 'Estado de sus operaciones largas', keywords: 'tareas segundo plano' },
    ],
  },
];

function Stat({ label, used, max, text }: { label: string; used: number; max: number | null; text?: string }) {
  return (
    <div className="stat">
      <div className="stat__label">{label}</div>
      <div className="stat__value">
        {text ?? used}
        {max !== null && !text && <span className="faint"> / {max}</span>}
        {max === null && !text && <span className="faint"> / ∞</span>}
      </div>
      {max !== null && max > 0 && <Meter value={used} max={max} />}
    </div>
  );
}

const SERVICE_STATUS = { active: ['ok', 'Activo'], pending_payment: ['warn', 'Pendiente de confirmación'], suspended: ['danger', 'Suspendido'] } as const;
const ORDER_TEXT = { pending: 'pendiente', paid: 'aprobada', cancelled: 'rechazada' } as const;

/** Cambiar de servicio recarga todo el portal: ninguna pantalla debe conservar datos del anterior. */
async function manage(id: string) {
  await api.post(`/my/services/${id}/select`, {});
  window.location.assign('/');
}

function ContractModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const plans = useQuery<PublicPlanDTO[]>('/public/plans');
  const [planId, setPlanId] = useState('');
  const [domain, setDomain] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const plan = plans.data?.find((p) => p.id === planId);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      await api.post('/my/services', { planId, domain: domain.trim().toLowerCase() || undefined });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Contratar otro servicio" onClose={onClose}>
      <form onSubmit={submit}>
        {plans.error && <ErrorBox error={plans.error} onRetry={plans.reload} />}
        <Field label="Plan">
          {(id) => (
            <Select id={id} value={planId} onChange={(e) => setPlanId(e.target.value)} required>
              <option value="" disabled>
                Elija un plan…
              </option>
              {plans.data?.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} — {money(p.priceCents, p.currency)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Dominio (opcional)" hint="Sin dominio se asigna uno de prueba.">
          {(id) => <Input id={id} value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="mi-otro-sitio.com" />}
        </Field>
        {plan && plan.priceCents > 0 && <Alert level="info">No se cobra nada ahora: el servicio quedará pendiente hasta que la administración lo confirme.</Alert>}
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy}>
            {plan && plan.priceCents > 0 ? 'Enviar solicitud' : 'Contratar'}
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function Services() {
  const q = useQuery<MyServicesDTO>('/my/services', { interval: 60_000 });
  const [contracting, setContracting] = useState(false);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  const { account, services } = q.data;
  return (
    <>
      <Card title="Mis servicios" icon="package" flush actions={<Button size="sm" icon="plus" onClick={() => setContracting(true)}>Contratar otro servicio</Button>}>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Plan</th>
                <th>Dominios</th>
                <th>Estado</th>
                <th>Contratado</th>
                <th>Vence</th>
                <th>Solicitud</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {services.map((s) => (
                <tr key={s.id}>
                  <td>
                    <strong>{s.planName}</strong>
                    <div className="small faint">{money(s.priceCents, s.currency)}{s.priceCents > 0 && ` / ${periodText(s.billingPeriod)}`}</div>
                  </td>
                  <td className="small">{s.domains.join(', ') || '—'}</td>
                  <td>
                    <Badge tone={SERVICE_STATUS[s.status][0]}>{SERVICE_STATUS[s.status][1]}</Badge>
                  </td>
                  <td className="small">{fmtDate(s.contractedAt)}</td>
                  <td className="small">{s.expiresAt ? fmtDate(s.expiresAt) : 'Sin vencimiento'}</td>
                  <td className="small">{s.order && s.order.amountCents > 0 ? `${ORDER_TEXT[s.order.status]} (${fmtDate(s.order.createdAt)})` : '—'}</td>
                  <td className="actions">
                    {s.current ? <Badge tone="info">administrando</Badge> : <Button size="sm" onClick={() => void manage(s.id)}>Administrar</Button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <Card title="Datos de su cuenta" icon="user">
        <dl className="creds">
          <dt>Nombre</dt>
          <dd>{account.fullName ?? '—'}</dd>
          <dt>Usuario</dt>
          <dd>{account.username}</dd>
          <dt>Correo</dt>
          <dd>{account.email ?? '—'}</dd>
          <dt>Cliente desde</dt>
          <dd>{fmtDate(account.createdAt)}</dd>
        </dl>
      </Card>
      {contracting && <ContractModal onClose={() => setContracting(false)} onDone={() => void q.reload()} />}
    </>
  );
}

export function ClientHomePage() {
  const q = useQuery<MyOverviewDTO>('/my/overview', { interval: 60_000 });
  const [search, setSearch] = useState('');
  const needle = search.trim().toLowerCase();

  const sections = useMemo(
    () =>
      SECTIONS.map((s) => ({
        ...s,
        tiles: s.tiles.filter((t) => !needle || `${t.label} ${t.hint} ${t.keywords ?? ''}`.toLowerCase().includes(needle)),
      })).filter((s) => s.tiles.length),
    [needle],
  );

  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  const { account, plan, usage, sites, pendingOrderToken } = q.data;
  const diskMax = plan.diskMb === null ? null : plan.diskMb * 1048576;

  return (
    <div className="stack">
      <div className="welcome">
        <div>
          <h1 className="welcome__title">Hola, {account.username}</h1>
          <div className="small muted">
            Administrando: <Badge tone="info" plain>{plan.name}</Badge> {account.status === 'suspended' && <Badge tone="danger">cuenta suspendida</Badge>}
          </div>
        </div>
        <div className="welcome__search">
          <Icon name="search" size={16} />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Buscar una herramienta…" aria-label="Buscar herramienta" />
        </div>
      </div>

      {account.status === 'suspended' && (
        <Alert level="critical" title="Su cuenta está suspendida">
          {account.suspendedReason ? `${account.suspendedReason}. ` : ''}Sus sitios están desactivados. Contacte con su proveedor de hosting para reactivarla.
        </Alert>
      )}

      {account.status === 'pending_payment' && (
        <Alert level="warning" title="Servicio pendiente de confirmación">
          Las herramientas se habilitan cuando la administración apruebe la solicitud. {pendingOrderToken && <Link to={`/pago/${pendingOrderToken}`}>Consultar la solicitud</Link>}
        </Alert>
      )}

      <Services />

      {account.status === 'active' &&
        sections.map((s) => (
          <section key={s.title} aria-label={s.title}>
            <h2 className="tiles__title">{s.title}</h2>
            <div className="tiles">
              {s.tiles.map((t) => (
                <Link key={t.to} to={t.to} className="tile" title={t.hint}>
                  <span className="tile__icon">
                    <Icon name={t.icon} size={30} />
                  </span>
                  <span className="tile__label">{t.label}</span>
                  <span className="tile__hint">{t.hint}</span>
                </Link>
              ))}
            </div>
          </section>
        ))}
      {account.status === 'active' && sections.length === 0 && <p className="muted">Ninguna herramienta coincide con «{search}».</p>}

      <Card title="Estadísticas de su cuenta" icon="activity">
        <div className="grid grid--counts">
          <Stat label="Espacio en disco" used={usage.diskBytes} max={diskMax} text={`${formatBytes(usage.diskBytes)}${diskMax === null ? ' / ∞' : ` / ${formatBytes(diskMax)}`}`} />
          <Stat label="Sitios web" used={usage.sites} max={plan.maxSites} />
          <Stat label="Aplicaciones Node/Python" used={usage.apps} max={plan.maxApps} />
          <Stat label="Subdominios y alias" used={usage.subdomains} max={plan.maxSubdomains} />
          <Stat label="Bases de datos" used={usage.databases} max={plan.maxDatabases} />
          <Stat label="Cuentas SFTP" used={usage.sftp} max={plan.maxSftp} />
          <Stat label="Tareas cron" used={usage.cron} max={plan.maxCron} />
          <Stat label="Backups" used={usage.backups} max={plan.maxBackups} />
          <Stat label="Tráfico del mes" used={usage.trafficBytes} max={null} text={`${formatBytes(usage.trafficBytes)}${plan.trafficGb === null ? ' / ∞' : ` / ${plan.trafficGb} GB`}`} />
        </div>
        {diskMax !== null && <div style={{ marginTop: 12 }}><Meter value={usage.diskBytes} max={diskMax} /></div>}
      </Card>

      {sites.length > 0 && (
        <Card title="Sus sitios" icon="globe" flush>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Dominio</th>
                  <th>Tipo</th>
                  <th>Estado</th>
                  <th>HTTPS</th>
                </tr>
              </thead>
              <tbody>
                {sites.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <strong>{s.domain}</strong>
                    </td>
                    <td>{s.type}</td>
                    <td>{s.enabled ? <Badge tone="ok">activo</Badge> : <Badge tone="warn">desactivado</Badge>}</td>
                    <td>{s.sslEnabled ? <Badge tone="ok">sí</Badge> : <Badge plain>no</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}
    </div>
  );
}
