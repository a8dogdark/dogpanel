import { useState, type FormEvent } from 'react';
import { checkPasswordPolicy, formatBytes, type AccountDTO, type OrderDTO, type PlanDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Meter, Modal, PageHead, Select, useAction } from '../components/ui';
import { limitText } from './Plans';
import { money } from './Public';

function UsageBar({ label, used, max }: { label: string; used: number; max: number | null }) {
  return (
    <div className="usage">
      <div className="usage__row">
        <span>{label}</span>
        <span className="small faint">{max === null ? `${used} / ∞` : `${used} / ${max}`}</span>
      </div>
      {max !== null && max > 0 && <Meter value={used} max={max} />}
    </div>
  );
}

function CreateModal({ plans, onClose, onDone }: { plans: PlanDTO[]; onClose: () => void; onDone: (warn: string | null) => void }) {
  const [f, setF] = useState({ username: '', email: '', password: '', planId: plans[0]?.id ?? '', domain: '', siteType: 'php', mustChange: false });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const policy = checkPasswordPolicy(f.password, f.username);
  const set = (p: Partial<typeof f>) => setF({ ...f, ...p });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!policy.ok) return setErr(policy.errors.join('. '));
    setBusy(true);
    try {
      const r = await api.post<{ siteError: string | null }>('/accounts', {
        username: f.username.trim(),
        email: f.email.trim() || null,
        password: f.password,
        planId: f.planId,
        domain: f.domain.trim().toLowerCase() || undefined,
        siteType: f.siteType,
        mustChangePassword: f.mustChange,
      });
      onDone(r.siteError);
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Nueva cuenta de hosting" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="grid grid--2">
          <Field label="Usuario del cliente" hint="Con él entrará a su panel.">
            {(id) => <Input id={id} value={f.username} onChange={(e) => set({ username: e.target.value })} required autoComplete="off" autoFocus />}
          </Field>
          <Field label="Email (opcional)">{(id) => <Input id={id} type="email" value={f.email} onChange={(e) => set({ email: e.target.value })} />}</Field>
        </div>
        <Field label="Contraseña" error={f.password && !policy.ok ? policy.errors[0] : null}>
          {(id) => <Input id={id} type="password" autoComplete="new-password" value={f.password} onChange={(e) => set({ password: e.target.value })} required />}
        </Field>
        <Field label="Plan">
          {(id) => (
            <Select id={id} value={f.planId} onChange={(e) => set({ planId: e.target.value })} required>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <div className="grid grid--2">
          <Field label="Dominio principal (opcional)" hint="Se crea junto con la cuenta.">
            {(id) => <Input id={id} value={f.domain} onChange={(e) => set({ domain: e.target.value })} placeholder="cliente.com" />}
          </Field>
          <Field label="Tipo de sitio">
            {(id) => (
              <Select id={id} value={f.siteType} onChange={(e) => set({ siteType: e.target.value })}>
                <option value="php">PHP</option>
                <option value="wordpress">WordPress</option>
                <option value="static">HTML estático</option>
                <option value="react">React / SPA</option>
                <option value="laravel">Laravel</option>
              </Select>
            )}
          </Field>
        </div>
        <div className="field">
          <Checkbox label="Exigir cambio de contraseña en el primer acceso" checked={f.mustChange} onChange={(v) => set({ mustChange: v })} />
        </div>
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!f.planId}>
            Crear cuenta
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function EditModal({ account, plans, onClose, onDone }: { account: AccountDTO; plans: PlanDTO[]; onClose: () => void; onDone: () => void }) {
  const [planId, setPlanId] = useState(account.plan.id);
  const [email, setEmail] = useState(account.email ?? '');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const policy = checkPasswordPolicy(password, account.username);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (password && !policy.ok) return setErr(policy.errors.join('. '));
    setBusy(true);
    try {
      await api.patch(`/accounts/${account.id}`, { planId, email: email.trim() || null, ...(password ? { password } : {}) });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Editar ${account.username}`} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Plan">
          {(id) => (
            <Select id={id} value={planId} onChange={(e) => setPlanId(e.target.value)}>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label="Email">{(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
        <Field label="Nueva contraseña (opcional)" hint="Cierra las sesiones del cliente y le exige cambiarla al entrar." error={password && !policy.ok ? policy.errors[0] : null}>
          {(id) => <Input id={id} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />}
        </Field>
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

function SuspendModal({ account, onClose, onDone }: { account: AccountDTO; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <Modal title={`Suspender ${account.username}`} onClose={onClose}>
      <p className="small">Se desactivarán todos sus sitios y el cliente no podrá gestionar su cuenta hasta que la reactive.</p>
      <Field label="Motivo (opcional, lo verá el cliente)">{(id) => <Input id={id} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} autoFocus />}</Field>
      {err && <Alert level="error">{err}</Alert>}
      <div className="form-actions">
        <Button onClick={onClose}>Cancelar</Button>
        <Button
          variant="danger"
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await api.post(`/accounts/${account.id}/suspend`, { reason: reason.trim() || null });
              onDone();
              onClose();
            } catch (ex) {
              setErr(errorMessage(ex));
            } finally {
              setBusy(false);
            }
          }}
        >
          Suspender cuenta
        </Button>
      </div>
    </Modal>
  );
}

function Orders({ write, onChange }: { write: boolean; onChange: () => void }) {
  const q = useQuery<OrderDTO[]>('/orders', { interval: 30_000 });
  const { busy, run } = useAction();
  const [reject, setReject] = useState<OrderDTO | null>(null);
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data?.length) return null;
  const pending = q.data.filter((o) => o.status === 'pending').length;
  const done = () => (void q.reload(), onChange());
  return (
    <Card title={`Solicitudes de contratación${pending ? ` (${pending} pendientes)` : ''}`} icon="file" flush>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Cliente</th>
              <th>Plan</th>
              <th>Dominio</th>
              <th>Fecha</th>
              <th>Estado</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data.map((o) => (
              <tr key={o.id}>
                <td>
                  <strong>{o.username}</strong>
                  <div className="small faint">{[o.fullName, o.email].filter(Boolean).join(' · ')}</div>
                </td>
                <td>
                  {o.planName}
                  <div className="small faint">{money(o.amountCents, o.currency)}</div>
                </td>
                <td>{o.domain}</td>
                <td className="small">{fmtDate(o.createdAt)}</td>
                <td>{o.status === 'pending' ? <Badge tone="warn">pendiente</Badge> : o.status === 'paid' ? <Badge tone="ok">aprobada</Badge> : <Badge tone="danger">rechazada</Badge>}</td>
                <td className="actions">
                  {write && o.status === 'pending' && (
                    <>
                      <Button
                        size="sm"
                        variant="primary"
                        loading={busy === o.id}
                        onClick={() => void run(o.id, () => api.post(`/orders/${o.id}/approve`, {}), `Solicitud de ${o.username} aprobada`).then(done)}
                      >
                        Aprobar
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setReject(o)}>
                        Rechazar
                      </Button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {reject && (
        <ConfirmDialog
          title="Rechazar solicitud"
          danger
          message={`Se rechazará la solicitud del plan ${reject.planName} de ${reject.username}. El cliente verá el aviso en su portal.`}
          onClose={() => setReject(null)}
          onConfirm={async () => {
            await api.post(`/orders/${reject.id}/reject`, {});
            done();
          }}
        />
      )}
    </Card>
  );
}

export function AccountsPage() {
  const { can } = useAuth();
  const q = useQuery<AccountDTO[]>('/accounts');
  const plans = useQuery<PlanDTO[]>('/plans');
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<AccountDTO | null>(null);
  const [suspending, setSuspending] = useState<AccountDTO | null>(null);
  const [del, setDel] = useState<AccountDTO | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const { busy, run } = useAction();
  const write = can('accounts:write');

  return (
    <div className="stack">
      <PageHead
        title="Cuentas de hosting"
        subtitle="Clientes con su propio panel: cada uno ve y gestiona solo lo suyo, dentro de los límites de su plan."
        actions={
          write && (
            <Button variant="primary" icon="plus" disabled={!plans.data?.length} onClick={() => setCreating(true)}>
              Nueva cuenta
            </Button>
          )
        }
      />
      {plans.data && plans.data.length === 0 && <Alert level="warning">Primero cree al menos un plan en «Planes de hosting».</Alert>}
      {note && <Alert level="warning" title="La cuenta se creó, pero el dominio no se pudo aplicar">{note}</Alert>}
      <Orders write={write} onChange={() => void q.reload()} />
      <Card flush>
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          <Loading />
        ) : q.data.length === 0 ? (
          <Empty icon="users" title="Sin cuentas de cliente">
            Cree una cuenta y entréguele su usuario y contraseña: entrará a su propio panel.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Cuenta</th>
                  <th>Plan</th>
                  <th>Dominios</th>
                  <th style={{ minWidth: 200 }}>Uso</th>
                  <th>Estado</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((a) => (
                  <tr key={a.id}>
                    <td>
                      <strong>{a.username}</strong>
                      {a.email && <div className="small faint">{a.email}</div>}
                      <div className="small faint">Último acceso: {fmtDate(a.lastLoginAt)}</div>
                    </td>
                    <td>
                      <Badge tone="info" plain>
                        {a.plan.name}
                      </Badge>
                    </td>
                    <td className="small">{a.domains.length ? a.domains.join(', ') : <span className="faint">—</span>}</td>
                    <td>
                      <UsageBar label={`Disco ${formatBytes(a.usage.diskBytes)}`} used={Math.round(a.usage.diskBytes / 1048576)} max={a.plan.diskMb} />
                      <UsageBar label="Sitios" used={a.usage.sites} max={a.plan.maxSites} />
                      <UsageBar label="Bases de datos" used={a.usage.databases} max={a.plan.maxDatabases} />
                    </td>
                    <td>
                      {a.status === 'active' ? <Badge tone="ok">activa</Badge> : a.status === 'pending_payment' ? <Badge tone="warn">pago pendiente</Badge> : <Badge tone="danger">suspendida</Badge>}
                      {a.suspendedReason && <div className="small faint">{a.suspendedReason}</div>}
                    </td>
                    <td className="actions">
                      {write && (
                        <>
                          <Button size="sm" variant="ghost" icon="refresh" aria-label="Recalcular uso" title="Recalcular uso de disco" loading={busy === `u${a.id}`} onClick={() => void run(`u${a.id}`, async () => { await api.post(`/accounts/${a.id}/refresh-usage`); await q.reload(); })} />
                          <Button size="sm" variant="ghost" icon="edit" aria-label="Editar" onClick={() => setEditing(a)} />
                          {a.status === 'pending_payment' ? (
                            <Button size="sm" variant="ghost" icon="check" aria-label="Marcar como pagada" title="Marcar como pagada y activar" loading={busy === `a${a.id}`} onClick={() => void run(`a${a.id}`, async () => { await api.post(`/accounts/${a.id}/activate`); await q.reload(); }, 'Cuenta activada')} />
                          ) : a.status === 'active' ? (
                            <Button size="sm" variant="ghost" icon="stop" aria-label="Suspender" title="Suspender" onClick={() => setSuspending(a)} />
                          ) : (
                            <Button size="sm" variant="ghost" icon="play" aria-label="Reactivar" title="Reactivar" loading={busy === `s${a.id}`} onClick={() => void run(`s${a.id}`, async () => { await api.post(`/accounts/${a.id}/unsuspend`); await q.reload(); }, 'Cuenta reactivada')} />
                          )}
                          <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(a)} />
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
      {q.data && q.data.length > 0 && <p className="small faint">Disco: se mide al abrir la cuenta y puede tardar unos minutos en reflejar cambios. Los límites de un plan: {plans.data?.map((p) => `${p.name} (${limitText(p.diskMb, ' MB')})`).join(' · ')}</p>}
      {creating && plans.data && <CreateModal plans={plans.data} onClose={() => setCreating(false)} onDone={(w) => { setNote(w); void q.reload(); }} />}
      {editing && plans.data && <EditModal account={editing} plans={plans.data} onClose={() => setEditing(null)} onDone={() => void q.reload()} />}
      {suspending && <SuspendModal account={suspending} onClose={() => setSuspending(null)} onDone={() => void q.reload()} />}
      {del && (
        <ConfirmDialog
          title="Eliminar cuenta"
          danger
          typeToConfirm={del.username}
          message={`Se eliminarán PERMANENTEMENTE la cuenta ${del.username}, sus ${del.usage.sites} sitio(s) con todos sus archivos, sus bases de datos, cuentas SFTP, tareas cron y backups. Esta acción no se puede deshacer.`}
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.del(`/accounts/${del.id}`, { confirm: del.username });
            await q.reload();
          }}
        />
      )}
    </div>
  );
}
