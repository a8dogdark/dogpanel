import { useState } from 'react';
import type { AuditEntryDTO, ListeningPort } from '@dogpanel/shared';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, ConfirmDialog, ErrorBox, Field, IconButton, Input, Loading, PageHead, Select, SelectBox, Tabs, useAction, useSelection } from '../components/ui';
import { Fail2banTab, LockedUsersTab } from './Bans';

interface Firewall {
  backend: string;
  active: boolean;
  rules: string[];
  raw: string;
  manageable: boolean;
}
function FirewallTab() {
  const { can } = useAuth();
  const q = useQuery<Firewall>('/security/firewall');
  const [rule, setRule] = useState({ port: '', protocol: 'tcp', source: '' });
  const [remove, setRemove] = useState(false);
  const { run, busy } = useAction();
  const body = () => ({ port: Number(rule.port), protocol: rule.protocol, source: rule.source.trim() || null });

  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  const f = q.data;
  return (
    <div className="stack">
      <div className="grid grid--2">
        <Card title="Estado del firewall" icon="shield">
          <dl className="kv">
            <dt>Backend</dt>
            <dd>
              <Badge plain>{f.backend}</Badge>
            </dd>
            <dt>Estado</dt>
            <dd>{f.active ? <Badge tone="ok">activo</Badge> : <Badge tone="warn">inactivo o sin permisos</Badge>}</dd>
            <dt>Gestión desde el panel</dt>
            <dd>{f.manageable ? 'Sí (añadir/quitar reglas)' : 'Solo lectura'}</dd>
          </dl>
          {!f.active && (
            <div className="mt">
              <Alert level="warning">
                DOGPANEL nunca activa ni desactiva el firewall por usted (podría bloquear su acceso SSH). Actívelo manualmente tras permitir los puertos 22
                y el del panel.
              </Alert>
            </div>
          )}
        </Card>
        {can('security:write') && f.manageable && (
          <Card title="Regla de acceso" icon="plus">
            <div className="form-grid">
              <Field label="Puerto">{(id) => <Input id={id} type="number" min={1} max={65535} value={rule.port} onChange={(e) => setRule({ ...rule, port: e.target.value })} />}</Field>
              <Field label="Protocolo">
                {(id) => (
                  <Select id={id} value={rule.protocol} onChange={(e) => setRule({ ...rule, protocol: e.target.value })}>
                    <option value="tcp">TCP</option>
                    <option value="udp">UDP</option>
                  </Select>
                )}
              </Field>
            </div>
            <Field label="Origen (IP o CIDR, vacío = cualquiera)" hint="Ej.: 192.168.1.0/24 para limitar a la red local.">
              {(id) => <Input id={id} value={rule.source} onChange={(e) => setRule({ ...rule, source: e.target.value })} className="mono" />}
            </Field>
            <div className="form-actions">
              <Button icon="trash" disabled={!rule.port} onClick={() => setRemove(true)}>
                Quitar regla
              </Button>
              <Button variant="primary" icon="check" disabled={!rule.port} loading={busy === 'allow'} onClick={() => void run('allow', () => api.post('/security/firewall/rules', body()), 'Regla añadida').then(() => q.reload())}>
                Permitir
              </Button>
            </div>
          </Card>
        )}
      </div>
      <Card title="Reglas actuales" flush>
        <div style={{ padding: 12 }}>
          <pre className="code-block">{f.raw || f.rules.join('\n') || '(sin reglas o sin permisos para leerlas)'}</pre>
        </div>
      </Card>
      {remove && (
        <ConfirmDialog
          title="Quitar regla del firewall"
          danger
          message={`Se eliminará la regla de permiso ${rule.port}/${rule.protocol}${rule.source ? ` desde ${rule.source}` : ''}. Las reglas de SSH (22) y del panel están protegidas.`}
          onClose={() => setRemove(false)}
          onConfirm={async () => {
            await api.del('/security/firewall/rules', body());
            await q.reload();
          }}
        />
      )}
    </div>
  );
}

function PortsTab() {
  const q = useQuery<{ ports: ListeningPort[] }>('/security/ports');
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  return (
    <Card flush title="Puertos en escucha" actions={<Button size="sm" icon="refresh" onClick={() => void q.reload()} />}>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Puerto</th>
              <th>Protocolo</th>
              <th>Dirección</th>
              <th>Exposición</th>
              <th>Proceso</th>
            </tr>
          </thead>
          <tbody>
            {q.data.ports.map((p) => {
              const local = /^(127\.|\[::1\]|::1|localhost)/.test(p.address);
              return (
                <tr key={`${p.protocol}${p.address}${p.port}`}>
                  <td className="mono">
                    <strong>{p.port}</strong>
                  </td>
                  <td>{p.protocol}</td>
                  <td className="mono small">{p.address}</td>
                  <td>{local ? <Badge tone="ok">solo local</Badge> : <Badge tone="warn">red</Badge>}</td>
                  <td className="small">{p.process || <span className="faint">(requiere root)</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

function AuditTab() {
  const { can } = useAuth();
  const write = can('audit:write');
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const q = useQuery<AuditEntryDTO[]>(`/audit${qs({ limit: 100, offset, q: search || undefined })}`);
  const selection = useSelection((q.data ?? []).map((a) => a.id));
  const [purge, setPurge] = useState<{ ids: Array<AuditEntryDTO['id']> } | { all: true } | null>(null);
  const remove = async (body: NonNullable<typeof purge>) => {
    await api.del('/audit', body);
    selection.clear();
    setOffset(0);
    await q.reload();
  };
  return (
    <Card
      flush
      title="Registro de auditoría"
      actions={
        <>
          <Input
            placeholder="Buscar acción, objetivo o usuario…"
            value={search}
            onChange={(e) => (setSearch(e.target.value), setOffset(0), selection.clear())}
            style={{ width: 280 }}
            className="input--sm"
          />
          {write && (
            <Button size="sm" icon="trash" variant="danger" onClick={() => setPurge({ all: true })}>
              Limpiar todo
            </Button>
          )}
        </>
      }
    >
      {q.error && <ErrorBox error={q.error} />}
      {!q.data ? (
        <Loading />
      ) : (
        <>
          {write && (
            <div className="bulkbar" aria-live="polite">
              <span className="small muted">{selection.selected.length ? `${selection.selected.length} seleccionado(s)` : 'Nada seleccionado'}</span>
              {selection.someChecked && <IconButton label="Eliminar seleccionados" icon="trash" variant="danger" onClick={() => setPurge({ ids: selection.selected })} />}
            </div>
          )}
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  {write && (
                    <th className="select-col">
                      <SelectBox label="Seleccionar todos los registros visibles" checked={selection.allChecked} some={selection.someChecked} onChange={selection.all} />
                    </th>
                  )}
                  <th>Fecha</th>
                  <th>Usuario</th>
                  <th>Acción</th>
                  <th>Objetivo</th>
                  <th>IP</th>
                  <th>Resultado</th>
                  {write && <th />}
                </tr>
              </thead>
              <tbody>
                {q.data.map((a) => (
                  <tr key={a.id}>
                    {write && (
                      <td className="select-col">
                        <SelectBox label={`Seleccionar ${a.action}`} checked={selection.has(a.id)} onChange={(v) => selection.toggle(a.id, v)} />
                      </td>
                    )}
                    <td className="small nowrap">{fmtDate(a.createdAt)}</td>
                    <td>{a.username ?? <span className="faint">sistema</span>}</td>
                    <td className="mono small">{a.action}</td>
                    <td className="small truncate" title={a.details ? JSON.stringify(a.details) : ''}>
                      {a.target}
                    </td>
                    <td className="mono small">{a.ip}</td>
                    <td>{a.success ? <Badge tone="ok">OK</Badge> : <Badge tone="danger">fallo</Badge>}</td>
                    {write && (
                      <td className="actions">
                        <IconButton label="Eliminar registro" variant="ghost" icon="trash" onClick={() => setPurge({ ids: [a.id] })} />
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="row" style={{ padding: 12, justifyContent: 'flex-end' }}>
            <Button size="sm" disabled={offset === 0} onClick={() => (selection.clear(), setOffset(Math.max(0, offset - 100)))}>
              Anterior
            </Button>
            <Button size="sm" disabled={q.data.length < 100} onClick={() => (selection.clear(), setOffset(offset + 100))}>
              Siguiente
            </Button>
          </div>
        </>
      )}
      {purge && (
        <ConfirmDialog
          title="Limpiar auditoría"
          danger
          confirmLabel="Eliminar"
          message={
            'all' in purge
              ? 'Se eliminará el historial de auditoría COMPLETO. Quedará anotado quién lo hizo. Esta acción no se puede deshacer.'
              : `Se eliminarán ${purge.ids.length} registro(s) seleccionados. Esta acción no se puede deshacer.`
          }
          onClose={() => setPurge(null)}
          onConfirm={() => remove(purge)}
        />
      )}
    </Card>
  );
}

export function SecurityPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<'firewall' | 'ports' | 'fail2ban' | 'locked' | 'audit'>('firewall');
  const tabs: Array<{ id: typeof tab; label: string }> = [
    { id: 'firewall', label: 'Firewall' },
    { id: 'ports', label: 'Puertos' },
    { id: 'fail2ban', label: 'Fail2ban' },
    { id: 'locked', label: 'Cuentas bloqueadas' },
  ];
  if (can('audit:read')) tabs.push({ id: 'audit', label: 'Auditoría' });
  return (
    <div className="stack">
      <PageHead title="Seguridad" subtitle="Firewall, puertos expuestos, protección contra fuerza bruta y auditoría del panel." />
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      {tab === 'firewall' && <FirewallTab />}
      {tab === 'ports' && <PortsTab />}
      {tab === 'fail2ban' && <Fail2banTab />}
      {tab === 'locked' && <LockedUsersTab />}
      {tab === 'audit' && <AuditTab />}
    </div>
  );
}
