import { useInstallConsole } from '../components/InstallConsole';
import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { SITE_TYPE_INFO, SITE_TYPES, type PhpSettings, type ServiceStatus, type SiteDTO, type SiteType, type VersionsDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery, waitForTask } from '../lib/hooks';
import {
  Alert,
  Badge,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  Empty,
  ErrorBox,
  Field,
  Input,
  Loading,
  Modal,
  PageHead,
  Select,
  StatusBadge,
  Tabs,
  useAction,
  useToast,
} from '../components/ui';

interface SiteForm {
  domain: string;
  type: SiteType;
  docRoot: string;
  phpVersion: string;
  appPort: string;
  appCommand: string;
  proxyTarget: string;
  forceHttps: boolean;
  webServer: 'nginx' | 'apache';
  nodeVersion: string;
}

const emptyForm = (): SiteForm => ({
  domain: '',
  type: 'static',
  docRoot: '',
  phpVersion: '',
  appPort: '3000',
  appCommand: 'node server.js',
  proxyTarget: 'http://127.0.0.1:8080',
  forceHttps: true,
  webServer: 'nginx',
  nodeVersion: '',
});

const usesWebServer = (type: SiteType) => ['php', 'static'].includes(SITE_TYPE_INFO[type].runtime);

function toPayload(f: SiteForm, includeDomain: boolean) {
  const rt = SITE_TYPE_INFO[f.type].runtime;
  return {
    ...(includeDomain ? { domain: f.domain.trim().toLowerCase(), type: f.type } : {}),
    docRoot: f.docRoot.trim() || undefined,
    phpVersion: rt === 'php' ? f.phpVersion || null : undefined,
    appPort: rt === 'process' ? Number(f.appPort) : undefined,
    appCommand: rt === 'process' ? f.appCommand.trim() : undefined,
    proxyTarget: rt === 'proxy' ? f.proxyTarget.trim() : undefined,
    forceHttps: f.forceHttps,
    webServer: usesWebServer(f.type) ? f.webServer : undefined,
    nodeVersion: f.type === 'node' ? f.nodeVersion || null : undefined,
  };
}

function SiteFields({ f, set, creating }: { f: SiteForm; set: (p: Partial<SiteForm>) => void; creating: boolean }) {
  const { me } = useAuth();
  const rt = SITE_TYPE_INFO[f.type].runtime;
  // Los proxies inversos son del personal; el puerto de una aplicación de cliente lo asigna el servidor.
  const client = me?.user.role === 'client';
  const versions = useQuery<VersionsDTO>('/versions');
  const types = SITE_TYPES.filter((t) => !client || SITE_TYPE_INFO[t].runtime !== 'proxy');
  return (
    <>
      {creating && (
        <div className="form-grid">
          <Field label="Dominio" hint="Ej.: misitio.com (sin http:// ni www.)">
            {(id) => <Input id={id} value={f.domain} onChange={(e) => set({ domain: e.target.value })} required placeholder="ejemplo.com" autoFocus />}
          </Field>
          <Field label="Tipo de sitio">
            {(id) => (
              <Select id={id} value={f.type} onChange={(e) => set({ type: e.target.value as SiteType })}>
                {types.map((t) => (
                  <option key={t} value={t}>
                    {SITE_TYPE_INFO[t].label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>
      )}
      <Field label="Document root (relativo a la carpeta del sitio)" hint={`Por defecto: ${SITE_TYPE_INFO[f.type].defaultDocRoot}`}>
        {(id) => <Input id={id} value={f.docRoot} onChange={(e) => set({ docRoot: e.target.value })} placeholder={SITE_TYPE_INFO[f.type].defaultDocRoot} />}
      </Field>
      {rt === 'php' && (
        <Field label="Versión de PHP" hint="Solo aparecen las versiones instaladas en el servidor e incluidas en su plan.">
          {(id) => (
            <Select id={id} value={f.phpVersion} onChange={(e) => set({ phpVersion: e.target.value })}>
              <option value="">Automática (la más reciente)</option>
              {versions.data?.php.map((v) => (
                <option key={v} value={v}>
                  PHP {v}
                </option>
              ))}
            </Select>
          )}
        </Field>
      )}
      {rt === 'process' && (
        <div className="form-grid">
          {!client && (
            <Field label="Puerto interno" hint="La aplicación debe escuchar en 127.0.0.1 en este puerto (variable PORT).">
              {(id) => <Input id={id} type="number" min={1024} max={65535} value={f.appPort} onChange={(e) => set({ appPort: e.target.value })} />}
            </Field>
          )}
          <Field label="Comando de inicio" hint="Se ejecuta en app/ como usuario del sitio. Ej.: npm start, gunicorn app:app">
            {(id) => <Input id={id} value={f.appCommand} onChange={(e) => set({ appCommand: e.target.value })} className="mono" />}
          </Field>
        </div>
      )}
      {rt === 'proxy' && (
        <Field label="Destino del proxy" hint="Ej.: http://127.0.0.1:8080">
          {(id) => <Input id={id} value={f.proxyTarget} onChange={(e) => set({ proxyTarget: e.target.value })} className="mono" />}
        </Field>
      )}
      {f.type === 'node' && (
        <Field label="Versión de Node.js">
          {(id) => (
            <Select id={id} value={f.nodeVersion} onChange={(e) => set({ nodeVersion: e.target.value })}>
              <option value="">Del sistema ({versions.data?.node.system || '—'})</option>
              {versions.data?.node.installed.map((v) => (
                <option key={v} value={v}>
                  Node.js {v}
                </option>
              ))}
            </Select>
          )}
        </Field>
      )}
      {usesWebServer(f.type) && versions.data?.apache && (
        <Field label="Servidor web" hint="Apache atiende detrás de Nginx y admite archivos .htaccess.">
          {(id) => (
            <Select id={id} value={f.webServer} onChange={(e) => set({ webServer: e.target.value as 'nginx' | 'apache' })}>
              <option value="nginx">Nginx</option>
              <option value="apache">Apache</option>
            </Select>
          )}
        </Field>
      )}
      <div className="field">
        <Checkbox label="Redirigir HTTP → HTTPS cuando haya certificado" checked={f.forceHttps} onChange={(v) => set({ forceHttps: v })} />
      </div>
    </>
  );
}

function CreateSiteModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [f, setF] = useState(emptyForm());
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api.post('/sites', toPayload(f, true));
      toast.success(`Sitio ${f.domain} creado`);
      onCreated();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
      onCreated();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Nuevo sitio web" onClose={onClose}>
      <form onSubmit={submit}>
        <SiteFields f={f} set={(p) => setF({ ...f, ...p })} creating />
        <Alert level="info">
          Se creará el usuario del sistema del sitio, su carpeta en el servidor, la configuración de Nginx (validada con <code>nginx -t</code>) y, según
          el tipo, un pool PHP-FPM o un servicio systemd.
        </Alert>
        {err && (
          <div className="mt">
            <Alert level="error">{err}</Alert>
          </div>
        )}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy}>
            Crear sitio
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function PhpForm({ initial, busy, disabled, onSave }: { initial: PhpSettings; busy: boolean; disabled: boolean; onSave: (s: PhpSettings) => void }) {
  const [num, setNum] = useState({
    memoryLimitMb: String(initial.memoryLimitMb ?? ''),
    uploadMaxMb: String(initial.uploadMaxMb ?? ''),
    maxExecutionSeconds: String(initial.maxExecutionSeconds ?? ''),
    maxInputVars: String(initial.maxInputVars ?? ''),
  });
  const [timezone, setTimezone] = useState(initial.timezone ?? '');
  const [displayErrors, setDisplayErrors] = useState(initial.displayErrors ?? false);
  const fields = [
    ['memoryLimitMb', 'memory_limit (MB)', 32, 1024],
    ['uploadMaxMb', 'Tamaño máximo de subida (MB)', 1, 512],
    ['maxExecutionSeconds', 'max_execution_time (s)', 5, 600],
    ['maxInputVars', 'max_input_vars', 100, 20000],
  ] as const;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const out: PhpSettings = { displayErrors };
        for (const [k] of fields) if (num[k].trim()) out[k] = Number(num[k]);
        if (timezone.trim()) out.timezone = timezone.trim();
        onSave(out);
      }}
    >
      <div className="grid grid--2">
        {fields.map(([k, label, min, max]) => (
          <Field key={k} label={label} hint="Vacío = valor predeterminado">
            {(id) => <Input id={id} type="number" min={min} max={max} value={num[k]} onChange={(e) => setNum({ ...num, [k]: e.target.value })} />}
          </Field>
        ))}
        <Field label="Zona horaria" hint="Ej.: America/Santiago">
          {(id) => <Input id={id} value={timezone} onChange={(e) => setTimezone(e.target.value)} />}
        </Field>
      </div>
      <div className="field">
        <Checkbox label="Mostrar errores en pantalla (display_errors; solo para depurar)" checked={displayErrors} onChange={setDisplayErrors} />
      </div>
      <div className="form-actions">
        <Button type="submit" variant="primary" loading={busy} disabled={disabled}>
          Guardar y aplicar
        </Button>
      </div>
    </form>
  );
}

function SiteLogs({ site }: { site: SiteDTO }) {
  const rt = SITE_TYPE_INFO[site.type].runtime;
  const kinds = [
    ['error', 'Errores del servidor web'],
    ['access', 'Accesos'],
    ...(rt === 'php' ? [['php-error', 'Errores de PHP']] : []),
    ...(rt === 'process' ? [['app', 'Aplicación']] : []),
    ...(site.webServer === 'apache' ? [['apache-error', 'Errores de Apache']] : []),
  ] as Array<[string, string]>;
  const [kind, setKind] = useState(rt === 'process' ? 'app' : 'error');
  const q = useQuery<{ lines: string[]; missing?: boolean }>(`/sites/${site.id}/logs/${kind}`);
  return (
    <div className="stack">
      <div className="row">
        <Select aria-label="Registro" value={kind} onChange={(e) => setKind(e.target.value)} style={{ width: 240 }}>
          {kinds.map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </Select>
        <Button size="sm" icon="refresh" onClick={() => void q.reload()}>
          Actualizar
        </Button>
      </div>
      {q.error ? <ErrorBox error={q.error} /> : !q.data ? <Loading /> : <pre className="code-block">{q.data.lines.join('\n') || 'Sin registros todavía.'}</pre>}
    </div>
  );
}

function SiteDetail({ site, onClose, onChanged }: { site: SiteDTO; onClose: () => void; onChanged: () => void }) {
  const { can } = useAuth();
  const [tab, setTab] = useState<'general' | 'config' | 'php' | 'logs' | 'nginx'>('general');
  const nginx = useQuery<{ config: string }>(tab === 'nginx' ? `/sites/${site.id}/nginx` : null);
  const status = useQuery<{ dirExists: boolean; vhostActive: boolean; vhostDisabled: boolean; app: ServiceStatus | null }>(`/sites/${site.id}/status`);
  const [f, setF] = useState<SiteForm>({
    ...emptyForm(),
    domain: site.domain,
    type: site.type,
    docRoot: site.docRoot,
    phpVersion: site.phpVersion ?? '',
    appPort: String(site.appPort ?? 3000),
    appCommand: site.appCommand ?? '',
    proxyTarget: site.proxyTarget ?? '',
    forceHttps: site.forceHttps,
    webServer: site.webServer,
    nodeVersion: site.nodeVersion ?? '',
  });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteFiles, setDeleteFiles] = useState(false);
  const { run, busy } = useAction();
  const write = can('sites:write');

  const act = (key: string, fn: () => Promise<unknown>, msg: string) =>
    run(key, fn, msg).then((ok) => {
      if (ok) {
        onChanged();
        void status.reload();
      }
    });

  return (
    <Modal title={site.domain} onClose={onClose} wide>
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'general', label: 'General' },
          { id: 'config', label: 'Configuración' },
          ...(SITE_TYPE_INFO[site.type].runtime === 'php' ? [{ id: 'php' as const, label: 'PHP' }] : []),
          { id: 'logs', label: 'Registros' },
          ...(can('webserver:read') ? [{ id: 'nginx' as const, label: 'Nginx' }] : []),
        ]}
      />
      {tab === 'general' && (
        <div className="stack">
          {site.lastError && (
            <Alert level="error" title="Último error al aplicar la configuración">
              {site.lastError}
            </Alert>
          )}
          <dl className="kv">
            <dt>Estado</dt>
            <dd>
              <StatusBadge status={site.status} />
            </dd>
            <dt>Tipo</dt>
            <dd>{SITE_TYPE_INFO[site.type].label}</dd>
            <dt>Carpeta</dt>
            <dd className="mono">{site.rootPath}</dd>
            <dt>Document root</dt>
            <dd className="mono">
              {site.rootPath}/{site.docRoot}
            </dd>
            <dt>Usuario del sistema</dt>
            <dd className="mono">{site.systemUser}</dd>
            <dt>Alias</dt>
            <dd>{site.aliases.length ? site.aliases.join(', ') : '—'}</dd>
            <dt>SSL</dt>
            <dd>{site.sslEnabled ? <Badge tone="ok">Activo · expira {fmtDate(site.sslExpiresAt)}</Badge> : <Badge>Sin certificado</Badge>}</dd>
            {site.phpVersion && (
              <>
                <dt>PHP</dt>
                <dd>{site.phpVersion}</dd>
              </>
            )}
            {site.appCommand && (
              <>
                <dt>Aplicación</dt>
                <dd className="mono">
                  {site.appCommand} → 127.0.0.1:{site.appPort}
                </dd>
              </>
            )}
            {site.proxyTarget && (
              <>
                <dt>Proxy</dt>
                <dd className="mono">{site.proxyTarget}</dd>
              </>
            )}
            <dt>En el servidor</dt>
            <dd>
              {status.data ? (
                <span className="row">
                  <Badge tone={status.data.dirExists ? 'ok' : 'danger'}>carpeta</Badge>
                  <Badge tone={status.data.vhostActive ? 'ok' : status.data.vhostDisabled ? 'warn' : 'danger'}>vhost</Badge>
                  {status.data.app && <Badge tone={status.data.app.active === 'active' ? 'ok' : 'warn'}>app: {status.data.app.active}</Badge>}
                </span>
              ) : (
                '…'
              )}
            </dd>
            <dt>Creado</dt>
            <dd>{fmtDate(site.createdAt)}</dd>
          </dl>
          {write && (
            <div className="row">
              {site.enabled ? (
                <Button icon="stop" loading={busy === 'dis'} onClick={() => act('dis', () => api.post(`/sites/${site.id}/disable`), 'Sitio desactivado')}>
                  Desactivar
                </Button>
              ) : (
                <Button icon="play" loading={busy === 'en'} onClick={() => act('en', () => api.post(`/sites/${site.id}/enable`), 'Sitio activado')}>
                  Activar
                </Button>
              )}
              <Button icon="refresh" loading={busy === 're'} onClick={() => act('re', () => api.post(`/sites/${site.id}/reapply`), 'Configuración reaplicada')}>
                Reaplicar configuración
              </Button>
              <Link className="btn" to={`/files?site=${site.id}`}>
                Archivos
              </Link>
              {can('logs:read') && (
                <Link className="btn" to={`/logs?source=site:${site.slug}:access`}>
                  Logs
                </Link>
              )}
              <span style={{ flex: 1 }} />
              <Button variant="danger" icon="trash" onClick={() => setConfirmDelete(true)}>
                Eliminar
              </Button>
            </div>
          )}
        </div>
      )}
      {tab === 'config' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void act('save', () => api.patch(`/sites/${site.id}`, toPayload(f, false)), 'Configuración guardada y aplicada');
          }}
        >
          <SiteFields f={f} set={(p) => setF({ ...f, ...p })} creating={false} />
          <div className="form-actions">
            <Button type="submit" variant="primary" loading={busy === 'save'} disabled={!write}>
              Guardar y aplicar
            </Button>
          </div>
        </form>
      )}
      {tab === 'php' && (
        <PhpForm
          initial={site.phpSettings}
          busy={busy === 'php'}
          disabled={!write}
          onSave={(phpSettings) => void act('php', () => api.patch(`/sites/${site.id}`, { phpSettings }), 'Ajustes de PHP aplicados')}
        />
      )}
      {tab === 'logs' && <SiteLogs site={site} />}
      {tab === 'nginx' && (
        <div className="stack">
          <p className="muted small">Configuración generada por DOGPANEL (vista previa). El agente la valida con nginx -t antes de recargar y la revierte si falla.</p>
          {nginx.data ? <pre className="code-block">{nginx.data.config}</pre> : nginx.error ? <ErrorBox error={nginx.error} /> : <Loading />}
        </div>
      )}
      {confirmDelete && (
        <ConfirmDialog
          title="Eliminar sitio"
          danger
          typeToConfirm={site.domain}
          confirmLabel="Eliminar definitivamente"
          message={
            <span>
              Se eliminarán la configuración de Nginx, el servicio de aplicación / pool PHP, sus tareas cron y cuentas SFTP. Las bases de datos y los
              backups <strong>no</strong> se eliminan.
            </span>
          }
          onClose={() => setConfirmDelete(false)}
          onConfirm={async (typed) => {
            await api.del(`/sites/${site.id}`, { confirm: typed, deleteFiles });
            onChanged();
            onClose();
          }}
        >
          <Checkbox label={<span>Eliminar también los archivos del sitio ({site.rootPath})</span>} checked={deleteFiles} onChange={setDeleteFiles} />
        </ConfirmDialog>
      )}
    </Modal>
  );
}

export function SitesPage() {
  const { can } = useAuth();
  const q = useQuery<SiteDTO[]>('/sites');
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const site = q.data?.find((s) => s.id === selected);
  const rows = (q.data ?? []).filter((s) => !filter || s.domain.includes(filter.toLowerCase()));

  return (
    <div className="stack">
      <PageHead
        title="Sitios web"
        subtitle="Virtual hosts de Nginx, document roots, PHP-FPM y aplicaciones."
        actions={
          <>
            <Input placeholder="Buscar dominio…" value={filter} onChange={(e) => setFilter(e.target.value)} className="input--sm" style={{ width: 200 }} />
            {can('sites:write') && (
              <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
                Nuevo sitio
              </Button>
            )}
          </>
        }
      />
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      <Card flush>
        {!q.data ? (
          <Loading />
        ) : rows.length === 0 ? (
          <Empty icon="globe" title="No hay sitios">
            Cree su primer sitio con el botón «Nuevo sitio».
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Dominio</th>
                  <th>Tipo</th>
                  <th>Estado</th>
                  <th>SSL</th>
                  <th>Document root</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((s) => (
                  <tr key={s.id} className="clickable" onClick={() => setSelected(s.id)}>
                    <td>
                      <strong>{s.domain}</strong>
                      {s.aliases.length > 0 && <div className="small faint">+{s.aliases.length} alias</div>}
                    </td>
                    <td>{SITE_TYPE_INFO[s.type].label}</td>
                    <td>
                      <StatusBadge status={s.status} />
                    </td>
                    <td>{s.sslEnabled ? <Badge tone="ok">HTTPS</Badge> : <Badge>HTTP</Badge>}</td>
                    <td className="mono small">{s.docRoot}</td>
                    <td className="actions">
                      <Button size="sm" icon="eye" onClick={() => setSelected(s.id)}>
                        Ver
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {creating && <CreateSiteModal onClose={() => setCreating(false)} onCreated={() => void q.reload()} />}
      {site && <SiteDetail key={site.id + site.updatedAt} site={site} onClose={() => setSelected(null)} onChanged={() => void q.reload()} />}
    </div>
  );
}

// ───────────── Aplicaciones ─────────────

const GUIDES: Record<string, string> = {
  node: 'Suba el código a app/ (SFTP o Archivos), instale dependencias y use «Reiniciar». La app debe escuchar en 127.0.0.1:$PORT.',
  python: 'Cree un entorno virtual en app/venv e indique el comando (ej.: venv/bin/gunicorn -b 127.0.0.1:$PORT app:app → use el puerto configurado).',
  react: 'Compile localmente (npm run build) y suba el contenido de dist/ a public/. Las rutas del SPA redirigen a index.html.',
  php: 'Suba los archivos a public/. Cada sitio tiene su propio pool PHP-FPM con open_basedir.',
  laravel: 'Suba el proyecto a app/. El document root es app/public. Configure .env y ejecute las migraciones con una tarea cron puntual o por SSH.',
  wordpress: 'Use «Instalar WordPress» para descargar la última versión verificada por checksum, y cree una BD MariaDB para completar el asistente.',
};

function AppRow({ s }: { s: SiteDTO }) {
  const { can } = useAuth();
  const rt = SITE_TYPE_INFO[s.type].runtime;
  const [state, setState] = useState<ServiceStatus | null>(null);
  const { run, busy } = useAction();
  const openConsole = useInstallConsole();

  const control = (action: 'start' | 'stop' | 'restart' | 'status') =>
    run(action, async () => setState(await api.post<ServiceStatus>(`/sites/${s.id}/app/${action}`)), action === 'status' ? undefined : 'Acción ejecutada');

  return (
    <Card
      title={s.domain}
      icon="app"
      actions={
        <>
          <Badge tone="brand">{SITE_TYPE_INFO[s.type].label}</Badge>
          <StatusBadge status={s.status} />
        </>
      }
    >
      <p className="muted small" style={{ marginTop: 0 }}>
        {GUIDES[s.type] ?? 'Sitio servido directamente por Nginx.'}
      </p>
      {rt === 'process' && (
        <div className="stack" style={{ gap: 10 }}>
          <div className="mono small">
            {s.appCommand} → 127.0.0.1:{s.appPort}
          </div>
          {state && (
            <div className="row small">
              Servicio: <Badge tone={state.active === 'active' ? 'ok' : 'warn'}>{state.active}</Badge> <span className="faint">{state.sub}</span>
            </div>
          )}
          <div className="row">
            <Button size="sm" icon="eye" loading={busy === 'status'} onClick={() => void control('status')}>
              Estado
            </Button>
            {can('apps:control') && (
              <>
                <Button size="sm" icon="play" loading={busy === 'start'} onClick={() => void control('start')}>
                  Iniciar
                </Button>
                <Button size="sm" icon="restart" loading={busy === 'restart'} onClick={() => void control('restart')}>
                  Reiniciar
                </Button>
                <Button size="sm" icon="stop" loading={busy === 'stop'} onClick={() => void control('stop')}>
                  Detener
                </Button>
                <Button
                  size="sm"
                  icon="download"
                  loading={busy === 'deps'}
                  title={s.type === 'node' ? 'npm install en app/' : 'pip install -r requirements.txt en app/venv'}
                  onClick={() =>
                    void run('deps', async () => {
                      const { taskId } = await api.post<{ taskId: string }>(`/sites/${s.id}/dependencies`);
                      openConsole(taskId);
                      const t = await waitForTask(taskId);
                      if (t.status === 'failed') throw new Error(t.error ?? 'Falló la instalación');
                    }, 'Dependencias instaladas; reinicie la aplicación')
                  }
                >
                  Instalar dependencias
                </Button>
              </>
            )}
            <Link className="btn btn--sm" to={can('logs:read') ? `/logs?source=site:${s.slug}:app` : `/files?site=${s.id}`}>
              {can('logs:read') ? 'Log de la app' : 'Archivos (app/ y logs/app.log)'}
            </Link>
          </div>
        </div>
      )}
      {s.type === 'wordpress' && can('sites:write') && (
        <Button
          size="sm"
          icon="download"
          loading={busy === 'wp'}
          onClick={() =>
            void run('wp', async () => {
              const { taskId } = await api.post<{ taskId: string }>(`/sites/${s.id}/wordpress`);
              openConsole(taskId);
              const t = await waitForTask(taskId);
              if (t.status === 'failed') throw new Error(t.error ?? 'Falló la instalación');
            }, 'WordPress instalado en public/')
          }
        >
          Instalar WordPress
        </Button>
      )}
    </Card>
  );
}

export function AppsPage() {
  const q = useQuery<SiteDTO[]>('/sites');
  const apps = (q.data ?? []).filter((s) => s.type !== 'static' && s.type !== 'proxy');
  return (
    <div className="stack">
      <PageHead title="Aplicaciones" subtitle="Node.js, Python, PHP, Laravel, WordPress y React. Cada aplicación se ejecuta con el usuario aislado de su sitio." />
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      {!q.data ? (
        <Loading />
      ) : apps.length === 0 ? (
        <Card>
          <Empty icon="app" title="No hay aplicaciones">
            Cree un sitio de tipo Node.js, Python, PHP, Laravel, WordPress o React en <Link to="/sites">Sitios web</Link>.
          </Empty>
        </Card>
      ) : (
        <div className="grid grid--2">
          {apps.map((s) => (
            <AppRow key={s.id} s={s} />
          ))}
        </div>
      )}
    </div>
  );
}
