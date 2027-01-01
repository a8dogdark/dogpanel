import { useState, type FormEvent } from 'react';
import { describeCron, isValidCron, type CronJobDTO, type SiteDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, Select, useAction } from '../components/ui';

const PRESETS = [
  ['*/5 * * * *', 'Cada 5 minutos'],
  ['0 * * * *', 'Cada hora'],
  ['0 3 * * *', 'Diario 03:00'],
  ['0 0 * * 0', 'Semanal'],
  ['0 0 1 * *', 'Mensual'],
] as const;

interface Run {
  startedAt: string;
  finishedAt: string | null;
  exitCode: number | null;
  output: string[];
}

function JobForm({ job, sites, onClose, onDone }: { job: CronJobDTO | null; sites: SiteDTO[]; onClose: () => void; onDone: () => void }) {
  const [siteId, setSiteId] = useState(job?.siteId ?? sites[0]?.id ?? '');
  const [schedule, setSchedule] = useState(job?.schedule ?? '0 3 * * *');
  const [command, setCommand] = useState(job?.command ?? '');
  const [description, setDescription] = useState(job?.description ?? '');
  const [enabled, setEnabled] = useState(job?.enabled ?? true);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const site = sites.find((s) => s.id === siteId);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const body = { schedule, command, description: description || null, enabled };
      if (job) await api.patch(`/cron/${job.id}`, body);
      else await api.post('/cron', { ...body, siteId });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={job ? 'Editar tarea' : 'Nueva tarea cron'} onClose={onClose}>
      <form onSubmit={submit}>
        {!job && (
          <Field label="Sitio" hint={site ? `Se ejecuta como ${site.systemUser} en ${site.rootPath}${['node', 'python', 'aspnet'].includes(site.type) ? `/${site.appDir}` : ''}` : undefined}>
            {(id) => (
              <Select id={id} value={siteId} onChange={(e) => setSiteId(e.target.value)}>
                {sites.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.domain}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        )}
        <Field label="Programación" hint={isValidCron(schedule) ? describeCron(schedule) : 'Expresión inválida'} error={schedule && !isValidCron(schedule) ? 'Expresión cron inválida' : null}>
          {(id) => <Input id={id} className="mono" value={schedule} onChange={(e) => setSchedule(e.target.value)} required />}
        </Field>
        <div className="row mb">
          {PRESETS.map(([v, l]) => (
            <Button key={v} size="sm" onClick={() => setSchedule(v)}>
              {l}
            </Button>
          ))}
        </div>
        <Field label="Comando" hint="Una línea. Ej.: php artisan schedule:run · /usr/bin/php public/wp-cron.php">
          {(id) => <Input id={id} className="mono" value={command} onChange={(e) => setCommand(e.target.value)} required />}
        </Field>
        <Field label="Descripción (opcional)">{(id) => <Input id={id} value={description} onChange={(e) => setDescription(e.target.value)} />}</Field>
        <div className="field">
          <Checkbox label="Activa" checked={enabled} onChange={setEnabled} />
        </div>
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy} disabled={!isValidCron(schedule)}>
            Guardar
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function History({ job, onClose }: { job: CronJobDTO; onClose: () => void }) {
  const q = useQuery<{ runs: Run[] }>(`/cron/${job.id}/history`);
  return (
    <Modal title={`Historial — ${job.command}`} onClose={onClose} wide>
      {q.error ? (
        <ErrorBox error={q.error} />
      ) : !q.data ? (
        <Loading />
      ) : q.data.runs.length === 0 ? (
        <Empty icon="clock" title="Sin ejecuciones registradas todavía" />
      ) : (
        <div className="stack">
          {q.data.runs.map((r, i) => (
            <div key={i}>
              <div className="row small">
                <strong>{fmtDate(r.startedAt)}</strong>
                {r.exitCode === null ? <Badge tone="info">en curso</Badge> : r.exitCode === 0 ? <Badge tone="ok">exit 0</Badge> : <Badge tone="danger">exit {r.exitCode}</Badge>}
              </div>
              {r.output.length > 0 && <pre className="code-block log-view">{r.output.join('\n')}</pre>}
            </div>
          ))}
        </div>
      )}
    </Modal>
  );
}

export function CronPage() {
  const { can } = useAuth();
  const q = useQuery<CronJobDTO[]>('/cron');
  const sites = useQuery<SiteDTO[]>('/sites');
  const [editing, setEditing] = useState<CronJobDTO | null | 'new'>(null);
  const [hist, setHist] = useState<CronJobDTO | null>(null);
  const [del, setDel] = useState<CronJobDTO | null>(null);
  const { run } = useAction();
  const write = can('cron:write');

  return (
    <div className="stack">
      <PageHead
        title="Tareas cron"
        subtitle="Tareas programadas por sitio, ejecutadas con el usuario sin privilegios del sitio (nunca como root)."
        actions={
          write && (
            <Button variant="primary" icon="plus" disabled={!sites.data?.length} onClick={() => setEditing('new')}>
              Nueva tarea
            </Button>
          )
        }
      />
      <Card flush>
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          <Loading />
        ) : q.data.length === 0 ? (
          <Empty icon="clock" title="No hay tareas programadas" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Sitio</th>
                  <th>Programación</th>
                  <th>Comando</th>
                  <th>Próxima ejecución</th>
                  <th>Estado</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((j) => (
                  <tr key={j.id}>
                    <td>{j.siteDomain}</td>
                    <td>
                      <span className="mono small">{j.schedule}</span>
                      <div className="faint small">{describeCron(j.schedule)}</div>
                    </td>
                    <td>
                      <div className="mono small truncate" title={j.command}>
                        {j.command}
                      </div>
                      {j.description && <div className="faint small">{j.description}</div>}
                    </td>
                    <td className="small">{fmtDate(j.nextRunAt)}</td>
                    <td>{j.enabled ? <Badge tone="ok">Activa</Badge> : <Badge tone="warn">Pausada</Badge>}</td>
                    <td className="actions">
                      <Button size="sm" icon="logs" onClick={() => setHist(j)}>
                        Historial
                      </Button>
                      {write && (
                        <>
                          <Button size="sm" variant="ghost" icon="edit" aria-label="Editar" onClick={() => setEditing(j)} />
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={j.enabled ? 'stop' : 'play'}
                            aria-label={j.enabled ? 'Pausar' : 'Activar'}
                            onClick={() => void run('t', () => api.patch(`/cron/${j.id}`, { enabled: !j.enabled })).then(() => q.reload())}
                          />
                          <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(j)} />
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
      {editing && sites.data && <JobForm job={editing === 'new' ? null : editing} sites={sites.data} onClose={() => setEditing(null)} onDone={() => void q.reload()} />}
      {hist && <History job={hist} onClose={() => setHist(null)} />}
      {del && (
        <ConfirmDialog
          title="Eliminar tarea"
          danger
          message={<span>¿Eliminar la tarea <code>{del.command}</code>?</span>}
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.del(`/cron/${del.id}`);
            await q.reload();
          }}
        />
      )}
    </div>
  );
}
