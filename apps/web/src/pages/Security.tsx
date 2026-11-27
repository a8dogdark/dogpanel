import { useState } from 'react';
import type { AuditEntryDTO, ListeningPort } from '@dogpanel/shared';
import { api, qs } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, PageHead, Select, Tabs, useAction } from '../components/ui';

interface Firewall {
  backend: string;
  active: boolean;
  rules: string[];
  raw: string;
  manageable: boolean;
}
interface Fail2ban {
  installed: boolean;
  running?: boolean;
  jails: Array<{ name: string; currentlyBanned: number; totalBanned: number; bannedIps: string[] }>;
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

function Fail2banTab() {
  const q = useQuery<Fail2ban>('/security/fail2ban');
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  if (!q.data.installed)
    return (
      <Card>
        <Empty icon="shield" title="Fail2ban no está instalado">
          Se recomienda instalarlo desde Software para bloquear ataques de fuerza bruta a SSH.
        </Empty>
      </Card>
    );
  return (
    <div className="grid grid--2">
      {q.data.jails.length === 0 && <Empty title="Sin jails activas (o sin permisos)" />}
      {q.data.jails.map((j) => (
        <Card key={j.name} title={j.name} icon="shield">
          <dl className="kv">
            <dt>Bloqueadas ahora</dt>
            <dd>{j.currentlyBanned}</dd>
            <dt>Total bloqueadas</dt>
            <dd>{j.totalBanned}</dd>
          </dl>
          {j.bannedIps.length > 0 && <pre className="code-block mt">{j.bannedIps.join('\n')}</pre>}
        </Card>
      ))}
    </div>
  );
}

function AuditTab() {
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const q = useQuery<AuditEntryDTO[]>(`/audit${qs({ limit: 100, offset, q: search || undefined })}`);
  return (
    <Card
      flush
      title="Registro de auditoría"
      actions={<Input placeholder="Buscar acción, objetivo o usuario…" value={search} onChange={(e) => (setSearch(e.target.value), setOffset(0))} style={{ width: 280 }} className="input--sm" />}
    >
      {q.error && <ErrorBox error={q.error} />}
      {!q.data ? (
        <Loading />
      ) : (
        <>
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Usuario</th>
                  <th>Acción</th>
                  <th>Objetivo</th>
                  <th>IP</th>
                  <th>Resultado</th>
                </tr>
              </thead>
              <tbody>
                {q.data.map((a) => (
                  <tr key={a.id}>
                    <td className="small nowrap">{fmtDate(a.createdAt)}</td>
                    <td>{a.username ?? <span className="faint">sistema</span>}</td>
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

export function SecurityPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<'firewall' | 'ports' | 'fail2ban' | 'audit'>('firewall');
  const tabs: Array<{ id: typeof tab; label: string }> = [
    { id: 'firewall', label: 'Firewall' },
    { id: 'ports', label: 'Puertos' },
    { id: 'fail2ban', label: 'Fail2ban' },
  ];
  if (can('audit:read')) tabs.push({ id: 'audit', label: 'Auditoría' });
  return (
    <div className="stack">
      <PageHead title="Seguridad" subtitle="Firewall, puertos expuestos, protección contra fuerza bruta y auditoría del panel." />
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      {tab === 'firewall' && <FirewallTab />}
      {tab === 'ports' && <PortsTab />}
      {tab === 'fail2ban' && <Fail2banTab />}
      {tab === 'audit' && <AuditTab />}
    </div>
  );
}
