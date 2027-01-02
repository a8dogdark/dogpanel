import { useState } from 'react';
import { ATTACK_RULES, type BanDetailDTO, type BanDTO, type BansDTO, type LockedUserDTO } from '@dogpanel/shared';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, ConfirmDialog, Empty, ErrorBox, Field, IconButton, Input, Loading, Modal, Select, useAction, useToast } from '../components/ui';

const duration = (b: BanDTO): string => {
  const end = b.active ? b.expiresAt : (b.endedAt ?? b.expiresAt);
  if (b.active && b.bannedAt && !b.expiresAt) return 'Indefinida';
  if (!b.bannedAt || !end) return '—';
  const min = Math.max(0, Math.round((Date.parse(end) - Date.parse(b.bannedAt)) / 60_000));
  return min < 60 ? `${min} min` : min < 2880 ? `${Math.round(min / 60)} h` : `${Math.round(min / 1440)} días`;
};

const ended = (b: BanDTO) => (b.endedBy === 'expirado' ? 'Expirado' : b.endedBy === 'fail2ban' ? 'Retirado en Fail2ban' : b.endedBy ? `Desbloqueado por ${b.endedBy}` : 'Finalizado');

function BanTable({ bans, onDetail, onUnban }: { bans: BanDTO[]; onDetail: (ip: string) => void; onUnban?: (b: BanDTO) => void }) {
  return (
    <div className="table-wrap" style={{ maxHeight: 520 }}>
      <table className="table">
        <thead>
          <tr>
            <th>Dirección IP</th>
            <th>Servicio / jail</th>
            <th>Motivo</th>
            <th>Bloqueada</th>
            <th>Duración</th>
            <th>Estado</th>
            <th>Eventos</th>
            <th>Origen</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {bans.map((b) => (
            <tr key={`${b.jail}|${b.ip}|${b.bannedAt}`}>
              <td className="mono">{b.ip}</td>
              <td>
                {b.service}
                <div className="mono small faint">{b.jail}</div>
              </td>
              <td className="small">{b.reason.replace(/[a-z-]+(?=(, |$))/g, (r) => ATTACK_RULES[r] ?? r)}</td>
              <td className="small nowrap">{fmtDate(b.bannedAt)}</td>
              <td className="small">{duration(b)}</td>
              <td className="small">
                {b.active ? (
                  <>
                    <Badge tone="danger">Bloqueada</Badge>
                    {b.expiresAt && <div className="faint">hasta {fmtDate(b.expiresAt)}</div>}
                  </>
                ) : (
                  ended(b)
                )}
              </td>
              <td className="small">{b.events || '—'}</td>
              <td className="small">{b.manual ? `Manual (${b.createdBy})` : 'Automático'}</td>
              <td className="actions">
                <IconButton label="Ver detalles e historial" variant="ghost" icon="eye" onClick={() => onDetail(b.ip)} />
                {onUnban && <IconButton label="Desbloquear" variant="ghost" icon="lock" onClick={() => onUnban(b)} />}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function BanDetail({ ip, onClose }: { ip: string; onClose: () => void }) {
  const q = useQuery<BanDetailDTO & { blocks: { jails: string[]; firewall: string[] } }>(`/security/bans/${encodeURIComponent(ip)}`);
  return (
    <Modal title={`Detalles de ${ip}`} onClose={onClose} wide>
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      {!q.data ? (
        !q.error && <Loading />
      ) : (
        <div className="stack">
          <div className="small">
            Restricciones activas: {[...q.data.blocks.jails.map((j) => `jail ${j}`), ...q.data.blocks.firewall].join(' · ') || 'ninguna'}
          </div>
          <h4>Historial de bloqueos</h4>
          {q.data.bans.length === 0 ? (
            <div className="small muted">Sin bloqueos registrados.</div>
          ) : (
            <ul className="small">
              {q.data.bans.map((b) => (
                <li key={`${b.jail}${b.bannedAt}`}>
                  {fmtDate(b.bannedAt)} · {b.service} · {b.manual ? 'manual' : 'automático'} · {b.active ? 'vigente' : ended(b)}
                </li>
              ))}
            </ul>
          )}
          <h4>Eventos registrados ({q.data.events.length})</h4>
          <pre className="code-block" style={{ maxHeight: 280, overflow: 'auto' }}>
            {q.data.events
              .map((e) =>
                e.type === 'Attack'
                  ? `${fmtDate(e.at)}  ataque  ${ATTACK_RULES[e.rule ?? ''] ?? e.rule}  ${e.request}  → ${e.status === 302 ? 'redirigido (302)' : e.status}`
                  : `${fmtDate(e.at)}  ${{ Found: 'detección', Ban: 'bloqueo', Unban: 'desbloqueo' }[e.type]}  ${e.jail}`,
              )
              .join('\n') || '(los registros ya rotaron)'}
          </pre>
        </div>
      )}
    </Modal>
  );
}

export function Fail2banTab() {
  const { can } = useAuth();
  const write = can('security:write');
  const q = useQuery<BansDTO>('/security/bans', { interval: 30_000 });
  const toast = useToast();
  const { run, busy } = useAction();
  const [detail, setDetail] = useState<string | null>(null);
  const [unban, setUnban] = useState<BanDTO | null>(null);
  const [manual, setManual] = useState({ ip: '', jail: '' });
  const [trust, setTrust] = useState('');
  const [search, setSearch] = useState('');

  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  const d = q.data;
  if (!d.installed)
    return (
      <Card>
        <Empty icon="shield" title="Fail2ban no está instalado">
          Instálelo desde Software para bloquear fuerza bruta y solicitudes maliciosas.
        </Empty>
      </Card>
    );
  const match = (b: BanDTO) => !search || `${b.ip} ${b.service} ${b.jail} ${b.reason}`.toLowerCase().includes(search.toLowerCase());
  const active = d.active.filter(match);
  const history = d.history.filter(match);
  const others = unban ? d.active.filter((b) => b.ip === unban.ip && b.jail !== unban.jail) : [];

  async function doUnban(b: BanDTO, all: boolean) {
    const r = await api.post<{ remaining: { jails: string[]; firewall: string[] } }>('/security/bans/unban', { ip: b.ip, jail: b.jail, all });
    const left = [...r.remaining.jails.map((j) => `jail ${j}`), ...r.remaining.firewall];
    if (left.length) toast.info(`${b.ip} se desbloqueó, pero sigue restringida por: ${left.join('; ')}`);
    else toast.success(`${b.ip} desbloqueada`);
    await q.reload();
  }

  return (
    <div className="stack">
      {!d.running && <Alert level="warning">Fail2ban no está en marcha: no se está bloqueando nada. Inícielo en «Servicios».</Alert>}
      <Card title="Protecciones activas" icon="shield" flush>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Servicio</th>
                <th>Bloqueadas ahora</th>
                <th>Bloqueos desde el último arranque</th>
                <th>Detecciones</th>
              </tr>
            </thead>
            <tbody>
              {d.jails.map((j) => (
                <tr key={j.name}>
                  <td>
                    {j.service} <span className="mono small faint">{j.name}</span>
                  </td>
                  <td>{j.currentlyBanned}</td>
                  <td>{j.totalBanned}</td>
                  <td>{j.totalFailed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
      <Card
        flush
        title={`Direcciones bloqueadas (${d.active.length})`}
        actions={
          <>
            <Input aria-label="Buscar dirección o servicio" placeholder="Buscar IP, servicio o motivo…" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 240 }} />
            <IconButton label="Actualizar" icon="refresh" onClick={() => void q.reload()} />
          </>
        }
      >
        {active.length === 0 ? <Empty icon="check" title="No hay direcciones bloqueadas" /> : <BanTable bans={active} onDetail={setDetail} onUnban={write ? setUnban : undefined} />}
      </Card>
      <Card title={`Historial de bloqueos (${d.history.length})`} icon="logs" flush>
        {history.length === 0 ? <Empty icon="logs" title="Sin bloqueos anteriores registrados" /> : <BanTable bans={history} onDetail={setDetail} />}
      </Card>
      {write && (
        <div className="grid grid--2">
          <Card title="Bloquear una dirección" icon="lock">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const jail = manual.jail || d.jails[0]!.name;
                void run('ban', () => api.post('/security/bans', { ip: manual.ip.trim(), jail }), 'Dirección bloqueada').then((ok) => {
                  if (ok) setManual({ ip: '', jail });
                  void q.reload();
                });
              }}
            >
              <Field label="Dirección IP">{(id) => <Input id={id} className="mono" value={manual.ip} onChange={(e) => setManual({ ...manual, ip: e.target.value })} required />}</Field>
              <Field label="Servicio (jail)" hint="La duración es la configurada en la jail.">
                {(id) => (
                  <Select id={id} value={manual.jail || d.jails[0]?.name || ''} onChange={(e) => setManual({ ...manual, jail: e.target.value })}>
                    {d.jails.map((j) => (
                      <option key={j.name} value={j.name}>
                        {j.service} ({j.name})
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <div className="form-actions">
                <Button type="submit" variant="primary" loading={busy === 'ban'} disabled={!d.jails.length}>
                  Bloquear
                </Button>
              </div>
            </form>
          </Card>
          <Card title="Direcciones de confianza" icon="check">
            <p className="small muted">
              Nunca se bloquean (administradores, proxies propios). Su dirección actual es <code>{d.myIp}</code>.
            </p>
            {d.trusted.map((ip) => (
              <div key={ip} className="row row--between">
                <code>{ip}</code>
                <IconButton label="Quitar" variant="ghost" icon="x" onClick={() => void run('trust', () => api.put('/security/trusted', { ips: d.trusted.filter((x) => x !== ip) }), 'Lista actualizada').then(q.reload)} />
              </div>
            ))}
            <form
              className="row mt"
              onSubmit={(e) => {
                e.preventDefault();
                void run('trust', () => api.put('/security/trusted', { ips: [...d.trusted, trust.trim()] }), 'Lista actualizada').then((ok) => {
                  if (ok) setTrust('');
                  void q.reload();
                });
              }}
            >
              <Input aria-label="IP de confianza" className="mono" placeholder="Dirección IP" value={trust} onChange={(e) => setTrust(e.target.value)} required />
              <Button type="submit" loading={busy === 'trust'}>
                Añadir
              </Button>
            </form>
          </Card>
        </div>
      )}
      {detail && <BanDetail ip={detail} onClose={() => setDetail(null)} />}
      {unban && (
        <ConfirmDialog
          title="Desbloquear dirección"
          confirmLabel={others.length ? 'Desbloquear de todo' : 'Desbloquear'}
          message={
            <span>
              <code>{unban.ip}</code> podrá volver a conectar a {unban.service}.
              {others.length > 0 && ` También está bloqueada en: ${others.map((b) => b.service).join(', ')}; se retirarán todos los bloqueos.`}
            </span>
          }
          onClose={() => setUnban(null)}
          onConfirm={() => doUnban(unban, others.length > 0)}
        />
      )}
    </div>
  );
}

export function LockedUsersTab() {
  const { can } = useAuth();
  const q = useQuery<LockedUserDTO[]>('/security/locked-users', { interval: 30_000 });
  const { run } = useAction();
  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  return (
    <Card title="Cuentas bloqueadas por intentos fallidos" icon="users" flush>
      <div style={{ padding: 12 }}>
        <Alert level="info">
          Una cuenta se bloquea durante 15 minutos al cuarto intento fallido seguido. Es independiente de los bloqueos de direcciones IP de Fail2ban. Los intentos quedan en «Auditoría».
        </Alert>
      </div>
      {q.data.length === 0 ? (
        <Empty icon="check" title="No hay cuentas bloqueadas" />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Usuario</th>
                <th>Motivo</th>
                <th>Intentos</th>
                <th>Última IP</th>
                <th>Bloqueada hasta</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.map((u) => (
                <tr key={u.id}>
                  <td>
                    <strong>{u.username}</strong> <Badge tone="danger">Bloqueada</Badge>
                  </td>
                  <td className="small">{u.reason}</td>
                  <td>{u.failedAttempts || '—'}</td>
                  <td className="mono small">{u.lastAttemptIp}</td>
                  <td className="small">{fmtDate(u.lockedUntil)}</td>
                  <td className="actions">
                    {can('security:write') && (
                      <Button size="sm" onClick={() => void run('unlock', () => api.post(`/security/locked-users/${u.id}/unlock`), 'Cuenta desbloqueada').then(q.reload)}>
                        Desbloquear
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
