import { useState, type FormEvent } from 'react';
import type { DatabaseDTO, DbUserDTO, ServiceStatus, SiteDTO, SoftwareState, VersionsDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery, waitForTask } from '../lib/hooks';
import {
  SoftwareBadge,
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
  SecretReveal,
  Select,
  Tabs,
  useAction,
  useToast,
} from '../components/ui';

type Engine = 'mariadb' | 'postgresql';
interface EngineStatus {
  installed: boolean;
  state: SoftwareState;
  detail: string | null;
  version: string | null;
  service: ServiceStatus | null;
}

const ENGINE_LABEL: Record<Engine, string> = { mariadb: 'MariaDB / MySQL', postgresql: 'PostgreSQL' };

function CreateDbModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const sites = useQuery<SiteDTO[]>('/sites');
  const [engine, setEngine] = useState<Engine>('mariadb');
  const [name, setName] = useState('');
  const [siteId, setSiteId] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api.post('/databases', { engine, name, siteId: siteId || null });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Nueva base de datos" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Motor">
          {(id) => (
            <Select id={id} value={engine} onChange={(e) => setEngine(e.target.value as Engine)}>
              <option value="mariadb">MariaDB / MySQL</option>
              <option value="postgresql">PostgreSQL</option>
            </Select>
          )}
        </Field>
        <Field label="Nombre" hint="Minúsculas, números y _ ; empieza con letra; máx. 32.">
          {(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value.toLowerCase())} pattern="[a-z][a-z0-9_]{0,31}" required className="mono" />}
        </Field>
        <Field label="Sitio asociado (opcional)" hint="Las BD asociadas se incluyen en los backups programados del sitio.">
          {(id) => (
            <Select id={id} value={siteId} onChange={(e) => setSiteId(e.target.value)}>
              <option value="">— Ninguno —</option>
              {sites.data?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.domain}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy}>
            Crear
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function CreateUserModal({ onClose, onDone }: { onClose: () => void; onDone: (pw: string | null) => void }) {
  const [engine, setEngine] = useState<Engine>('mariadb');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [generate, setGenerate] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const r = await api.post<{ generatedPassword: string | null }>('/databases/users', {
        engine,
        username,
        ...(generate ? { generate: true } : { password }),
      });
      onDone(r.generatedPassword);
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Nuevo usuario de base de datos" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Motor">
          {(id) => (
            <Select id={id} value={engine} onChange={(e) => setEngine(e.target.value as Engine)}>
              <option value="mariadb">MariaDB / MySQL</option>
              <option value="postgresql">PostgreSQL</option>
            </Select>
          )}
        </Field>
        <Field label="Usuario">
          {(id) => <Input id={id} value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} pattern="[a-z][a-z0-9_]{0,31}" required className="mono" />}
        </Field>
        <div className="field">
          <Checkbox label="Generar contraseña segura automáticamente" checked={generate} onChange={setGenerate} />
        </div>
        {!generate && (
          <Field label="Contraseña" hint="Mínimo 12 caracteres; sin comillas, espacios ni barras invertidas.">
            {(id) => <Input id={id} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={12} />}
          </Field>
        )}
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy}>
            Crear usuario
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function GrantModal({ db, users, onClose, onDone }: { db: DatabaseDTO; users: DbUserDTO[]; onClose: () => void; onDone: () => void }) {
  const candidates = users.filter((u) => u.engine === db.engine);
  const [userId, setUserId] = useState(candidates[0]?.id ?? '');
  const [privileges, setPrivileges] = useState<'all' | 'readonly'>('all');
  const { run, busy } = useAction();
  return (
    <Modal title={`Permisos sobre ${db.name}`} onClose={onClose}>
      {candidates.length === 0 ? (
        <Empty title="No hay usuarios de este motor">Cree primero un usuario {ENGINE_LABEL[db.engine]}.</Empty>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run('g', () => api.post(`/databases/${db.id}/grants`, { userId, privileges }), 'Permisos asignados').then((ok) => ok && (onDone(), onClose()));
          }}
        >
          <Field label="Usuario">
            {(id) => (
              <Select id={id} value={userId} onChange={(e) => setUserId(e.target.value)}>
                {candidates.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.username}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label="Privilegios">
            {(id) => (
              <Select id={id} value={privileges} onChange={(e) => setPrivileges(e.target.value as 'all')}>
                <option value="all">Todos (lectura y escritura, propietario)</option>
                <option value="readonly">Solo lectura</option>
              </Select>
            )}
          </Field>
          <div className="form-actions">
            <Button type="submit" variant="primary" loading={busy === 'g'}>
              Asignar
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** Importar y exportar usan la carpeta de un sitio de la misma cuenta que la base. */
function TransferModal({ db, onClose }: { db: DatabaseDTO; onClose: () => void }) {
  const sites = useQuery<SiteDTO[]>('/sites');
  const [siteId, setSiteId] = useState('');
  const [path, setPath] = useState('');
  const toast = useToast();
  const { run, busy } = useAction();
  const site = siteId || sites.data?.[0]?.id || '';

  const start = (kind: 'export' | 'import') =>
    run(
      kind,
      async () => {
        const { taskId } = await api.post<{ taskId: string }>(`/databases/${db.id}/${kind}`, kind === 'export' ? { siteId: site } : { siteId: site, path: path.trim() });
        toast.info(kind === 'export' ? 'Exportando…' : 'Importando…');
        const t = await waitForTask(taskId);
        if (t.status === 'failed') throw new Error(t.error ?? 'La operación falló');
      },
      kind === 'export' ? 'Volcado guardado en la carpeta backups/ del sitio' : 'Importación terminada',
    );

  return (
    <Modal title={`Importar y exportar ${db.name}`} onClose={onClose}>
      <Field label="Sitio cuya carpeta se usa">
        {(id) => (
          <Select id={id} value={site} onChange={(e) => setSiteId(e.target.value)}>
            {sites.data?.map((s) => (
              <option key={s.id} value={s.id}>
                {s.domain}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <div className="field">
        <Button icon="download" disabled={!site} loading={busy === 'export'} onClick={() => void start('export')}>
          Exportar a backups/
        </Button>
      </div>
      <Field label="Archivo a importar (.sql o .sql.gz), relativo a la carpeta del sitio" hint="Súbalo antes con Archivos o SFTP, por ejemplo app/volcado.sql.gz.">
        {(id) => <Input id={id} value={path} onChange={(e) => setPath(e.target.value)} className="mono" />}
      </Field>
      <Alert level="warning">Importar ejecuta el SQL del archivo sobre esta base y puede sobrescribir datos. Exporte antes si tiene dudas.</Alert>
      <div className="form-actions">
        <Button onClick={onClose}>Cerrar</Button>
        <Button variant="primary" disabled={!site || !path.trim()} loading={busy === 'import'} onClick={() => void start('import')}>
          Importar
        </Button>
      </div>
    </Modal>
  );
}

export function DatabasesPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<'dbs' | 'users' | 'status'>('dbs');
  const dbs = useQuery<DatabaseDTO[]>('/databases');
  const users = useQuery<DbUserDTO[]>('/databases/users');
  const status = useQuery<Record<Engine, EngineStatus>>(tab === 'status' ? '/databases/status' : null);
  const [creatingDb, setCreatingDb] = useState(false);
  const [creatingUser, setCreatingUser] = useState(false);
  const [grantFor, setGrantFor] = useState<DatabaseDTO | null>(null);
  const [transfer, setTransfer] = useState<DatabaseDTO | null>(null);
  const versions = useQuery<VersionsDTO>('/versions');
  const dbAdmin = versions.data?.components.DBADMIN;
  const [dropDb, setDropDb] = useState<DatabaseDTO | null>(null);
  const [dropUser, setDropUser] = useState<DbUserDTO | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const { run, busy } = useAction();
  const write = can('databases:write');

  return (
    <div className="stack">
      <PageHead
        title="Bases de datos"
        subtitle="MariaDB/MySQL y PostgreSQL: bases, usuarios y permisos."
        actions={
          <>
            {dbAdmin && (
              <>
                <a className="btn" href={`https://${window.location.hostname}:${dbAdmin}/phpmyadmin/`} target="_blank" rel="noreferrer noopener">
                  phpMyAdmin
                </a>
                <a className="btn" href={`https://${window.location.hostname}:${dbAdmin}/adminer/?pgsql=localhost`} target="_blank" rel="noreferrer noopener">
                  Adminer (PostgreSQL)
                </a>
              </>
            )}
            {write && (
            <>
              <Button icon="user" onClick={() => setCreatingUser(true)}>
                Nuevo usuario
              </Button>
              <Button variant="primary" icon="plus" onClick={() => setCreatingDb(true)}>
                Nueva base de datos
              </Button>
            </>
            )}
          </>
        }
      />
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'dbs', label: 'Bases de datos' },
          { id: 'users', label: 'Usuarios' },
          { id: 'status', label: 'Estado de los motores' },
        ]}
      />
      {tab === 'dbs' && (
        <Card flush>
          {dbs.error && <ErrorBox error={dbs.error} onRetry={dbs.reload} />}
          {!dbs.data ? (
            <Loading />
          ) : dbs.data.length === 0 ? (
            <Empty icon="database" title="No hay bases de datos" />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Nombre</th>
                    <th>Motor</th>
                    <th>Usuarios con acceso</th>
                    <th>Creada</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {dbs.data.map((d) => (
                    <tr key={d.id}>
                      <td className="mono">
                        <strong>{d.name}</strong>
                      </td>
                      <td>
                        <Badge tone={d.engine === 'mariadb' ? 'info' : 'brand'}>{ENGINE_LABEL[d.engine]}</Badge>
                      </td>
                      <td>
                        <div className="row">
                          {d.grants.length === 0 && <span className="faint small">ninguno</span>}
                          {d.grants.map((g) => (
                            <span key={g.userId} className="badge badge--plain">
                              {g.username} · {g.privileges === 'all' ? 'todo' : 'lectura'}
                              {write && (
                                <button
                                  aria-label={`Revocar ${g.username}`}
                                  style={{ background: 'none', border: 0, color: 'inherit', cursor: 'pointer', padding: 0 }}
                                  onClick={() => void run('rev', () => api.del(`/databases/${d.id}/grants/${g.userId}`), 'Permisos revocados').then(() => dbs.reload())}
                                >
                                  ×
                                </button>
                              )}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="small muted">{fmtDate(d.createdAt)}</td>
                      <td className="actions">
                        {write && (
                          <>
                            <Button size="sm" icon="key" onClick={() => setGrantFor(d)} loading={busy === 'rev'}>
                              Permisos
                            </Button>
                            <Button size="sm" icon="download" onClick={() => setTransfer(d)}>
                              Importar / exportar
                            </Button>
                            <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDropDb(d)} />
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {transfer && <TransferModal db={transfer} onClose={() => setTransfer(null)} />}
      {tab === 'users' && (
        <Card flush>
          {users.error && <ErrorBox error={users.error} onRetry={users.reload} />}
          {!users.data ? (
            <Loading />
          ) : users.data.length === 0 ? (
            <Empty icon="user" title="No hay usuarios de base de datos" />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Usuario</th>
                    <th>Motor</th>
                    <th>Host</th>
                    <th>Creado</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {users.data.map((u) => (
                    <tr key={u.id}>
                      <td className="mono">{u.username}</td>
                      <td>{ENGINE_LABEL[u.engine]}</td>
                      <td className="mono small">localhost</td>
                      <td className="small muted">{fmtDate(u.createdAt)}</td>
                      <td className="actions">
                        {write && (
                          <>
                            <Button
                              size="sm"
                              icon="refresh"
                              loading={busy === `pw${u.id}`}
                              onClick={() =>
                                void run(`pw${u.id}`, async () => {
                                  const r = await api.post<{ generatedPassword: string }>(`/databases/users/${u.id}/password`, { generate: true });
                                  setSecret(r.generatedPassword);
                                })
                              }
                            >
                              Nueva contraseña
                            </Button>
                            <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDropUser(u)} />
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {tab === 'status' && (
        <div className="grid grid--2">
          {status.error && <ErrorBox error={status.error} onRetry={status.reload} />}
          {!status.data && !status.error && <Loading />}
          {status.data &&
            (['mariadb', 'postgresql'] as Engine[]).map((e) => {
              const s = status.data![e];
              return (
                <Card key={e} title={ENGINE_LABEL[e]} icon="database">
                  <dl className="kv">
                    <dt>Instalado</dt>
                    <dd>
                      <SoftwareBadge state={s.state} />
                    </dd>
                    <dt>Versión</dt>
                    <dd className="small mono">{s.version ?? '—'}</dd>
                    <dt>Servicio</dt>
                    <dd>{s.service ? <Badge tone={s.service.active === 'active' ? 'ok' : 'danger'}>{s.service.active}</Badge> : '—'}</dd>
                  </dl>
                  {s.detail && <p className="small muted">{s.detail}</p>}
                  {!s.installed && <p className="small muted">Puede instalarlo desde la sección Software.</p>}
                </Card>
              );
            })}
        </div>
      )}
      {creatingDb && <CreateDbModal onClose={() => setCreatingDb(false)} onDone={() => void dbs.reload()} />}
      {creatingUser && (
        <CreateUserModal
          onClose={() => setCreatingUser(false)}
          onDone={(pw) => {
            void users.reload();
            if (pw) setSecret(pw);
          }}
        />
      )}
      {grantFor && users.data && <GrantModal db={grantFor} users={users.data} onClose={() => setGrantFor(null)} onDone={() => void dbs.reload()} />}
      {dropDb && (
        <ConfirmDialog
          title="Eliminar base de datos"
          danger
          typeToConfirm={dropDb.name}
          confirmLabel="Eliminar definitivamente"
          message="Se eliminarán todos los datos. Haga un backup antes si los necesita."
          onClose={() => setDropDb(null)}
          onConfirm={async (typed) => {
            await api.del(`/databases/${dropDb.id}`, { confirm: typed });
            await dbs.reload();
          }}
        />
      )}
      {dropUser && (
        <ConfirmDialog
          title="Eliminar usuario"
          danger
          message={`¿Eliminar el usuario ${dropUser.username}? Las aplicaciones que lo usen dejarán de conectar.`}
          onClose={() => setDropUser(null)}
          onConfirm={async () => {
            await api.del(`/databases/users/${dropUser.id}`);
            await users.reload();
            await dbs.reload();
          }}
        />
      )}
      {secret && <SecretReveal secret={secret} onClose={() => setSecret(null)} />}
    </div>
  );
}
