import { useState, type FormEvent } from 'react';
import { checkPasswordPolicy, formatBytes, type AccountDTO, type ClientDTO, type OrderDTO, type PlanDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { money } from '../lib/format';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Meter, Modal, PageHead, Select, useAction } from '../components/ui';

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

/** Solo se ofrecen los planes activos (y el que ya tiene el servicio). */
function PlanSelect({ plans, value, current, onChange }: { plans: PlanDTO[]; value: string; current?: string; onChange: (id: string) => void }) {
  return (
    <Field label="Plan">
      {(id) => (
        <Select id={id} value={value} onChange={(e) => onChange(e.target.value)} required>
          <option value="" disabled>
            Elija un plan…
          </option>
          {plans
            .filter((p) => p.active || p.id === current)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
                {!p.active && ' (desactivado)'}
              </option>
            ))}
        </Select>
      )}
    </Field>
  );
}

const SITE_TYPES: Array<[string, string]> = [['php', 'PHP'], ['static', 'HTML estático'], ['react', 'React / SPA'], ['laravel', 'Laravel']];

function DomainFields({ domain, type, onDomain, onType }: { domain: string; type: string; onDomain: (v: string) => void; onType: (v: string) => void }) {
  return (
    <div className="grid grid--2">
      <Field label="Dominio principal (opcional)" hint="Se crea junto con el servicio.">
        {(id) => <Input id={id} value={domain} onChange={(e) => onDomain(e.target.value)} placeholder="cliente.com" />}
      </Field>
      <Field label="Tipo de sitio">
        {(id) => (
          <Select id={id} value={type} onChange={(e) => onType(e.target.value)}>
            {SITE_TYPES.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </Select>
        )}
      </Field>
    </div>
  );
}

interface Secret {
  username: string;
  password: string;
  siteError?: string | null;
}

/** La contraseña temporal se muestra una sola vez: el panel solo guarda su resumen cifrado. */
function SecretModal({ secret, onClose }: { secret: Secret; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  const text = `Usuario: ${secret.username}\nContraseña temporal: ${secret.password}\nAcceso: https://${window.location.hostname}/login`;
  return (
    <Modal title="Datos de acceso del cliente" onClose={onClose}>
      <dl className="creds">
        <dt>Usuario</dt>
        <dd>
          <code>{secret.username}</code>
        </dd>
        <dt>Contraseña temporal</dt>
        <dd>
          <code data-testid="temp-password">{secret.password}</code>
        </dd>
      </dl>
      <Alert level="warning">Cópiela y entréguela por un canal seguro: no se volverá a mostrar. Al entrar deberá configurar el doble factor y cambiarla.</Alert>
      {secret.siteError && <Alert level="error">La cuenta se creó, pero el dominio no se pudo preparar: {secret.siteError}</Alert>}
      <div className="form-actions">
        {window.isSecureContext && <Button onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}>{copied ? 'Copiado' : 'Copiar datos'}</Button>}
        <Button variant="primary" onClick={onClose}>
          Hecho
        </Button>
      </div>
    </Modal>
  );
}

function NewClientModal({ plans, onClose, onDone }: { plans: PlanDTO[]; onClose: () => void; onDone: (secret: Secret | null, siteError: string | null) => void }) {
  const [f, setF] = useState({ username: '', fullName: '', email: '', password: '', planId: '', domain: '', siteType: 'php' });
  const [manual, setManual] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const policy = checkPasswordPolicy(f.password, f.username);
  const set = (p: Partial<typeof f>) => setF((cur) => ({ ...cur, ...p }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (manual && !policy.ok) return setErr(policy.errors.join('. '));
    setBusy(true);
    try {
      const username = f.username.trim();
      const r = await api.post<{ siteError: string | null; temporaryPassword: string | null }>('/accounts', {
        username,
        fullName: f.fullName.trim() || null,
        email: f.email.trim() || null,
        ...(manual ? { password: f.password } : {}),
        planId: f.planId,
        domain: f.domain.trim().toLowerCase() || undefined,
        siteType: f.siteType,
      });
      onDone(r.temporaryPassword ? { username, password: r.temporaryPassword, siteError: r.siteError } : null, r.siteError);
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Nuevo cliente" onClose={onClose}>
      <form onSubmit={submit}>
        <div className="grid grid--2">
          <Field label="Usuario del cliente" hint="Con él entrará a su portal.">
            {(id) => <Input id={id} value={f.username} onChange={(e) => set({ username: e.target.value })} required autoComplete="off" autoFocus />}
          </Field>
          <Field label="Nombre y apellidos">{(id) => <Input id={id} value={f.fullName} maxLength={100} onChange={(e) => set({ fullName: e.target.value })} />}</Field>
        </div>
        <Field label="Correo (opcional)">{(id) => <Input id={id} type="email" value={f.email} onChange={(e) => set({ email: e.target.value })} />}</Field>
        <div className="field">
          <Checkbox label="Escribir yo la contraseña inicial (si no, la genera el servidor)" checked={manual} onChange={setManual} />
        </div>
        {manual && (
          <Field label="Contraseña inicial" hint="El cliente deberá cambiarla al entrar." error={f.password && !policy.ok ? policy.errors[0] : null}>
            {(id) => <Input id={id} type="password" autoComplete="new-password" value={f.password} onChange={(e) => set({ password: e.target.value })} required />}
          </Field>
        )}
        <PlanSelect plans={plans} value={f.planId} onChange={(planId) => set({ planId })} />
        <DomainFields domain={f.domain} type={f.siteType} onDomain={(domain) => set({ domain })} onType={(siteType) => set({ siteType })} />
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!f.planId}>
            Crear cliente
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function AddServiceModal({ client, plans, onClose, onDone }: { client: ClientDTO; plans: PlanDTO[]; onClose: () => void; onDone: (siteError: string | null) => void }) {
  const [planId, setPlanId] = useState('');
  const [domain, setDomain] = useState('');
  const [siteType, setSiteType] = useState('php');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const r = await api.post<{ siteError: string | null }>(`/clients/${client.id}/services`, { planId, domain: domain.trim().toLowerCase() || undefined, siteType });
      onDone(r.siteError);
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Nuevo servicio para ${client.username}`} onClose={onClose}>
      <form onSubmit={submit}>
        <PlanSelect plans={plans} value={planId} onChange={setPlanId} />
        <DomainFields domain={domain} type={siteType} onDomain={setDomain} onType={setSiteType} />
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!planId}>
            Asignar servicio
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function ClientDataModal({ client, onClose, onDone }: { client: ClientDTO; onClose: () => void; onDone: () => void }) {
  const [fullName, setFullName] = useState(client.fullName ?? '');
  const [email, setEmail] = useState(client.email ?? '');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      await api.patch(`/clients/${client.id}`, { fullName: fullName.trim() || null, email: email.trim() || null });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Datos de ${client.username}`} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Nombre y apellidos">{(id) => <Input id={id} value={fullName} maxLength={100} onChange={(e) => setFullName(e.target.value)} />}</Field>
        <Field label="Correo">{(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />}</Field>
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

function BlockModal({ client, onClose, onDone }: { client: ClientDTO; onClose: () => void; onDone: () => void }) {
  const [stopSites, setStopSites] = useState(false);
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={`Suspender a ${client.username}`} onClose={onClose}>
      <p className="small">Se cierran sus sesiones y deja de poder entrar al portal y por SFTP.</p>
      <div className="field">
        <Checkbox label="Detener también sus sitios web (se reactivan uno a uno)" checked={stopSites} onChange={setStopSites} />
      </div>
      {stopSites && <Field label="Motivo (opcional, lo verá el cliente)">{(id) => <Input id={id} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />}</Field>}
      {err && <Alert level="error">{err}</Alert>}
      <div className="form-actions">
        <Button onClick={onClose}>Cancelar</Button>
        <Button
          variant="danger"
          loading={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await api.post(`/clients/${client.id}/access`, { active: false, stopSites, reason: reason.trim() || null });
              onDone();
              onClose();
            } catch (ex) {
              setErr(errorMessage(ex));
            } finally {
              setBusy(false);
            }
          }}
        >
          Suspender cliente
        </Button>
      </div>
    </Modal>
  );
}

function EditServiceModal({ account, plans, onClose, onDone }: { account: AccountDTO; plans: PlanDTO[]; onClose: () => void; onDone: () => void }) {
  const [planId, setPlanId] = useState(account.plan.id);
  const [notes, setNotes] = useState(account.notes ?? '');
  const [expires, setExpires] = useState(account.expiresAt?.slice(0, 10) ?? '');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      await api.patch(`/accounts/${account.id}`, { planId, notes: notes.trim() || null, expiresAt: expires ? `${expires}T23:59:59Z` : null });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={`Servicio ${account.plan.name} de ${account.username}`} onClose={onClose}>
      <form onSubmit={submit}>
        <PlanSelect plans={plans} value={planId} current={account.plan.id} onChange={setPlanId} />
        <Field label="Fecha de vencimiento (informativa)" hint="Se muestra al cliente; no suspende el servicio por sí sola.">
          {(id) => <Input id={id} type="date" value={expires} onChange={(e) => setExpires(e.target.value)} />}
        </Field>
        <Field label="Notas internas">{(id) => <Input id={id} value={notes} maxLength={500} onChange={(e) => setNotes(e.target.value)} />}</Field>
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
    <Modal title={`Suspender ${account.plan.name} de ${account.username}`} onClose={onClose}>
      <p className="small">Se desactivarán los sitios de este servicio y el cliente no podrá gestionarlo hasta que lo reactive.</p>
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
          Suspender servicio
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
  const pending = q.data?.filter((o) => o.status === 'pending') ?? [];
  if (!pending.length) return null;
  const done = () => (void q.reload(), onChange());
  return (
    <Card title={`Solicitudes pendientes del registro anterior (${pending.length})`} icon="file" flush>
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
            {pending.map((o) => (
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

type Dialog =
  | { kind: 'new' }
  | { kind: 'data' | 'add' | 'block' | 'password'; client: ClientDTO }
  | { kind: 'edit' | 'suspend' | 'delete'; account: AccountDTO };

export function ClientsPage() {
  const { can } = useAuth();
  const clients = useQuery<ClientDTO[]>('/clients');
  const accounts = useQuery<AccountDTO[]>('/accounts');
  const plans = useQuery<PlanDTO[]>('/plans');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [secret, setSecret] = useState<Secret | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const { busy, run } = useAction();
  const write = can('accounts:write');
  const reload = () => void Promise.all([clients.reload(), accounts.reload()]);
  const close = () => setDialog(null);
  const needle = filter.trim().toLowerCase();
  const error = clients.error ?? accounts.error;
  const shown = (clients.data ?? []).filter((c) => !needle || `${c.username} ${c.fullName ?? ''} ${c.email ?? ''}`.toLowerCase().includes(needle));

  const resetPassword = async (c: ClientDTO) => {
    const r = await api.post<{ temporaryPassword: string }>(`/clients/${c.id}/password`, {});
    setSecret({ username: c.username, password: r.temporaryPassword });
    reload();
  };

  return (
    <div className="stack">
      <PageHead
        title="Clientes"
        subtitle="Cuentas creadas por la administración. Cada cliente ve y gestiona solo sus servicios."
        actions={
          write && (
            <Button variant="primary" icon="plus" disabled={!plans.data?.some((p) => p.active)} onClick={() => setDialog({ kind: 'new' })}>
              Nuevo cliente
            </Button>
          )
        }
      />
      {plans.data && !plans.data.some((p) => p.active) && <Alert level="warning">Primero cree al menos un plan activo en «Planes».</Alert>}
      {note && <Alert level="warning" title="El servicio se asignó, pero el dominio no se pudo aplicar">{note}</Alert>}
      <Orders write={write} onChange={reload} />
      {error && <ErrorBox error={error} onRetry={reload} />}
      {!clients.data || !accounts.data ? (
        !error && <Loading />
      ) : clients.data.length === 0 ? (
        <Card>
          <Empty icon="users" title="Sin clientes">
            Cree un cliente, asígnele un plan y entréguele sus datos de acceso.
          </Empty>
        </Card>
      ) : (
        <>
          {clients.data.length > 3 && <Input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Buscar por usuario, nombre o correo…" aria-label="Buscar cliente" />}
          {shown.map((c) => {
            const services = accounts.data!.filter((a) => a.userId === c.id);
            return (
              <section key={c.id} aria-label={`Cliente ${c.username}`}>
                <Card title={c.fullName ? `${c.username} — ${c.fullName}` : c.username} icon="user" flush>
                  <div className="client__bar">
                    <div className="small">
                      {c.active ? <Badge tone="ok">acceso activo</Badge> : <Badge tone="danger">suspendido</Badge>}{' '}
                      <span className="faint">
                        {c.email ?? 'sin correo'} · último acceso: {c.lastLoginAt ? fmtDate(c.lastLoginAt) : 'nunca'} · {c.sessions} sesión(es) · 2FA {c.mfaEnabled ? 'configurado' : 'pendiente'}
                        {c.mustChangePassword && ' · contraseña temporal'}
                      </span>
                    </div>
                    {write && (
                      <div className="client__actions">
                        <Button size="sm" icon="edit" onClick={() => setDialog({ kind: 'data', client: c })}>
                          Datos
                        </Button>
                        <Button size="sm" icon="plus" onClick={() => setDialog({ kind: 'add', client: c })}>
                          Añadir servicio
                        </Button>
                        <Button size="sm" icon="key" onClick={() => setDialog({ kind: 'password', client: c })}>
                          Nueva contraseña
                        </Button>
                        {c.sessions > 0 && (
                          <Button size="sm" loading={busy === `s${c.id}`} onClick={() => void run(`s${c.id}`, async () => { await api.del(`/clients/${c.id}/sessions`); reload(); }, 'Sesiones cerradas')}>
                            Cerrar sesiones
                          </Button>
                        )}
                        {c.active ? (
                          <Button size="sm" icon="stop" onClick={() => setDialog({ kind: 'block', client: c })}>
                            Suspender
                          </Button>
                        ) : (
                          <Button size="sm" icon="play" loading={busy === `e${c.id}`} onClick={() => void run(`e${c.id}`, async () => { await api.post(`/clients/${c.id}/access`, { active: true }); reload(); }, 'Acceso devuelto')}>
                            Activar
                          </Button>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Plan</th>
                          <th>Dominios</th>
                          <th style={{ minWidth: 200 }}>Uso</th>
                          <th>Estado</th>
                          <th />
                        </tr>
                      </thead>
                      <tbody>
                        {services.map((a) => (
                          <tr key={a.id}>
                            <td>
                              <Badge tone="info" plain>
                                {a.plan.name}
                              </Badge>
                              {a.expiresAt && <div className="small faint">vence {fmtDate(a.expiresAt)}</div>}
                              {a.notes && <div className="small faint">{a.notes}</div>}
                            </td>
                            <td className="small">{a.domains.length ? a.domains.join(', ') : <span className="faint">—</span>}</td>
                            <td>
                              <UsageBar label={`Disco ${formatBytes(a.usage.diskBytes)}`} used={Math.round(a.usage.diskBytes / 1048576)} max={a.plan.diskMb} />
                              <UsageBar label="Sitios" used={a.usage.sites} max={a.plan.maxSites} />
                              <UsageBar label="Bases de datos" used={a.usage.databases} max={a.plan.maxDatabases} />
                            </td>
                            <td>
                              {a.status === 'active' ? <Badge tone="ok">activo</Badge> : a.status === 'pending_payment' ? <Badge tone="warn">pendiente</Badge> : <Badge tone="danger">suspendido</Badge>}
                              {a.suspendedReason && <div className="small faint">{a.suspendedReason}</div>}
                            </td>
                            <td className="actions">
                              {write && (
                                <>
                                  <Button size="sm" variant="ghost" icon="refresh" aria-label="Recalcular uso" title="Recalcular uso de disco" loading={busy === `u${a.id}`} onClick={() => void run(`u${a.id}`, async () => { await api.post(`/accounts/${a.id}/refresh-usage`); await accounts.reload(); })} />
                                  <Button size="sm" variant="ghost" icon="edit" aria-label="Editar servicio" title="Plan, vencimiento y notas" onClick={() => setDialog({ kind: 'edit', account: a })} />
                                  {a.status === 'active' && <Button size="sm" variant="ghost" icon="stop" aria-label="Suspender servicio" title="Suspender servicio" onClick={() => setDialog({ kind: 'suspend', account: a })} />}
                                  {a.status === 'suspended' && (
                                    <Button size="sm" variant="ghost" icon="play" aria-label="Reactivar servicio" title="Reactivar servicio" loading={busy === `r${a.id}`} onClick={() => void run(`r${a.id}`, async () => { await api.post(`/accounts/${a.id}/unsuspend`); await accounts.reload(); }, 'Servicio reactivado')} />
                                  )}
                                  <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar servicio" onClick={() => setDialog({ kind: 'delete', account: a })} />
                                </>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </Card>
              </section>
            );
          })}
          {shown.length === 0 && <p className="muted">Ningún cliente coincide con «{filter}».</p>}
        </>
      )}

      {dialog?.kind === 'new' && plans.data && (
        <NewClientModal
          plans={plans.data}
          onClose={close}
          onDone={(s, siteError) => {
            setSecret(s);
            setNote(s ? null : siteError);
            reload();
          }}
        />
      )}
      {dialog?.kind === 'add' && plans.data && <AddServiceModal client={dialog.client} plans={plans.data} onClose={close} onDone={(w) => { setNote(w); reload(); }} />}
      {dialog?.kind === 'data' && <ClientDataModal client={dialog.client} onClose={close} onDone={reload} />}
      {dialog?.kind === 'block' && <BlockModal client={dialog.client} onClose={close} onDone={reload} />}
      {dialog?.kind === 'password' && (
        <ConfirmDialog
          title="Nueva contraseña temporal"
          message={`Se generará una contraseña para ${dialog.client.username}, se cerrarán sus sesiones y tendrá que cambiarla al entrar. Su doble factor no cambia.`}
          onClose={close}
          onConfirm={() => resetPassword(dialog.client)}
        />
      )}
      {dialog?.kind === 'edit' && plans.data && <EditServiceModal account={dialog.account} plans={plans.data} onClose={close} onDone={reload} />}
      {dialog?.kind === 'suspend' && <SuspendModal account={dialog.account} onClose={close} onDone={reload} />}
      {dialog?.kind === 'delete' && (
        <ConfirmDialog
          title="Eliminar servicio"
          danger
          typeToConfirm={dialog.account.username}
          message={`Se eliminarán PERMANENTEMENTE el servicio ${dialog.account.plan.name} de ${dialog.account.username}, sus ${dialog.account.usage.sites} sitio(s) con todos sus archivos, sus bases de datos, cuentas SFTP, tareas cron y backups. Si era su único servicio, también se elimina el cliente. No se puede deshacer.`}
          onClose={close}
          onConfirm={async () => {
            await api.del(`/accounts/${dialog.account.id}`, { confirm: dialog.account.username });
            reload();
          }}
        />
      )}
      {secret && <SecretModal secret={secret} onClose={() => setSecret(null)} />}
    </div>
  );
}
