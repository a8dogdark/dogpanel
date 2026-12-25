import { useState, type FormEvent } from 'react';
import { describeCron, formatBytes, type BackupDTO, type BackupScheduleDTO, type DatabaseDTO, type SiteDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery, waitForTask } from '../lib/hooks';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, Select, StatusBadge, Tabs, useAction, useToast } from '../components/ui';

function CreateBackupModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const sites = useQuery<SiteDTO[]>('/sites');
  const dbs = useQuery<DatabaseDTO[]>('/databases');
  const [siteId, setSiteId] = useState('');
  const [includeFiles, setIncludeFiles] = useState(true);
  const [dbIds, setDbIds] = useState<string[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const { taskId } = await api.post<{ taskId: string }>('/backups', { siteId: siteId || null, includeFiles, databaseIds: dbIds });
      toast.info('Backup en curso…');
      onClose();
      const t = await waitForTask(taskId);
      if (t.status === 'failed') toast.error(`Backup fallido: ${t.error}`);
      else toast.success('Backup completado');
      onDone();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Crear backup" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Sitio">
          {(id) => (
            <Select
              id={id}
              value={siteId}
              onChange={(e) => {
                setSiteId(e.target.value);
                setDbIds((dbs.data ?? []).filter((d) => d.siteId === e.target.value).map((d) => d.id));
              }}
            >
              <option value="">— Solo bases de datos —</option>
              {sites.data?.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.domain}
                </option>
              ))}
            </Select>
          )}
        </Field>
        {siteId && (
          <div className="field">
            <Checkbox label="Incluir archivos del sitio" checked={includeFiles} onChange={setIncludeFiles} />
          </div>
        )}
        <div className="field">
          <span className="label">Bases de datos</span>
          {dbs.data?.length === 0 && <span className="small muted">No hay bases de datos.</span>}
          {dbs.data?.map((d) => (
            <Checkbox
              key={d.id}
              label={
                <span>
                  <span className="mono">{d.name}</span> <span className="faint small">({d.engine})</span>
                </span>
              }
              checked={dbIds.includes(d.id)}
              onChange={(v) => setDbIds(v ? [...dbIds, d.id] : dbIds.filter((x) => x !== d.id))}
            />
          ))}
        </div>
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy}>
            Crear backup
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function SchedulesTab() {
  const { can } = useAuth();
  const q = useQuery<BackupScheduleDTO[]>('/backups/schedules');
  const sites = useQuery<SiteDTO[]>('/sites');
  const [form, setForm] = useState({ siteId: '', schedule: '0 3 * * *', retention: '7', includeDatabases: true });
  const [del, setDel] = useState<BackupScheduleDTO | null>(null);
  const { run, busy } = useAction();
  const toast = useToast();
  const write = can('backups:write');

  return (
    <div className="stack">
      {write && (
        <Card title="Nueva programación">
          <form
            className="row"
            style={{ alignItems: 'flex-end' }}
            onSubmit={(e) => {
              e.preventDefault();
              void run(
                'add',
                () =>
                  api.post('/backups/schedules', {
                    siteId: form.siteId || sites.data?.[0]?.id,
                    schedule: form.schedule,
                    retention: Number(form.retention),
                    includeDatabases: form.includeDatabases,
                  }),
                'Programación creada',
              ).then(() => q.reload());
            }}
          >
            <Field label="Sitio">
              {(id) => (
                <Select id={id} value={form.siteId} onChange={(e) => setForm({ ...form, siteId: e.target.value })} style={{ width: 220 }}>
                  {sites.data?.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.domain}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Frecuencia (cron)" hint={describeCron(form.schedule)}>
              {(id) => <Input id={id} className="mono" value={form.schedule} onChange={(e) => setForm({ ...form, schedule: e.target.value })} style={{ width: 160 }} />}
            </Field>
            <Field label="Conservar">
              {(id) => <Input id={id} type="number" min={1} max={365} value={form.retention} onChange={(e) => setForm({ ...form, retention: e.target.value })} style={{ width: 90 }} />}
            </Field>
            <div className="field">
              <Checkbox label="Incluir BD del sitio" checked={form.includeDatabases} onChange={(v) => setForm({ ...form, includeDatabases: v })} />
            </div>
            <div className="field">
              <Button type="submit" variant="primary" icon="plus" loading={busy === 'add'} disabled={!sites.data?.length}>
                Programar
              </Button>
            </div>
          </form>
        </Card>
      )}
      <Card flush>
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          <Loading />
        ) : q.data.length === 0 ? (
          <Empty icon="clock" title="Sin backups programados" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Sitio</th>
                  <th>Frecuencia</th>
                  <th>Retención</th>
                  <th>Última</th>
                  <th>Próxima</th>
                  <th>Estado</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((s) => (
                  <tr key={s.id}>
                    <td>{s.siteDomain}</td>
                    <td>
                      <span className="mono small">{s.schedule}</span>
                      <div className="faint small">{describeCron(s.schedule)}</div>
                    </td>
                    <td>{s.retention} copias</td>
                    <td className="small">{fmtDate(s.lastRunAt)}</td>
                    <td className="small">{fmtDate(s.nextRunAt)}</td>
                    <td>{s.enabled ? <Badge tone="ok">Activa</Badge> : <Badge tone="warn">Pausada</Badge>}</td>
                    <td className="actions">
                      {write && (
                        <>
                          <Button
                            size="sm"
                            icon="play"
                            loading={busy === `run${s.id}`}
                            onClick={() =>
                              void run(`run${s.id}`, async () => {
                                const { taskId } = await api.post<{ taskId: string }>(`/backups/schedules/${s.id}/run`);
                                toast.info('Ejecutando backup…');
                                const t = await waitForTask(taskId);
                                if (t.status === 'failed') throw new Error(t.error ?? 'Error');
                                await q.reload();
                              }, 'Backup completado')
                            }
                          >
                            Ejecutar
                          </Button>
                          <Button size="sm" onClick={() => void run(`t${s.id}`, () => api.patch(`/backups/schedules/${s.id}`, { enabled: !s.enabled })).then(() => q.reload())}>
                            {s.enabled ? 'Pausar' : 'Reanudar'}
                          </Button>
                          <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(s)} />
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
      {del && (
        <ConfirmDialog
          title="Eliminar programación"
          danger
          message="Los backups ya creados se conservan."
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.del(`/backups/schedules/${del.id}`);
            await q.reload();
          }}
        />
      )}
    </div>
  );
}

export function BackupsPage() {
  const { can, me } = useAuth();
  const isClient = me?.user.role === 'client';
  const [tab, setTab] = useState<'list' | 'schedules'>('list');
  const q = useQuery<BackupDTO[]>('/backups', { interval: 15_000 });
  const [creating, setCreating] = useState(false);
  const [restore, setRestore] = useState<BackupDTO | null>(null);
  const [restoreFiles, setRestoreFiles] = useState(true);
  const [restoreDbs, setRestoreDbs] = useState(true);
  const [del, setDel] = useState<BackupDTO | null>(null);
  const { run, busy } = useAction();
  const toast = useToast();

  return (
    <div className="stack">
      <PageHead
        title="Backups"
        subtitle="Copias de archivos y bases de datos con verificación de integridad SHA-256, programación y retención."
        actions={
          can('backups:write') &&
          tab === 'list' && (
            <Button variant="primary" icon="plus" onClick={() => setCreating(true)}>
              Crear backup
            </Button>
          )
        }
      />
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'list', label: 'Copias' },
          { id: 'schedules', label: 'Programación y retención' },
        ]}
      />
      {tab === 'schedules' ? (
        <SchedulesTab />
      ) : (
        <>
          <Alert level="info">
            Destino actual: almacenamiento local del servidor (<code>/var/backups/dogpanel</code>, permisos 0600). Copie periódicamente estos archivos
            fuera del servidor; los destinos remotos (S3/rsync) están pendientes de integración.
          </Alert>
          <Card flush>
            {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
            {!q.data ? (
              <Loading />
            ) : q.data.length === 0 ? (
              <Empty icon="archive" title="No hay backups" />
            ) : (
              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Fecha</th>
                      <th>Contenido</th>
                      <th>Tipo</th>
                      <th>Estado</th>
                      <th>Tamaño</th>
                      <th>Verificado</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {q.data.map((b) => (
                      <tr key={b.id}>
                        <td className="small">{fmtDate(b.createdAt)}</td>
                        <td>
                          {b.siteDomain && <div>{b.siteDomain}{b.includeFiles ? '' : ' (sin archivos)'}</div>}
                          {b.databases.length > 0 && <div className="small faint mono">{b.databases.map((d) => `${d.engine}/${d.name}`).join(', ')}</div>}
                          {b.error && <div className="small" style={{ color: 'var(--danger)' }}>{b.error}</div>}
                        </td>
                        <td>
                          <Badge plain>{b.kind === 'manual' ? 'Manual' : 'Programado'}</Badge>
                        </td>
                        <td>
                          <StatusBadge status={b.status} />
                        </td>
                        <td className="small">{formatBytes(b.sizeBytes)}</td>
                        <td className="small" title={b.sha256 ?? ''}>
                          {fmtDate(b.verifiedAt)}
                        </td>
                        <td className="actions">
                          {b.status === 'completed' && (
                            <>
                              <Button
                                size="sm"
                                icon="check"
                                loading={busy === `v${b.id}`}
                                onClick={() =>
                                  void run(`v${b.id}`, async () => {
                                    const r = await api.post<{ ok: boolean; reason?: string }>(`/backups/${b.id}/verify`);
                                    if (r.ok) toast.success('Integridad verificada (SHA-256 correcto)');
                                    else toast.error(`Verificación fallida: ${r.reason}`);
                                    await q.reload();
                                  })
                                }
                              >
                                Verificar
                              </Button>
                              {(can('backups:restore') || (isClient && b.includeFiles && b.siteId)) && (
                                <Button size="sm" icon="restart" onClick={() => setRestore(b)}>
                                  Restaurar
                                </Button>
                              )}
                            </>
                          )}
                          {can('backups:write') && <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(b)} />}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
      {creating && <CreateBackupModal onClose={() => setCreating(false)} onDone={() => void q.reload()} />}
      {restore && (
        <ConfirmDialog
          title="Restaurar backup"
          danger
          typeToConfirm="RESTAURAR"
          confirmLabel="Restaurar"
          message="Se verificará la integridad y luego se sobrescribirán los archivos y/o bases de datos con el contenido del backup."
          onClose={() => setRestore(null)}
          onConfirm={async () => {
            const { taskId } = await api.post<{ taskId: string }>(`/backups/${restore.id}/restore`, {
              restoreFiles: restoreFiles && restore.includeFiles,
              restoreDatabases: !isClient && restoreDbs && restore.databases.length > 0,
              confirm: 'RESTAURAR',
            });
            toast.info('Restauración en curso…');
            const t = await waitForTask(taskId);
            if (t.status === 'failed') throw new Error(t.error ?? 'Error al restaurar');
            toast.success('Restauración completada');
          }}
        >
          {restore.includeFiles && <Checkbox label="Restaurar archivos del sitio" checked={restoreFiles} onChange={setRestoreFiles} />}
          {!isClient && restore.databases.length > 0 && <Checkbox label="Restaurar bases de datos" checked={restoreDbs} onChange={setRestoreDbs} />}
        </ConfirmDialog>
      )}
      {del && (
        <ConfirmDialog
          title="Eliminar backup"
          danger
          message={`Se eliminará el archivo del backup del ${fmtDate(del.createdAt)}.`}
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.del(`/backups/${del.id}`);
            await q.reload();
          }}
        />
      )}
    </div>
  );
}
