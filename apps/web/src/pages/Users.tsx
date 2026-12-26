import { useState, type FormEvent } from 'react';
import { checkPasswordPolicy, STAFF_ROLES, type UserDTO } from '@dogpanel/shared';

type Role = (typeof STAFF_ROLES)[number];
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { MfaUsers } from './Mfa';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, Select } from '../components/ui';

const ROLE_INFO: Record<Role, string> = {
  admin: 'Administrador — acceso total, incluidos usuarios, firewall y software.',
  operator: 'Operador — gestión diaria de sitios, BD, archivos, backups y cron.',
  viewer: 'Lector — solo lectura.',
};

function UserModal({ user, onClose, onDone }: { user: UserDTO | null; onClose: () => void; onDone: () => void }) {
  const [username, setUsername] = useState(user?.username ?? '');
  const [email, setEmail] = useState(user?.email ?? '');
  const [role, setRole] = useState<Role>((user?.role as Role | undefined) ?? 'operator');
  const [password, setPassword] = useState('');
  const [active, setActive] = useState(user?.isActive ?? true);
  const [mustChange, setMustChange] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const policy = checkPasswordPolicy(password, username);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if ((!user || password) && !policy.ok) return setErr(policy.errors.join('. '));
    setBusy(true);
    try {
      if (user) await api.patch(`/users/${user.id}`, { email: email || null, role, isActive: active, ...(password ? { password } : {}) });
      else await api.post('/users', { username, email: email || null, role, password, mustChangePassword: mustChange });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={user ? `Editar ${user.username}` : 'Nuevo usuario del panel'} onClose={onClose}>
      <form onSubmit={submit}>
        {!user && <Field label="Usuario">{(id) => <Input id={id} value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="off" />}</Field>}
        <Field label="Email (opcional)">{(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
        <Field label="Rol" hint={ROLE_INFO[role]}>
          {(id) => (
            <Select id={id} value={role} onChange={(e) => setRole(e.target.value as Role)}>
              {STAFF_ROLES.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label={user ? 'Nueva contraseña (opcional)' : 'Contraseña inicial'} error={password && !policy.ok ? policy.errors[0] : null}>
          {(id) => <Input id={id} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} required={!user} />}
        </Field>
        {user ? (
          <div className="field">
            <Checkbox label="Cuenta activa" checked={active} onChange={setActive} />
            {password && <span className="field__hint">El usuario deberá cambiar la contraseña en su próximo acceso.</span>}
          </div>
        ) : (
          <div className="field">
            <Checkbox label="Exigir cambio de contraseña en el primer acceso" checked={mustChange} onChange={setMustChange} />
          </div>
        )}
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

export function UsersPage() {
  const { can, me } = useAuth();
  const q = useQuery<UserDTO[]>('/users');
  const [editing, setEditing] = useState<UserDTO | null | 'new'>(null);
  const [del, setDel] = useState<UserDTO | null>(null);
  const write = can('users:write');

  return (
    <div className="stack">
      <PageHead
        title="Usuarios del panel"
        subtitle="Personal que administra el servidor y sus roles. Los clientes de hosting se gestionan en «Cuentas»."
        actions={
          write && (
            <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
              Nuevo usuario
            </Button>
          )
        }
      />
      <Card flush>
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          <Loading />
        ) : q.data.length === 0 ? (
          <Empty icon="users" title="Sin usuarios" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Usuario</th>
                  <th>Rol</th>
                  <th>Estado</th>
                  <th>Último acceso</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <strong>{u.username}</strong> {u.id === me?.user.id && <Badge plain>usted</Badge>}
                      {u.email && <div className="small faint">{u.email}</div>}
                    </td>
                    <td>
                      <Badge tone={u.role === 'admin' ? 'brand' : u.role === 'operator' ? 'info' : undefined} plain>
                        {u.role}
                      </Badge>
                    </td>
                    <td>
                      {u.isActive ? <Badge tone="ok">activo</Badge> : <Badge tone="warn">desactivado</Badge>}
                      {u.mustChangePassword && <div className="small faint">debe cambiar contraseña</div>}
                    </td>
                    <td className="small">{fmtDate(u.lastLoginAt)}</td>
                    <td className="actions">
                      {write && (
                        <>
                          <Button size="sm" variant="ghost" icon="edit" aria-label="Editar" onClick={() => setEditing(u)} />
                          {u.id !== me?.user.id && <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(u)} />}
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
      <MfaUsers />
      {editing && <UserModal user={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDone={() => void q.reload()} />}
      {del && (
        <ConfirmDialog
          title="Eliminar usuario"
          danger
          typeToConfirm={del.username}
          message={`Se eliminará la cuenta ${del.username} y se cerrarán sus sesiones. La auditoría se conserva.`}
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.del(`/users/${del.id}`);
            await q.reload();
          }}
        />
      )}
    </div>
  );
}
