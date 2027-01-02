import { useEffect, useState } from 'react';
import type { PanelOperation, PanelUpdateDTO, PanelUpdateState } from '@dogpanel/shared';
import { Alert, Badge, Button, Card, Empty, ErrorBox, Loading, Modal, PageHead, useAction } from '../components/ui';
import { api } from '../lib/api';
import { fmtDate, useQuery } from '../lib/hooks';

const STATE: Record<PanelUpdateState, ['info' | 'ok' | 'warn' | 'danger', string]> = {
  running: ['info', 'En curso'],
  succeeded: ['ok', 'Completada'],
  failed: ['danger', 'Fallida'],
  rolled_back: ['warn', 'Fallida y revertida'],
  rollback_failed: ['danger', 'Fallida: revisar a mano'],
};
const STAGE: Record<string, string> = {
  checking: 'Comprobando la versión',
  downloading: 'Descargando el paquete',
  validating: 'Verificando el paquete',
  backup: 'Creando el respaldo',
  applying: 'Aplicando los cambios',
  migrating: 'Migrando la base de datos',
  restarting: 'Reiniciando los servicios',
  verifying: 'Comprobando el funcionamiento',
  rollback: 'Recuperando la versión anterior',
  finished: 'Terminada',
};

function Outcome({ op }: { op: PanelOperation }) {
  return (
    <>
      <p>
        <Badge tone={STATE[op.state][0]}>{STATE[op.state][1]}</Badge> {op.from} → {op.to} · {STAGE[op.stage] ?? op.stage}
      </p>
      {op.error && <Alert level="error">{op.error}</Alert>}
      {op.backup && <p className="small muted">Respaldo previo: <code>{op.backup}</code></p>}
    </>
  );
}

export function PanelUpdatePage() {
  // Durante la actualización los servicios se reinician: se conservan los últimos datos y se reintenta.
  const q = useQuery<PanelUpdateDTO>('/panel-update', { interval: 4000 });
  const { run, busy } = useAction();
  const [confirm, setConfirm] = useState(false);
  // Comprobado o actualizado: el color del menú se recalcula al momento.
  useEffect(() => void window.dispatchEvent(new Event('dp:notices')), [q.data?.installed, q.data?.state, q.data?.operation?.state]);

  if (q.error && !q.data) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  const { installed, latest, checkedAt, checkError, state, reasons, operation, history, log } = q.data;
  const running = operation?.state === 'running';

  return (
    <div className="stack">
      <PageHead
        title="Actualización de DOGPANEL"
        subtitle={checkedAt ? `Última comprobación ${fmtDate(checkedAt)}` : 'Todavía no se ha comprobado'}
        actions={
          <Button
            icon="refresh"
            loading={busy === 'check'}
            disabled={running}
            onClick={() => void run('check', async () => { await api.post('/panel-update/check'); await q.reload(); })}
          >
            Comprobar ahora
          </Button>
        }
      />
      {q.error && <Alert level="warning">El panel no responde (puede estar reiniciándose). Se reintenta automáticamente.</Alert>}
      {checkError && <Alert level="error" title="La última comprobación falló">{checkError}</Alert>}

      <Card title="Versión" icon="package">
        <p>Instalada: <strong>{installed}</strong></p>
        <p>
          Última publicada: <strong>{latest?.version ?? '—'}</strong>{' '}
          {state === 'available' && <Badge tone="warn">Hay una versión nueva</Badge>}
          {state === 'current' && <Badge tone="ok">Al día</Badge>}
          {state === 'incompatible' && <Badge tone="danger">No compatible</Badge>}
          {state === 'unknown' && <Badge tone="info">Sin versiones publicadas o sin comprobar</Badge>}
        </p>
        {latest && (
          <>
            <p className="small muted">Publicada el {fmtDate(latest.publishedAt)} · requiere {latest.minimumVersion} o posterior</p>
            <p>{latest.description}</p>
            {latest.compatibility.notes && <p className="small muted">{latest.compatibility.notes}</p>}
          </>
        )}
        {reasons.map((x) => <Alert key={x} level="error">{x}</Alert>)}
        {state === 'available' && (
          <div className="form-actions">
            <Button variant="primary" icon="download" disabled={running} onClick={() => setConfirm(true)}>
              Actualizar a {latest!.version}
            </Button>
          </div>
        )}
      </Card>

      {operation && (
        <Card title={running ? 'Progreso' : 'Última operación'} icon="activity">
          {/* Solo si el actualizador terminó bien y el panel que responde ya es la versión nueva. */}
          {operation.state === 'succeeded' && installed === operation.to && (
            <Alert level="info" title="¡Actualización completada correctamente!">
              <p>DOGPANEL se ha actualizado a la versión {installed}.</p>
              <p>Todos los procesos han finalizado y el panel está listo para utilizarse.</p>
              <p>Ya puedes continuar navegando por DOGPANEL.</p>
            </Alert>
          )}
          {operation.state === 'succeeded' && installed !== operation.to && (
            <Alert level="warning">
              El actualizador terminó, pero el panel que responde sigue en la versión {installed} y no en la {operation.to}. Recargue en unos segundos; si no cambia, revise la actividad.
            </Alert>
          )}
          <Outcome op={operation} />
          {operation.state === 'succeeded' && <Button onClick={() => window.location.reload()}>Recargar el panel</Button>}
          {log.length > 0 && <pre className="small" style={{ maxHeight: 320, overflow: 'auto' }}>{log.join('\n')}</pre>}
        </Card>
      )}

      {latest && latest.changelog.length > 0 && (
        <Card title="Cambios" icon="logs">
          {latest.changelog.map((c) => (
            <div key={c.version}>
              <h4>{c.version} <span className="small faint">{c.date}</span></h4>
              <ul className="small">{c.changes.map((x, i) => <li key={i}>{x}</li>)}</ul>
            </div>
          ))}
        </Card>
      )}

      <Card title="Historial de actualizaciones del panel" icon="logs" flush>
        {history.length === 0 ? (
          <Empty icon="logs" title="Todavía no se ha actualizado el panel desde aquí" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Fecha</th><th>Administrador</th><th>Versión</th><th>Resultado</th></tr></thead>
              <tbody>
                {history.map((h) => (
                  <tr key={`${h.startedAt}-${h.to}`}>
                    <td className="small">{fmtDate(h.startedAt)}</td>
                    <td>{h.actor}</td>
                    <td className="small">{h.from} → {h.to}{h.error && <div className="field__error">{h.error}</div>}</td>
                    <td><Badge tone={STATE[h.state][0]}>{STATE[h.state][1]}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {confirm && latest && (
        <Modal title={`Actualizar DOGPANEL a ${latest.version}`} onClose={() => setConfirm(false)}>
          <p>Se creará un respaldo y, si algo falla, se recuperará la versión {installed}.</p>
          <Alert level="warning">El panel se reiniciará y no admitirá cambios mientras dure. Los sitios de los clientes no se reinstalan.</Alert>
          <div className="form-actions">
            <Button onClick={() => setConfirm(false)}>Cancelar</Button>
            <Button
              variant="primary"
              loading={busy === 'apply'}
              onClick={() => void run('apply', async () => { await api.post('/panel-update/apply', { version: latest.version }); setConfirm(false); await q.reload(); })}
            >
              Autorizar y actualizar
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
