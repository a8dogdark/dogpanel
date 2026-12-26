import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { phpSupported, type AppCardDTO, type AppInstallDTO, type DatabaseDTO, type SiteDTO } from '@dogpanel/shared';
import { useInstallConsole } from '../components/InstallConsole';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, Select, useAction, useToast } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery, waitForTask } from '../lib/hooks';

const phpRange = (v: { minPhp: string; belowPhp: string | null }) => `PHP ${v.minPhp}${v.belowPhp ? ` a anterior a ${v.belowPhp}` : ' o superior'}`;

function generatePassword(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789-_.!@#%+';
  return [...crypto.getRandomValues(new Uint32Array(20))].map((n) => chars[n % chars.length]).join('');
}

function InstallModal({ app, onClose, onStarted }: { app: AppCardDTO; onClose: () => void; onStarted: () => void }) {
  const databases = useQuery<DatabaseDTO[]>('/databases');
  const [siteId, setSiteId] = useState(app.sites[0]?.id ?? '');
  const [version, setVersion] = useState(app.versions[0]?.version ?? '');
  const [f, setF] = useState({ path: '', title: '', adminUser: '', adminPassword: '', adminEmail: '', databaseId: '' });
  const [show, setShow] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const openConsole = useInstallConsole();
  const toast = useToast();
  const site = app.sites.find((s) => s.id === siteId);
  const chosen = app.versions.find((v) => v.version === version);
  const wrongPhp = site?.phpVersion && chosen && !phpSupported(site.phpVersion, chosen);
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const { taskId } = await api.post<{ taskId: string }>('/apps/installs', { siteId, app: app.id, version, ...f, path: f.path.trim().replace(/^\/+|\/+$/g, ''), databaseId: f.databaseId || null });
      openConsole(taskId);
      onStarted();
      onClose();
      const t = await waitForTask(taskId);
      if (t.status === 'failed') toast.error(`${app.name}: ${t.error ?? 'falló la instalación'}`);
      else toast.success(`${app.name} instalado`);
      onStarted();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Instalar ${app.name}`} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Dominio o subdominio" hint={site?.phpVersion ? `Usa PHP ${site.phpVersion}` : 'Usa la versión de PHP del sistema'}>
          {(id) => (
            <Select id={id} value={siteId} onChange={(e) => setSiteId(e.target.value)}>
              {app.sites.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.domain}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Carpeta de instalación" hint={`Vacía = la raíz: ${site?.sslEnabled ? 'https' : 'http'}://${site?.domain ?? ''}/${f.path}`}>
          {(id) => <Input id={id} value={f.path} onChange={(e) => set({ path: e.target.value.toLowerCase() })} placeholder="(raíz del dominio)" />}
        </Field>
        <Field label="Versión" hint={chosen ? phpRange(chosen) : undefined}>
          {(id) => (
            <Select id={id} value={version} onChange={(e) => setVersion(e.target.value)}>
              {app.versions.map((v) => (
                <option key={v.version} value={v.version}>
                  {v.version}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {wrongPhp && <Alert level="warning">Esta versión necesita {phpRange(chosen)}; cambie la versión de PHP del dominio.</Alert>}
        <Field label="Nombre del sitio">{(id) => <Input id={id} value={f.title} onChange={(e) => set({ title: e.target.value })} required maxLength={100} />}</Field>
        <div className="form-grid">
          <Field label="Usuario administrador" hint="De la aplicación, no del panel">
            {(id) => <Input id={id} value={f.adminUser} onChange={(e) => set({ adminUser: e.target.value })} required minLength={3} maxLength={40} autoComplete="off" />}
          </Field>
          <Field label="Correo del administrador">{(id) => <Input id={id} type="email" value={f.adminEmail} onChange={(e) => set({ adminEmail: e.target.value })} required />}</Field>
        </div>
        <Field label="Contraseña del administrador" hint="Mínimo 12 caracteres, sin espacios. El panel no la guarda: anótela.">
          {(id) => <Input id={id} type={show ? 'text' : 'password'} value={f.adminPassword} onChange={(e) => set({ adminPassword: e.target.value })} required minLength={12} maxLength={72} autoComplete="new-password" className="mono" />}
        </Field>
        <div className="row">
          <Button size="sm" onClick={() => (set({ adminPassword: generatePassword() }), setShow(true))}>
            Generar
          </Button>
          <Checkbox label="Mostrar" checked={show} onChange={setShow} />
        </div>
        {app.database && <Field label="Base de datos (MariaDB)" hint="Una base existente debe estar vacía; se crea un usuario propio para la aplicación.">
          {(id) => (
            <Select id={id} value={f.databaseId} onChange={(e) => set({ databaseId: e.target.value })}>
              <option value="">Crear una base nueva</option>
              {databases.data
                ?.filter((d) => d.engine === 'mariadb')
                .map((d) => (
                  <option key={d.id} value={d.id}>
                    Usar {d.name}
                  </option>
                ))}
            </Select>
          )}
        </Field>}
        {!app.database && <p className="small muted">{app.name} no usa base de datos: el contenido se guarda en archivos.</p>}
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!site || !version}>
            Instalar
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function AppTile({ app, write, admin, onInstall, reload }: { app: AppCardDTO; write: boolean; admin: boolean; onInstall: () => void; reload: () => Promise<void> }) {
  const { run, busy } = useAction();
  const patch = (body: Record<string, unknown>) => void run('cat', () => api.patch(`/apps/catalog/${app.id}`, body), 'Catálogo actualizado').then(reload);
  return (
    <article className="app-card">
      <div className="row">
        <span className="app-card__mark" style={{ background: app.color }} aria-hidden="true">
          {app.mark}
        </span>
        <div>
          <strong>{app.name}</strong>
          <div className="small muted">{app.versions[0] ? `Versión ${app.versions[0].version}` : 'Versiones no disponibles'}</div>
        </div>
        <span style={{ flex: 1 }} />
        {app.recommended && <Badge tone="info">Recomendada</Badge>}
        {!app.enabled && <Badge tone="warn">Deshabilitada</Badge>}
      </div>
      <p className="muted small">{app.description}</p>
      {app.unavailable && <Alert level="warning">{app.unavailable}</Alert>}
      <p className="small">
        <strong>Requisitos:</strong> {app.versions[0] ? phpRange(app.versions[0]) : '—'}, {app.database ? 'MariaDB' : 'sin base de datos'}, {app.minMemoryMb} MB de memoria PHP, unos {app.diskMb} MB de disco y las extensiones{' '}
        {app.extensions.join(', ')}.
      </p>
      {!app.updatable && <p className="small faint">Se actualiza con el método propio de {app.name}, no desde el panel.</p>}
      <p className="small muted">
        Dominios compatibles: {app.sites.filter((s) => !s.phpVersion || (app.versions[0] && phpSupported(s.phpVersion, app.versions[0]))).map((s) => s.domain).join(', ') || 'ninguno con PHP compatible'}
      </p>
      {app.versions.length > 1 && <p className="small faint">Otras versiones: {app.versions.slice(1).map((v) => v.version).join(', ')}</p>}
      {admin && (
        <div className="stack" style={{ gap: 6 }}>
          <Checkbox label="Disponible para los clientes" checked={app.enabled} onChange={(v) => patch({ enabled: v })} />
          <Checkbox label="Recomendada" checked={app.recommended} onChange={(v) => patch({ recommended: v })} />
          <label className="row small">
            Memoria PHP mínima
            <Select value={app.minMemoryMb} onChange={(e) => patch({ minMemoryMb: Number(e.target.value) })} style={{ width: 120 }} disabled={busy === 'cat'}>
              {[...new Set([128, 256, 512, 1024, app.minMemoryMb])].sort((a, b) => a - b).map((n) => (
                <option key={n} value={n}>
                  {n} MB
                </option>
              ))}
            </Select>
          </label>
          {app.checkedAt && <span className="small faint">Catálogo consultado: {fmtDate(app.checkedAt)}</span>}
        </div>
      )}
      <div className="row">
        {write && (
          <Button variant="primary" icon="download" disabled={!app.sites.length || !app.versions.length || !app.enabled || Boolean(app.unavailable)} onClick={onInstall}>
            Instalar
          </Button>
        )}
        <a className="btn" href={app.homepage} target="_blank" rel="noreferrer">
          Sitio oficial
        </a>
      </div>
    </article>
  );
}

interface Status {
  present: boolean;
  version: string | null;
  modified: string[];
  modifiedCount: number;
  updateAvailable: string | null;
}

function InstalledRow({ i, write, reload }: { i: AppInstallDTO; write: boolean; reload: () => Promise<void> }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [updating, setUpdating] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [backup, setBackup] = useState(true);
  const [overwrite, setOverwrite] = useState(false);
  const [deleteFiles, setDeleteFiles] = useState(false);
  const [deleteDatabase, setDeleteDatabase] = useState(false);
  const { run, busy } = useAction();
  const openConsole = useInstallConsole();
  const target = status ? status.updateAvailable : i.updateAvailable;

  return (
    <tr>
      <td>
        <strong>{i.appName}</strong>
        <div className="small muted">{i.title}</div>
      </td>
      <td>
        <a href={i.url} target="_blank" rel="noreferrer">
          {i.url}
        </a>
        <div className="small">
          <a href={i.adminUrl} target="_blank" rel="noreferrer">
            Administración
          </a>
        </div>
        {i.error && <div className="small field__error">{i.error}</div>}
      </td>
      <td>
        {status?.version ?? i.version}
        {target && (
          <div>
            <Badge tone="warn">Disponible {target}</Badge>
          </div>
        )}
        {status && !status.present && (
          <div>
            <Badge tone="danger">No está en su carpeta</Badge>
          </div>
        )}
        {status && status.modifiedCount > 0 && <div className="small muted">{status.modifiedCount} archivo(s) originales modificados</div>}
      </td>
      <td>{i.status === 'installed' ? <Badge tone="ok">Instalada</Badge> : <Badge tone="info">{i.status === 'installing' ? 'Instalando' : i.status === 'updating' ? 'Actualizando' : 'Fallida'}</Badge>}</td>
      <td className="actions">
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <Button size="sm" icon="refresh" loading={busy === 'st'} onClick={() => void run('st', async () => setStatus(await api.get<Status>(`/apps/installs/${i.id}/status`)))}>
            Comprobar
          </Button>
          {write && target && i.status === 'installed' && (
            <Button size="sm" variant="primary" loading={busy === 'up'} onClick={() => setUpdating(true)}>
              Actualizar
            </Button>
          )}
          {write && (
            <Button size="sm" variant="ghost" icon="trash" onClick={() => setRemoving(true)}>
              Desinstalar
            </Button>
          )}
        </div>
        {updating && target && (
          <ConfirmDialog
            title={`Actualizar ${i.appName} a ${target}`}
            confirmLabel="Actualizar"
            message="Se sustituyen los archivos originales de la aplicación. La configuración y los contenidos subidos se conservan."
            onClose={() => setUpdating(false)}
            onConfirm={async () => {
              const { taskId } = await api.post<{ taskId: string }>(`/apps/installs/${i.id}/update`, { version: target, backup, overwriteModified: overwrite });
              openConsole(taskId);
              void waitForTask(taskId).then(reload);
              await reload();
            }}
          >
            <Checkbox label="Crear antes una copia de seguridad de los archivos y la base de datos (recomendado)" checked={backup} onChange={setBackup} />
            <Checkbox label="Sobrescribir archivos originales que yo haya modificado" checked={overwrite} onChange={setOverwrite} />
          </ConfirmDialog>
        )}
        {removing && (
          <ConfirmDialog
            title={`Desinstalar ${i.appName}`}
            danger
            typeToConfirm={i.siteDomain}
            confirmLabel="Desinstalar"
            message="Elija qué se elimina. Lo que no marque se conserva en el servidor."
            onClose={() => setRemoving(false)}
            onConfirm={async (typed) => {
              await api.del(`/apps/installs/${i.id}`, { confirm: typed, deleteFiles, deleteDatabase });
              await reload();
            }}
          >
            <Checkbox label={`Eliminar los archivos (${i.path ? `carpeta /${i.path}` : 'todo el contenido de la carpeta pública del dominio'})`} checked={deleteFiles} onChange={setDeleteFiles} />
            {i.databaseName && <Checkbox label={`Eliminar la base de datos ${i.databaseName} y su usuario`} checked={deleteDatabase} onChange={setDeleteDatabase} />}
            {!deleteFiles && <Alert level="warning">Si conserva los archivos, se quitan las reglas de Nginx propias de la aplicación: puede dejar de funcionar.</Alert>}
          </ConfirmDialog>
        )}
      </td>
    </tr>
  );
}

export function InstallerPage() {
  const { can } = useAuth();
  const apps = useQuery<AppCardDTO[]>('/apps');
  const installs = useQuery<AppInstallDTO[]>('/apps/installs', { interval: 15_000 });
  const sites = useQuery<SiteDTO[]>('/sites');
  const [installing, setInstalling] = useState<string | null>(null);
  const { run, busy } = useAction();
  const write = can('sites:write');
  const admin = can('software:write');
  const app = apps.data?.find((a) => a.id === installing);
  const reload = async () => void (await Promise.all([apps.reload(), installs.reload()]));

  return (
    <div className="stack">
      <PageHead
        title="Instalador de aplicaciones"
        subtitle="Se descargan de su fuente oficial, se verifica su integridad y se instalan con el usuario aislado del dominio."
        actions={
          admin && (
            <Button icon="refresh" loading={busy === 'refresh'} onClick={() => void run('refresh', async () => {
              const r = await api.post<{ failed: string[] }>('/apps/catalog/refresh');
              if (r.failed.length) throw new Error(r.failed.join('; '));
              await apps.reload();
            }, 'Catálogo actualizado')}>
              Actualizar catálogo
            </Button>
          )
        }
      />
      {sites.data && !sites.data.length && (
        <Alert level="info">
          Primero necesita un dominio con PHP. Créelo en <Link to="/domains">Dominios</Link>.
        </Alert>
      )}
      {apps.error && <ErrorBox error={apps.error} onRetry={apps.reload} />}
      {!apps.data ? (
        !apps.error && <Loading />
      ) : apps.data.length === 0 ? (
        <Card>
          <Empty icon="app" title="Su plan no incluye aplicaciones" />
        </Card>
      ) : (
        <div className="plans-grid">
          {apps.data.map((a) => (
            <AppTile key={a.id} app={a} write={write} admin={admin} reload={apps.reload} onInstall={() => setInstalling(a.id)} />
          ))}
        </div>
      )}
      <Card title="Aplicaciones instaladas" icon="app" flush>
        {installs.error && <ErrorBox error={installs.error} onRetry={installs.reload} />}
        {!installs.data ? (
          !installs.error && <Loading />
        ) : installs.data.length === 0 ? (
          <Empty icon="app" title="Todavía no hay aplicaciones instaladas" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Aplicación</th>
                  <th>Dirección</th>
                  <th>Versión</th>
                  <th>Estado</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {installs.data.map((i) => (
                  <InstalledRow key={i.id} i={i} write={write} reload={reload} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {app && <InstallModal app={app} onClose={() => setInstalling(null)} onStarted={() => void installs.reload()} />}
    </div>
  );
}
