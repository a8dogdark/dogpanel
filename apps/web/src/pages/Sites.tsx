import { OwnerSelect } from './Domains';
import { useInstallConsole } from '../components/InstallConsole';
import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { SITE_TYPE_INFO, type ServiceStatus, type SiteDTO, type SiteOptionsDTO, type SiteType, type VersionsDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { PhpSitePanel } from './Php';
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
  appDir: string;
  proxyTarget: string;
  forceHttps: boolean;
  webServer: 'nginx' | 'apache';
  nodeVersion: string;
  dotnetVersion: string;
}

export const emptyForm = (): SiteForm => ({
  domain: '',
  type: 'static',
  docRoot: '',
  phpVersion: '',
  appPort: '3000',
  appCommand: 'node server.js',
  appDir: '',
  proxyTarget: 'http://127.0.0.1:8080',
  forceHttps: true,
  webServer: 'nginx',
  nodeVersion: '',
  dotnetVersion: '',
});

export const DOMAIN_KIND: Record<SiteDTO['kind'], string> = { domain: 'Dominio', subdomain: 'Subdominio' };

const usesWebServer = (type: SiteType) => ['php', 'static'].includes(SITE_TYPE_INFO[type].runtime);

export function toPayload(f: SiteForm, includeDomain: boolean) {
  const rt = SITE_TYPE_INFO[f.type].runtime;
  return {
    ...(includeDomain ? { domain: f.domain.trim().toLowerCase(), type: f.type } : {}),
    docRoot: f.docRoot.trim() || undefined,
    phpVersion: rt === 'php' ? f.phpVersion || null : undefined,
    appPort: rt === 'process' ? Number(f.appPort) : undefined,
    appCommand: rt === 'process' ? f.appCommand.trim() : undefined,
    appDir: rt === 'process' ? f.appDir.trim() || undefined : undefined,
    proxyTarget: rt === 'proxy' ? f.proxyTarget.trim() : undefined,
    forceHttps: f.forceHttps,
    webServer: usesWebServer(f.type) ? f.webServer : undefined,
    nodeVersion: f.type === 'node' ? f.nodeVersion || null : undefined,
    dotnetVersion: f.type === 'aspnet' ? f.dotnetVersion || undefined : undefined,
  };
}

/** Base de datos y certificado que se pueden pedir junto al sitio nuevo. */
export interface Extras {
  engine: '' | 'mariadb' | 'postgresql';
  dbName: string;
  ssl: boolean;
}
export const noExtras: Extras = { engine: '', dbName: '', ssl: false };

/** El sitio ya existe: si un extra falla se avisa, sin deshacerlo. */
export async function requestExtras(x: Extras, siteId: string, toast: ReturnType<typeof useToast>) {
  if (x.engine) {
    await api
      .post('/databases', { engine: x.engine, name: x.dbName.trim(), siteId })
      .then(() => toast.success('Base de datos creada. Cree su usuario en «Bases de datos».'))
      .catch((e: unknown) => toast.error(new Error(`El sitio se creó, pero la base de datos no: ${errorMessage(e)}`)));
  }
  if (x.ssl) {
    await api
      .post(`/ssl/${siteId}/issue`, {})
      .then(() => toast.success('Certificado solicitado: siga el resultado en «Actividad reciente».'))
      .catch((e: unknown) => toast.error(new Error(`El sitio se creó, pero no se pudo pedir el certificado: ${errorMessage(e)}`)));
  }
}

export function ExtraFields({ options, x, set }: { options: SiteOptionsDTO; x: Extras; set: (p: Partial<Extras>) => void }) {
  const { can } = useAuth();
  return (
    <>
      {options.databases.length > 0 && can('databases:write') && (
        <div className="form-grid">
          <Field label="Base de datos">
            {(id) => (
              <Select id={id} value={x.engine} onChange={(e) => set({ engine: e.target.value as Extras['engine'] })}>
                <option value="">Sin base de datos</option>
                {options.databases.map((e) => (
                  <option key={e} value={e}>
                    {e === 'mariadb' ? 'MariaDB / MySQL' : 'PostgreSQL'}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          {x.engine && (
            <Field label="Nombre de la base de datos" hint="Minúsculas, números y _. A los clientes se les antepone su prefijo.">
              {(id) => <Input id={id} value={x.dbName} onChange={(e) => set({ dbName: e.target.value })} pattern="[a-z0-9_]{1,23}" required />}
            </Field>
          )}
        </div>
      )}
      {options.ssl && can('ssl:write') && (
        <div className="field">
          <Checkbox label="Pedir certificado SSL (el dominio ya debe apuntar a este servidor)" checked={x.ssl} onChange={(ssl) => set({ ssl })} />
        </div>
      )}
    </>
  );
}

/** Opciones para un sitio nuevo del usuario indicado (el cliente siempre recibe las suyas). */
export function useSiteOptions(accountId: string | null | undefined) {
  const { me } = useAuth();
  const client = me?.user.role === 'client';
  const url = client ? '/sites/options' : accountId ? `/sites/options?accountId=${accountId}` : null;
  const q = useQuery<SiteOptionsDTO>(url);
  // Al cambiar de propietario no se muestran las opciones del anterior.
  return url && !q.loading ? q.data : undefined;
}

export function SiteFields({ f, set, creating, options, withDomain = true }: { f: SiteForm; set: (p: Partial<SiteForm>) => void; creating: boolean; options?: SiteOptionsDTO; withDomain?: boolean }) {
  const { me } = useAuth();
  const rt = SITE_TYPE_INFO[f.type].runtime;
  // Los proxies inversos son del personal; el puerto de una aplicación de cliente lo asigna el servidor.
  const client = me?.user.role === 'client';
  const installed = useQuery<VersionsDTO>(creating ? null : '/versions');
  // Al crear, solo lo que permite el plan del propietario; al editar, lo instalado.
  const versions = { data: creating ? options : installed.data };
  const types = options?.types ?? [];
  const first = types[0];
  const unavailable = creating && first !== undefined && !types.includes(f.type);
  useEffect(() => {
    if (unavailable) set({ type: types.includes('php') ? 'php' : first });
  }, [unavailable]);
  return (
    <>
      {creating && (
        <div className="form-grid">
          {withDomain && (
            <Field label="Dominio" hint="Ej.: misitio.com (sin http:// ni www.)">
              {(id) => <Input id={id} value={f.domain} onChange={(e) => set({ domain: e.target.value })} required placeholder="ejemplo.com" autoFocus />}
            </Field>
          )}
          <Field label="Tecnología" hint={options ? 'Según su plan y lo instalado en el servidor.' : 'Elija primero el usuario propietario.'}>
            {(id) => (
              <Select id={id} value={f.type} onChange={(e) => {
                const type = e.target.value as SiteType;
                set({ type, appCommand: type === 'aspnet' ? 'dotnet MiApp.dll' : 'node server.js' });
              }}>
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
      {f.type === 'python' && creating && (
        <Field label="Versión de Python">
          {(id) => (
            <Select id={id} value={options?.python ?? ''} onChange={() => {}}>
              <option value={options?.python ?? ''}>Python {options?.python} (del sistema)</option>
            </Select>
          )}
        </Field>
      )}
      {rt === 'process' && (
        <div className="form-grid">
          {!client && (
            <Field label="Puerto interno" hint={f.type === 'aspnet' ? 'El panel configura ASP.NET para escuchar en 127.0.0.1 en este puerto.' : 'La aplicación debe escuchar en 127.0.0.1 en este puerto (variable PORT).'}>
              {(id) => <Input id={id} type="number" min={1024} max={65535} value={f.appPort} onChange={(e) => set({ appPort: e.target.value })} />}
            </Field>
          )}
          <Field label="Carpeta de la aplicación" hint="El nombre que quiera (sin espacios). Créela en «Archivos» y suba ahí el código.">
            {(id) => <Input id={id} value={f.appDir} onChange={(e) => set({ appDir: e.target.value })} className="mono" placeholder="mi-proyecto" required />}
          </Field>
          <Field label="Comando de inicio" hint={f.type === 'aspnet' ? 'DLL publicada, subida a la carpeta de la aplicación. Ej.: dotnet MiApp.dll' : 'Se ejecuta en la carpeta de la aplicación como usuario del sitio. Ej.: npm start, gunicorn app:app'}>
            {(id) => <Input id={id} value={f.appCommand} onChange={(e) => set({ appCommand: e.target.value })} className="mono" />}
          </Field>
        </div>
      )}
      {rt === 'proxy' && (
        <Field label="Destino del proxy" hint="Ej.: http://127.0.0.1:8080">
          {(id) => <Input id={id} value={f.proxyTarget} onChange={(e) => set({ proxyTarget: e.target.value })} className="mono" />}
        </Field>
      )}
      {f.type === 'aspnet' && (
        <Field label="Versión de .NET" hint="La misma para la que se publicó la aplicación.">
          {(id) => (
            <Select id={id} value={f.dotnetVersion} onChange={(e) => set({ dotnetVersion: e.target.value })} required>
              <option value="">Elija una versión instalada</option>
              {versions.data?.dotnet.map((v) => (
                <option key={v} value={v}>
                  .NET {v}
                </option>
              ))}
            </Select>
          )}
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
      {(creating || (usesWebServer(f.type) && versions.data?.apache)) && (
        <Field label="Servidor web" hint={usesWebServer(f.type) ? 'Apache atiende detrás de Nginx y admite archivos .htaccess.' : 'Las aplicaciones se publican a través de Nginx.'}>
          {(id) => (
            <Select id={id} value={usesWebServer(f.type) ? f.webServer : 'nginx'} onChange={(e) => set({ webServer: e.target.value as 'nginx' | 'apache' })}>
              <option value="nginx">Nginx</option>
              {usesWebServer(f.type) && versions.data?.apache && <option value="apache">Apache</option>}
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
  const { me } = useAuth();
  const staff = me?.user.role !== 'client';
  const [accountId, setAccountId] = useState('');
  const options = useSiteOptions(accountId);
  const [x, setX] = useState(noExtras);
  const owners = useQuery<unknown[]>(staff ? '/domains/owners' : null);
  const noUsers = staff && owners.data?.length === 0;
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const site = await api.post<SiteDTO>('/sites', { ...toPayload(f, true), ...(staff ? { accountId } : {}) });
      toast.success(`Sitio ${f.domain} creado`);
      await requestExtras(x, site.id, toast);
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
        {staff && <OwnerSelect value={accountId} onChange={setAccountId} />}
        {noUsers && <Alert level="warning">No hay usuarios. Primero debe crear un usuario en «Clientes»: todo sitio necesita un propietario.</Alert>}
        <SiteFields f={f} set={(p) => setF((cur) => ({ ...cur, ...p }))} creating options={options} />
        {options && <ExtraFields options={options} x={x} set={(p) => setX((cur) => ({ ...cur, ...p }))} />}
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
          <Button type="submit" variant="primary" loading={busy} disabled={noUsers || !options}>
            Crear sitio
          </Button>
        </div>
      </form>
    </Modal>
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
    appDir: site.appDir,
    proxyTarget: site.proxyTarget ?? '',
    forceHttps: site.forceHttps,
    webServer: site.webServer,
    nodeVersion: site.nodeVersion ?? '',
    dotnetVersion: site.dotnetVersion ?? '',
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
            <dt>Clase de dominio</dt>
            <dd>{DOMAIN_KIND[site.kind]}</dd>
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
            {site.dotnetVersion && (
              <>
                <dt>.NET</dt>
                <dd>{site.dotnetVersion}</dd>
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
      {tab === 'php' && <PhpSitePanel siteId={site.id} onChanged={onChanged} />}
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
  const { allow } = useAuth();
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
            {allow('domains.create') && (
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
                  <th>Clase</th>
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
                    <td>
                      <Badge tone={s.kind === 'domain' ? 'brand' : 'info'}>{DOMAIN_KIND[s.kind]}</Badge>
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
      {site && <SiteDetail key={site.id} site={site} onClose={() => setSelected(null)} onChanged={() => void q.reload()} />}
    </div>
  );
}

// ───────────── Aplicaciones ─────────────

const GUIDES: Record<string, string> = {
  node: 'Cree la carpeta de la aplicación y suba ahí el código (SFTP o Archivos), instale dependencias y use «Reiniciar». La app debe escuchar en 127.0.0.1:$PORT.',
  python: 'Cree un entorno virtual en la carpeta venv de su aplicación («Instalar dependencias» lo hace) e indique el comando (ej.: venv/bin/gunicorn -b 127.0.0.1:$PORT app:app → use el puerto configurado).',
  aspnet: 'Publique con «dotnet publish -c Release», suba el resultado a la carpeta de la aplicación (SFTP o Archivos) y use «Reiniciar».',
  react: 'Suba el proyecto a una carpeta propia y use «Compilar y publicar»: el resultado (dist/ o build/) se copia a public_html/.',
  php: 'Suba los archivos a la carpeta pública del dominio. Cada sitio tiene su propio pool PHP-FPM con open_basedir.',
  laravel: 'Suba el proyecto a public_html/. El document root es public_html/public (app/public en los sitios anteriores). Configure .env y ejecute las migraciones con una tarea cron puntual o por SSH.',
  wordpress: 'Instale WordPress desde el Instalador de aplicaciones: crea la base de datos y el usuario administrador.',
};

/** Compila un proyecto de la carpeta indicada y copia el resultado a la carpeta pública. */
function PublishProject({ s }: { s: SiteDTO }) {
  const [project, setProject] = useState('');
  const { run, busy } = useAction();
  const openConsole = useInstallConsole();
  return (
    <form
      className="row"
      onSubmit={(e) => {
        e.preventDefault();
        void run(
          'publish',
          async () => {
            const { taskId } = await api.post<{ taskId: string }>(`/sites/${s.id}/publish`, { dir: project.trim().replace(/^\/+|\/+$/g, '') });
            openConsole(taskId);
            const t = await waitForTask(taskId);
            if (t.status === 'failed') throw new Error(t.error ?? 'Falló la compilación');
          },
          'Proyecto publicado en la carpeta pública',
        );
      }}
    >
      <span className="mono small">/</span>
      <Input aria-label="Carpeta del proyecto" value={project} onChange={(e) => setProject(e.target.value)} placeholder="mi-proyecto" required className="input--sm" style={{ width: 200 }} />
      <Button size="sm" type="submit" icon="upload" loading={busy === 'publish'}>
        Compilar y publicar
      </Button>
    </form>
  );
}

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
                {s.type !== 'aspnet' && (
                  <Button
                    size="sm"
                    icon="download"
                    loading={busy === 'deps'}
                    title={s.type === 'node' ? `npm install en ${s.appDir}/` : `pip install -r requirements.txt en ${s.appDir}/venv`}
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
                )}
              </>
            )}
            <Link className="btn btn--sm" to={can('logs:read') ? `/logs?source=site:${s.slug}:app` : `/files?site=${s.id}`}>
              {can('logs:read') ? 'Log de la app' : `Archivos (${s.appDir}/ y logs/app.log)`}
            </Link>
          </div>
        </div>
      )}
      {(s.type === 'react' || s.type === 'static') && can('apps:control') && <PublishProject s={s} />}
      {s.type === 'wordpress' && can('sites:write') && (
        <Link className="btn btn--sm" to="/installer">
          Ir al instalador de aplicaciones
        </Link>
      )}
    </Card>
  );
}

export function AppsPage() {
  const q = useQuery<SiteDTO[]>('/sites');
  // Los dominios estáticos también salen: desde aquí se compila y publica un proyecto.
  const apps = (q.data ?? []).filter((s) => s.type !== 'proxy');
  return (
    <div className="stack">
      <PageHead title="Aplicaciones" subtitle="Node.js, Python, ASP.NET, PHP, Laravel, WordPress y React. Cada aplicación se ejecuta con el usuario aislado de su sitio." />
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      {!q.data ? (
        <Loading />
      ) : apps.length === 0 ? (
        <Card>
          <Empty icon="app" title="No hay aplicaciones">
            Cree un sitio de tipo Node.js, Python, ASP.NET, PHP, Laravel, WordPress o React en <Link to="/sites">Sitios web</Link>.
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
