import { useState, type FormEvent } from 'react';
import type { PlanDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead } from '../components/ui';

const LIMIT_FIELDS = [
  ['diskMb', 'Espacio en disco (MB)'],
  ['maxSites', 'Sitios web (dominios principales)'],
  ['maxSubdomains', 'Subdominios y alias'],
  ['maxDatabases', 'Bases de datos'],
  ['maxSftp', 'Cuentas SFTP'],
  ['maxCron', 'Tareas cron'],
  ['maxBackups', 'Backups almacenados'],
] as const;
type LimitKey = (typeof LIMIT_FIELDS)[number][0];

export const limitText = (v: number | null, unit = '') => (v === null ? 'Ilimitado' : `${v.toLocaleString('es')}${unit}`);

function PlanModal({ plan, onClose, onDone }: { plan: PlanDTO | null; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(plan?.name ?? '');
  const [description, setDescription] = useState(plan?.description ?? '');
  const [limits, setLimits] = useState<Record<LimitKey, string>>(() =>
    Object.fromEntries(LIMIT_FIELDS.map(([k]) => [k, plan?.[k] === null || plan?.[k] === undefined ? '' : String(plan[k])])) as Record<LimitKey, string>,
  );
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const body: Record<string, unknown> = { name, description: description.trim() || null };
      for (const [k] of LIMIT_FIELDS) body[k] = limits[k].trim() === '' ? null : Number(limits[k]);
      if (plan) await api.patch(`/plans/${plan.id}`, body);
      else await api.post('/plans', body);
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={plan ? `Editar plan ${plan.name}` : 'Nuevo plan de hosting'} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="Nombre del plan">{(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} autoFocus placeholder="Básico" />}</Field>
        <Field label="Descripción (opcional)">{(id) => <Input id={id} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={300} />}</Field>
        <div className="grid grid--2">
          {LIMIT_FIELDS.map(([k, label]) => (
            <Field key={k} label={label} hint="Vacío = ilimitado">
              {(id) => <Input id={id} type="number" min={k === 'diskMb' ? 1 : 0} value={limits[k]} onChange={(e) => setLimits({ ...limits, [k]: e.target.value })} placeholder="Ilimitado" />}
            </Field>
          ))}
        </div>
        {plan && plan.accounts > 0 && <Alert level="info">Los cambios se aplican de inmediato a las {plan.accounts} cuenta(s) que usan este plan.</Alert>}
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

export function PlansPage() {
  const { can } = useAuth();
  const q = useQuery<PlanDTO[]>('/plans');
  const [editing, setEditing] = useState<PlanDTO | null | 'new'>(null);
  const [del, setDel] = useState<PlanDTO | null>(null);
  const write = can('plans:write');

  return (
    <div className="stack">
      <PageHead
        title="Planes de hosting"
        subtitle="Defina los límites que recibe cada cuenta de cliente. Un límite vacío significa ilimitado."
        actions={
          write && (
            <Button variant="primary" icon="plus" onClick={() => setEditing('new')}>
              Nuevo plan
            </Button>
          )
        }
      />
      <Card flush>
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          <Loading />
        ) : q.data.length === 0 ? (
          <Empty icon="package" title="Aún no hay planes">
            Cree un plan para poder dar de alta cuentas de cliente.
          </Empty>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Plan</th>
                  <th>Disco</th>
                  <th>Sitios</th>
                  <th>Subdominios</th>
                  <th>Bases de datos</th>
                  <th>SFTP</th>
                  <th>Cron</th>
                  <th>Backups</th>
                  <th>Cuentas</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((p) => (
                  <tr key={p.id}>
                    <td>
                      <strong>{p.name}</strong>
                      {p.description && <div className="small faint">{p.description}</div>}
                    </td>
                    <td>{limitText(p.diskMb, ' MB')}</td>
                    <td>{limitText(p.maxSites)}</td>
                    <td>{limitText(p.maxSubdomains)}</td>
                    <td>{limitText(p.maxDatabases)}</td>
                    <td>{limitText(p.maxSftp)}</td>
                    <td>{limitText(p.maxCron)}</td>
                    <td>{limitText(p.maxBackups)}</td>
                    <td>
                      <Badge plain>{p.accounts}</Badge>
                    </td>
                    <td className="actions">
                      {write && (
                        <>
                          <Button size="sm" variant="ghost" icon="edit" aria-label="Editar" onClick={() => setEditing(p)} />
                          <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(p)} />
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
      {editing && <PlanModal plan={editing === 'new' ? null : editing} onClose={() => setEditing(null)} onDone={() => void q.reload()} />}
      {del && (
        <ConfirmDialog
          title="Eliminar plan"
          danger
          typeToConfirm={del.name}
          message={del.accounts > 0 ? `El plan «${del.name}» tiene ${del.accounts} cuenta(s) asignada(s): cámbieles de plan antes de eliminarlo.` : `Se eliminará el plan «${del.name}».`}
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.del(`/plans/${del.id}`);
            await q.reload();
          }}
        />
      )}
    </div>
  );
}
