import { useState, type FormEvent } from 'react';
import {
  ADMIN_MODULES,
  ADMIN_PERMISSION_LABELS,
  ADMIN_PROFILES,
  checkPasswordPolicy,
  profileOf,
  type AdminDTO,
  type AdminPermission,
  type AdminProfile,
  type AuditEntryDTO,
} from '@dogpanel/shared';
import { api, errorMessage, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { MfaUsers } from './Mfa';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, Select, Tabs, useAction } from '../components/ui';

const fullName = (a: AdminDTO) => [a.firstName, a.lastName].filter(Boolean).join(' ');

function profileLabel(a: AdminDTO): string {
  if (a.primary) return 'Cuenta principal';
  const p = profileOf(a.permissions);
  return p ? ADMIN_PROFILES[p].label : a.permissions.length ? `Personalizado (${a.permissions.length})` : 'Sin permisos';
}

function CurrentPassword({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <Field label="Su contraseña actual" hint="Se pide para confirmar los cambios delicados.">
      {(id) => <Input id={id} type="password" autoComplete="current-password" value={value} onChange={(e) => onChange(e.target.value)} />}
    </Field>
  );
}

function PermissionPicker({ value, onChange }: { value: AdminPermission[]; onChange: (v: AdminPermission[]) => void }) {
  const set = new Set(value);
  const toggle = (keys: AdminPermission[], on: boolean) => {
    const next = new Set(set);
    for (const k of keys) {
      if (on) next.add(k);
      else next.delete(k);
    }
    onChange([...next]);
  };
  return (
    <>
      <Field label="Perfil" hint="Solo rellena las casillas: después puede cambiarlas una por una.">
        {(id) => (
          <Select id={id} value={profileOf(value) ?? ''} onChange={(e) => e.target.value && onChange([...ADMIN_PROFILES[e.target.value as AdminProfile].permissions])}>
            <option value="">{value.length ? 'Personalizado' : 'Sin permisos'}</option>
            {(Object.keys(ADMIN_PROFILES) as AdminProfile[]).map((k) => (
              <option key={k} value={k}>
                {ADMIN_PROFILES[k].label} — {ADMIN_PROFILES[k].description}
              </option>
            ))}
          </Select>
        )}
      </Field>
      <div className="perms" role="group" aria-label="Permisos">
        {ADMIN_MODULES.map((m) => {
          const keys = Object.keys(m.permissions) as AdminPermission[];
          const all = keys.every((k) => set.has(k));
          return (
            <fieldset key={m.id} className="perms__module">
              <legend>
                <Checkbox label={<strong>{m.label}</strong>} checked={all} onChange={(on) => toggle(keys, on)} />
              </legend>
              {keys.map((k) => (
                <Checkbox key={k} label={ADMIN_PERMISSION_LABELS[k]} checked={set.has(k)} onChange={(on) => toggle([k], on)} />
              ))}
            </fieldset>
          );
        })}
      </div>
      <p className="small muted">{value.length} permiso(s) marcado(s). Marque también «Ver» en los módulos donde deba entrar.</p>
    </>
  );
}

function AdminModal({ admin, onClose, onDone }: { admin: AdminDTO | null; onClose: () => void; onDone: () => void }) {
  const [firstName, setFirstName] = useState(admin?.firstName ?? '');
  const [lastName, setLastName] = useState(admin?.lastName ?? '');
  const [username, setUsername] = useState(admin?.username ?? '');
  const [email, setEmail] = useState(admin?.email ?? '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [active, setActive] = useState(admin?.isActive ?? true);
  const [mustChange, setMustChange] = useState(true);
  const [permissions, setPermissions] = useState<AdminPermission[]>(admin?.permissions ?? []);
  const [current, setCurrent] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const policy = checkPasswordPolicy(password, username);
  const primary = admin?.primary ?? false;
  const sensitive =
    !admin || (!primary && (active !== admin.isActive || permissions.length !== admin.permissions.length || permissions.some((p) => !admin.permissions.includes(p))));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!admin && !policy.ok) return setErr(policy.errors.join('. '));
    if (!admin && password !== confirm) return setErr('La confirmación no coincide con la contraseña');
    if (sensitive && !current) return setErr('Confirme la operación con su contraseña actual');
    setBusy(true);
    const data = { firstName, lastName: lastName || null, email };
    const extra = sensitive ? { currentPassword: current } : {};
    try {
      if (!admin) await api.post('/admins', { ...data, username, password, passwordConfirm: confirm, isActive: active, mustChangePassword: mustChange, permissions, ...extra });
      else await api.patch(`/admins/${admin.id}`, { ...data, ...(email ? {} : { email: undefined }), ...(firstName ? {} : { firstName: undefined }), ...(primary ? {} : { isActive: active, permissions }), ...extra });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal wide title={admin ? `Editar ${admin.username}` : 'Nuevo administrador'} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="form-grid">
          <Field label="Nombre">{(id) => <Input id={id} value={firstName} onChange={(e) => setFirstName(e.target.value)} required={!admin} maxLength={80} />}</Field>
          <Field label="Apellido (opcional)">{(id) => <Input id={id} value={lastName} onChange={(e) => setLastName(e.target.value)} maxLength={80} />}</Field>
          {!admin && <Field label="Usuario">{(id) => <Input id={id} value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="off" />}</Field>}
          <Field label="Correo electrónico">{(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} required={!admin} />}</Field>
          {!admin && (
            <>
              <Field label="Contraseña" error={password && !policy.ok ? policy.errors[0] : null}>
                {(id) => <Input id={id} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />}
              </Field>
              <Field label="Confirmar contraseña" error={confirm && confirm !== password ? 'No coincide' : null}>
                {(id) => <Input id={id} type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />}
              </Field>
            </>
          )}
        </div>
        {primary ? (
          <Alert level="info">Es la cuenta principal: tiene todos los permisos y no se puede desactivar ni eliminar.</Alert>
        ) : (
          <>
            <div className="field">
              <Checkbox label="Cuenta activa" checked={active} onChange={setActive} />
              {!admin && <Checkbox label="Exigir cambio de contraseña en el primer acceso" checked={mustChange} onChange={setMustChange} />}
            </div>
            <PermissionPicker value={permissions} onChange={setPermissions} />
          </>
        )}
        {sensitive && <CurrentPassword value={current} onChange={setCurrent} />}
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy}>
            Guardar
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function PasswordModal({ admin, onClose, onDone }: { admin: AdminDTO; onClose: () => void; onDone: () => void }) {
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [mustChange, setMustChange] = useState(true);
  const [current, setCurrent] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const policy = checkPasswordPolicy(password, admin.username);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!policy.ok) return setErr(policy.errors.join('. '));
    if (password !== confirm) return setErr('La confirmación no coincide con la contraseña');
    if (!current) return setErr('Confirme la operación con su contraseña actual');
    setBusy(true);
    try {
      await api.post(`/admins/${admin.id}/password`, { password, passwordConfirm: confirm, mustChangePassword: mustChange, currentPassword: current });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Nueva contraseña para ${admin.username}`} onClose={onClose}>
      <form onSubmit={submit}>
        <p className="small muted">Se cerrarán todas sus sesiones. Su doble factor no cambia.</p>
        <Field label="Contraseña nueva" error={password && !policy.ok ? policy.errors[0] : null}>
          {(id) => <Input id={id} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required />}
        </Field>
        <Field label="Confirmar contraseña nueva">
          {(id) => <Input id={id} type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />}
        </Field>
        <div className="field">
          <Checkbox label="Exigir cambio en el próximo acceso" checked={mustChange} onChange={setMustChange} />
        </div>
        <CurrentPassword value={current} onChange={setCurrent} />
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy}>
            Cambiar contraseña
          </Button>
        </div>
      </form>
    </Modal>
  );
}

/** Activar, desactivar o eliminar: se confirma con la contraseña de quien lo hace. */
function ConfirmAdmin({ admin, action, onClose, onDone }: { admin: AdminDTO; action: 'enable' | 'disable' | 'delete'; onClose: () => void; onDone: () => void }) {
  const [current, setCurrent] = useState('');
  const text = {
    enable: ['Activar administrador', `${admin.username} podrá volver a iniciar sesión.`],
    disable: ['Desactivar administrador', `${admin.username} perderá el acceso ahora mismo y se cerrarán sus sesiones.`],
    delete: ['Eliminar administrador', `Se eliminará la cuenta ${admin.username} y se cerrarán sus sesiones. Su actividad registrada se conserva.`],
  }[action];
  return (
    <ConfirmDialog
      title={text[0]!}
      message={text[1]}
      danger={action !== 'enable'}
      typeToConfirm={action === 'delete' ? admin.username : undefined}
      onClose={onClose}
      onConfirm={async () => {
        if (action === 'delete') await api.del(`/admins/${admin.id}`, { currentPassword: current });
        else await api.patch(`/admins/${admin.id}`, { isActive: action === 'enable', currentPassword: current });
        onDone();
      }}
    >
      <CurrentPassword value={current} onChange={setCurrent} />
    </ConfirmDialog>
  );
}

function AdminList() {
  const { me } = useAuth();
  const q = useQuery<AdminDTO[]>('/admins');
  const { run, busy } = useAction();
  const [editing, setEditing] = useState<AdminDTO | null | 'new'>(null);
  const [password, setPassword] = useState<AdminDTO | null>(null);
  const [confirm, setConfirm] = useState<{ admin: AdminDTO; action: 'enable' | 'disable' | 'delete' } | null>(null);
  // Solo la cuenta principal gestiona administradores; la API lo impone en cada operación.
  const write = me?.user.role === 'admin';
  const reload = () => void q.reload();

  return (
    <>
      <Card
        flush
        title="Cuentas de administración"
        icon="users"
        actions={
          write && (
            <Button variant="primary" size="sm" icon="plus" onClick={() => setEditing('new')}>
              Nuevo administrador
            </Button>
          )
        }
      >
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          !q.error && <Loading />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Nombre</th>
                  <th>Usuario y correo</th>
                  <th>Perfil y permisos</th>
                  <th>Estado</th>
                  <th>Creado</th>
                  <th>Último acceso</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((a) => (
                  <tr key={a.id}>
                    <td>{fullName(a) || <span className="faint">—</span>}</td>
                    <td>
                      <strong>{a.username}</strong> {a.id === me?.user.id && <Badge plain>usted</Badge>}
                      {a.email && <div className="small faint">{a.email}</div>}
                    </td>
                    <td>
                      <Badge tone={a.primary ? 'brand' : 'info'} plain>
                        {profileLabel(a)}
                      </Badge>
                      {!a.primary && a.permissions.length > 0 && (
                        <details className="small">
                          <summary>Ver permisos</summary>
                          {a.permissions.map((p) => ADMIN_PERMISSION_LABELS[p]).join(' · ')}
                        </details>
                      )}
                    </td>
                    <td>
                      {a.isActive ? <Badge tone="ok">activo</Badge> : <Badge tone="warn">desactivado</Badge>}
                      {a.mustChangePassword && <div className="small faint">debe cambiar contraseña</div>}
                      {!a.mfaEnabled && <div className="small faint">2FA pendiente</div>}
                    </td>
                    <td className="small">{fmtDate(a.createdAt)}</td>
                    <td className="small">{a.lastLoginAt ? fmtDate(a.lastLoginAt) : 'nunca'}</td>
                    <td className="actions">
                      {write && (
                        <>
                          <Button size="sm" variant="ghost" icon="edit" aria-label={`Editar ${a.username}`} title="Datos y permisos" onClick={() => setEditing(a)} />
                          {!a.primary && (
                            <>
                              <Button size="sm" variant="ghost" icon="key" aria-label={`Contraseña de ${a.username}`} title="Restablecer contraseña" onClick={() => setPassword(a)} />
                              <Button size="sm" variant="ghost" icon="logout" aria-label={`Cerrar sesiones de ${a.username}`} title="Cerrar sus sesiones" loading={busy === a.id} onClick={() => void run(a.id, () => api.del(`/admins/${a.id}/sessions`), 'Sesiones cerradas')} />
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={a.isActive ? 'stop' : 'play'}
                                aria-label={`${a.isActive ? 'Desactivar' : 'Activar'} ${a.username}`}
                                title={a.isActive ? 'Desactivar' : 'Activar'}
                                onClick={() => setConfirm({ admin: a, action: a.isActive ? 'disable' : 'enable' })}
                              />
                              <Button size="sm" variant="ghost" icon="trash" aria-label={`Eliminar ${a.username}`} title="Eliminar" onClick={() => setConfirm({ admin: a, action: 'delete' })} />
                            </>
                          )}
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
      {editing && <AdminModal admin={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDone={reload} />}
      {password && <PasswordModal admin={password} onClose={() => setPassword(null)} onDone={reload} />}
      {confirm && <ConfirmAdmin {...confirm} onClose={() => setConfirm(null)} onDone={reload} />}
    </>
  );
}

function Activity() {
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const q = useQuery<AuditEntryDTO[]>(`/audit${qs({ admins: 1, limit: 100, offset, q: search || undefined })}`);
  return (
    <Card
      flush
      title="Actividad de los administradores"
      actions={<Input placeholder="Buscar acción, elemento o usuario…" aria-label="Buscar en la actividad" value={search} onChange={(e) => (setSearch(e.target.value), setOffset(0))} style={{ width: 280 }} className="input--sm" />}
    >
      {q.error && <ErrorBox error={q.error} />}
      {!q.data ? (
        !q.error && <Loading />
      ) : q.data.length === 0 ? (
        <Empty icon="logs" title="Sin actividad" />
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Fecha y hora</th>
                  <th>Administrador</th>
                  <th>Acción</th>
                  <th>Elemento afectado</th>
                  <th>IP</th>
                  <th>Resultado</th>
                </tr>
              </thead>
              <tbody>
                {q.data.map((a) => (
                  <tr key={a.id}>
                    <td className="small nowrap">{fmtDate(a.createdAt)}</td>
                    <td>{a.username}</td>
                    <td className="mono small">{a.action}</td>
                    <td className="small truncate" title={a.details ? JSON.stringify(a.details) : ''}>
                      {a.target}
                    </td>
                    <td className="mono small">{a.ip}</td>
                    <td>{a.success ? <Badge tone="ok">OK</Badge> : <Badge tone="danger">fallo</Badge>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="row" style={{ padding: 12, justifyContent: 'flex-end' }}>
            <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 100))}>
              Anterior
            </Button>
            <Button size="sm" disabled={q.data.length < 100} onClick={() => setOffset(offset + 100)}>
              Siguiente
            </Button>
          </div>
        </>
      )}
    </Card>
  );
}

export function AdminsPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<'list' | 'mfa' | 'activity'>('list');
  const tabs: Array<{ id: typeof tab; label: string }> = [
    { id: 'list', label: 'Administradores' },
    { id: 'mfa', label: 'Doble factor' },
  ];
  if (can('audit:read')) tabs.push({ id: 'activity', label: 'Actividad' });
  return (
    <div className="stack">
      <PageHead title="Administradores" subtitle="Quién administra DOGPANEL y qué puede hacer cada uno. Los clientes de hosting se gestionan en «Clientes»." />
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      {tab === 'list' && <AdminList />}
      {tab === 'mfa' && <MfaUsers />}
      {tab === 'activity' && <Activity />}
    </div>
  );
}
