import { useEffect, useState } from 'react';
import type { UpdatePackage, UpdatePreview, UpdatesDTO } from '@dogpanel/shared';
import { useInstallConsole } from '../components/InstallConsole';
import { Alert, Badge, Button, Card, Checkbox, Empty, ErrorBox, Input, Loading, Modal, PageHead, useAction } from '../components/ui';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';

const TYPE = { security: ['danger', 'Seguridad'], bugfix: ['info', 'Corrección'], enhancement: ['info', 'Mejora'], general: ['info', 'General'] } as const;
const STATUS = { running: ['info', 'En curso'], succeeded: ['ok', 'Completada'], failed: ['danger', 'Fallida'] } as const;

/** Simulación previa: qué se modificará y qué se interrumpirá, antes de confirmar. */
function ConfirmUpdate({ packages, onClose, onStarted }: { packages: string[]; onClose: () => void; onStarted: (taskId: string) => void }) {
  const [plan, setPlan] = useState<UpdatePreview | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [backup, setBackup] = useState(false);
  const [busy, setBusy] = useState(false);

  // Se simula una sola vez, con la selección que había al abrir el diálogo.
  useEffect(() => {
    api.post<UpdatePreview>('/updates/preview', { packages }).then(setPlan, (e) => setErr(errorMessage(e)));
  }, []);

  async function apply() {
    setBusy(true);
    setErr(null);
    try {
      const { taskId } = await api.post<{ taskId: string }>('/updates/apply', { packages, backupConfirmed: backup });
      onStarted(taskId);
      onClose();
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  }

  return (
    <Modal title={`Actualizar ${packages.length} paquete(s)`} onClose={onClose}>
      {!plan && !err && <Loading />}
      {plan && (
        <>
          <p>Se modificarán {plan.upgrade.length} paquete(s):</p>
          <ul className="small" style={{ maxHeight: 220, overflow: 'auto' }}>
            {plan.upgrade.map((c) => (
              <li key={c.name}>
                <code>{c.name}</code> {c.from ?? 'nuevo'} → {c.to}
              </li>
            ))}
          </ul>
          {plan.services.length > 0 && <Alert level="warning">Pueden reiniciarse estos servicios, con una interrupción breve: {plan.services.join(', ')}.</Alert>}
          {plan.reboot && <Alert level="warning">Para que surta efecto habrá que reiniciar el servidor. El panel no lo reinicia: hágalo cuando le convenga.</Alert>}
          {plan.database && (
            <>
              <Alert level="warning">Se actualiza un motor de base de datos. Antes, asegúrese de tener copias de seguridad válidas de todas las bases (sección «Backups»).</Alert>
              {plan.backups && plan.backups.withoutRecent.length > 0 ? (
                <Alert level="error">
                  Sin copia completada en las últimas 24 horas: {plan.backups.withoutRecent.slice(0, 20).join(', ')}
                  {plan.backups.withoutRecent.length > 20 && ` y ${plan.backups.withoutRecent.length - 20} más`}.
                </Alert>
              ) : (
                plan.backups && <p className="small muted">{plan.backups.databases === 0 ? 'No hay bases de datos de clientes.' : `Las ${plan.backups.databases} bases de datos de clientes tienen una copia de las últimas 24 horas.`}</p>
              )}
              <p className="small muted">Las copias del panel no incluyen la base propia de DOGPANEL.</p>
              <Checkbox label="Tengo copias de seguridad válidas de las bases de datos" checked={backup} onChange={setBackup} />
            </>
          )}
          {plan.blocked.map((b) => (
            <Alert key={b} level="error">
              {b}
            </Alert>
          ))}
        </>
      )}
      {err && <Alert level="error">{err}</Alert>}
      <div className="form-actions">
        <Button onClick={onClose}>Cancelar</Button>
        <Button variant="primary" loading={busy} disabled={!plan || plan.blocked.length > 0 || (plan.database && !backup)} onClick={() => void apply()}>
          Actualizar
        </Button>
      </div>
    </Modal>
  );
}

function PackageTable({ packages, selected, toggle, write }: { packages: UpdatePackage[]; selected: Set<string>; toggle: (names: string[], on: boolean) => void; write: boolean }) {
  return (
    <div className="table-wrap" style={{ maxHeight: 480 }}>
      <table className="table">
        <thead>
          <tr>
            {write && <th />}
            <th>Paquete</th>
            <th>Instalada</th>
            <th>Disponible</th>
            <th>Tipo</th>
            <th>Reinicios</th>
          </tr>
        </thead>
        <tbody>
          {packages.map((p) => (
            <tr key={p.name}>
              {write && (
                <td>
                  <input type="checkbox" aria-label={`Seleccionar ${p.name}`} checked={selected.has(p.name)} onChange={(e) => toggle([p.name], e.target.checked)} />
                </td>
              )}
              <td>
                <code>{p.name}</code>
                <div className="small faint">
                  {p.repo}
                  {p.advisory && ` · ${p.advisory}`}
                </div>
              </td>
              <td className="small">{p.installed}</td>
              <td className="small">{p.candidate}</td>
              <td>
                <Badge tone={TYPE[p.type][0]}>{TYPE[p.type][1]}</Badge>
                {p.severity && <div className="small faint">{p.severity}</div>}
              </td>
              <td className="small">
                {p.services.join(', ')}
                {p.reboot && <div>servidor</div>}
                {!p.services.length && !p.reboot && '—'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function UpdatesPage() {
  const { can } = useAuth();
  const write = can('software:write');
  const q = useQuery<UpdatesDTO>('/updates', { interval: 5000 });
  const openConsole = useInstallConsole();
  const { run, busy } = useAction();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [confirm, setConfirm] = useState<string[] | null>(null);

  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  const { data, running, lastError, history, phpSites } = q.data;
  const all = data?.packages ?? [];
  const shown = all.filter((p) => p.name.toLowerCase().includes(filter.toLowerCase()));
  const security = shown.filter((p) => p.type === 'security');
  const other = shown.filter((p) => p.type !== 'security');
  const chosen = all.filter((p) => selected.has(p.name)).map((p) => p.name);
  const toggle = (names: string[], on: boolean) =>
    setSelected((cur) => {
      const next = new Set(cur);
      for (const n of names) on ? next.add(n) : next.delete(n);
      return next;
    });
  const started = (taskId: string) => {
    setSelected(new Set());
    openConsole(taskId);
    void q.reload();
  };

  return (
    <div className="stack">
      <PageHead
        title="Actualizaciones del servidor"
        subtitle={data ? `${data.distro} · ${data.manager.toUpperCase()} · última comprobación ${fmtDate(data.checkedAt)}` : 'Todavía no se ha comprobado'}
        actions={
          <>
            {running && (
              <Button onClick={() => openConsole(running.taskId)}>Ver el progreso</Button>
            )}
            {write && (
              <Button
                variant="primary"
                icon="refresh"
                loading={busy === 'check' || running?.type === 'updates.check'}
                disabled={Boolean(running)}
                onClick={() => void run('check', async () => started((await api.post<{ taskId: string }>('/updates/check')).taskId))}
              >
                Buscar actualizaciones
              </Button>
            )}
          </>
        }
      />
      {lastError && <Alert level="error" title="La última búsqueda falló">{lastError}</Alert>}
      {data?.rebootRequired && <Alert level="warning">El sistema indica que necesita reiniciarse para aplicar actualizaciones ya instaladas. El panel nunca lo reinicia solo.</Alert>}

      {data && (
        <>
          <Card
            title={`${all.length} actualizaciones disponibles, ${all.filter((p) => p.type === 'security').length} de seguridad`}
            icon="download"
            actions={
              write &&
              all.length > 0 && (
                <>
                  <Button size="sm" disabled={!chosen.length || Boolean(running)} onClick={() => setConfirm(chosen)}>
                    Actualizar seleccionados ({chosen.length})
                  </Button>
                  <Button size="sm" variant="primary" disabled={Boolean(running)} onClick={() => setConfirm(all.map((p) => p.name))}>
                    Actualizar todos
                  </Button>
                </>
              )
            }
          >
            {all.length === 0 ? (
              <Empty icon="check" title="El sistema está al día" />
            ) : (
              <div className="stack">
                <Input aria-label="Filtrar paquetes" placeholder="Filtrar por nombre de paquete…" value={filter} onChange={(e) => setFilter(e.target.value)} />
                {security.length > 0 && (
                  <>
                    <h4>Seguridad ({security.length})</h4>
                    {write && (
                      <Checkbox label="Seleccionar todas las de seguridad" checked={security.every((p) => selected.has(p.name))} onChange={(on) => toggle(security.map((p) => p.name), on)} />
                    )}
                    <PackageTable packages={security} selected={selected} toggle={toggle} write={write} />
                  </>
                )}
                {other.length > 0 && (
                  <>
                    <h4>Otras actualizaciones ({other.length})</h4>
                    <PackageTable packages={other} selected={selected} toggle={toggle} write={write} />
                  </>
                )}
              </div>
            )}
          </Card>

          <Card title="Componentes instalados" icon="package" flush>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Componente</th>
                    <th>Paquete</th>
                    <th>Instalada</th>
                    <th>Disponible</th>
                    <th>Servicio</th>
                  </tr>
                </thead>
                <tbody>
                  {data.components.map((c) => (
                    <tr key={`${c.id}:${c.package}`}>
                      <td>
                        <strong>{c.label}</strong>
                        {c.phpVersion && (
                          <div className="small faint">
                            {c.extensions} paquetes de extensiones · {(phpSites[c.phpVersion] ?? 0)} sitio(s) la eligieron
                            {phpSites.default ? ` · ${phpSites.default} usan la del sistema` : ''}
                          </div>
                        )}
                      </td>
                      <td className="small">
                        <code>{c.package}</code>
                      </td>
                      <td className="small">{c.installed}</td>
                      <td className="small">{c.candidate ? <Badge tone="warn">{c.candidate}</Badge> : 'al día'}</td>
                      <td className="small">
                        {c.unit ? (
                          <>
                            <Badge tone={c.active ? 'ok' : 'danger'}>{c.active ? 'activo' : 'parado'}</Badge> {c.unit}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      )}

      <Card title="Historial de actualizaciones" icon="logs" flush>
        {history.length === 0 ? (
          <Empty icon="logs" title="Todavía no se ha actualizado nada desde el panel" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Administrador</th>
                  <th>Paquetes modificados</th>
                  <th>Resultado</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.id}>
                    <td className="small">{fmtDate(h.createdAt)}</td>
                    <td>{h.username}</td>
                    <td className="small">
                      {h.changes.length ? h.changes.map((c) => `${c.name} ${c.to}`).join(', ') : `Solicitados: ${h.requested.join(', ')}`}
                      {h.error && <div className="field__error">{h.error}</div>}
                    </td>
                    <td>
                      <Badge tone={STATUS[h.status][0]}>{STATUS[h.status][1]}</Badge>
                    </td>
                    <td className="actions">
                      {h.taskId && (
                        <Button size="sm" variant="ghost" onClick={() => openConsole(h.taskId!)}>
                          Registro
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
      {confirm && <ConfirmUpdate packages={confirm} onClose={() => setConfirm(null)} onStarted={started} />}
    </div>
  );
}
