import { useState, type FormEvent } from 'react';
import { APP_IDS, APPS, EXTENSION_CATALOG, UPLOAD_SIZES_MB, PLAN_FEATURE_LABEL, PLAN_FEATURES, PLAN_OPT_IN, type PlanDTO, type PlanFeature, type PlanOptIn, type VersionsDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, Select } from '../components/ui';
import { money } from '../lib/format';
import { sizeText } from './Php';

const LIMIT_MIN: Partial<Record<string, number>> = { diskMb: 1, appMemoryMb: 64, cpuPercent: 5, ramMb: 64, trafficGb: 1 };
const LIMIT_FIELDS = [
  ['diskMb', 'Espacio en disco (MB)'],
  ['maxSites', 'Dominios (sin contar subdominios)'],
  ['maxApps', 'Aplicaciones Node.js/Python/ASP.NET (0 = ninguna)'],
  ['appMemoryMb', 'Memoria por aplicación (MB; vacío = predeterminada)'],
  ['maxSubdomains', 'Subdominios y alias'],
  ['maxDatabases', 'Bases de datos'],
  ['maxSftp', 'Cuentas SFTP'],
  ['maxCron', 'Tareas cron'],
  ['maxBackups', 'Backups almacenados'],
  ['cpuPercent', 'CPU de la cuenta (% de un núcleo; 200 = dos núcleos)'],
  ['ramMb', 'Memoria total de la cuenta (MB)'],
  ['trafficGb', 'Tráfico mensual (GB)'],
  ['maxMailboxes', 'Buzones de correo'],
] as const;
type LimitKey = (typeof LIMIT_FIELDS)[number][0];

export const limitText = (v: number | null, unit = '') => (v === null ? 'Ilimitado' : `${v.toLocaleString('es')}${unit}`);

function PlanModal({ plan, onClose, onDone }: { plan: PlanDTO | null; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState(plan?.name ?? '');
  const [description, setDescription] = useState(plan?.description ?? '');
  const [price, setPrice] = useState(plan ? String(plan.priceCents / 100) : '0');
  const [currency, setCurrency] = useState(plan?.currency ?? 'USD');
  const [billingPeriod, setBillingPeriod] = useState<'monthly' | 'yearly'>(plan?.billingPeriod ?? 'monthly');
  const [active, setActive] = useState(plan?.active ?? true);
  const [limits, setLimits] = useState<Record<LimitKey, string>>(() =>
    Object.fromEntries(LIMIT_FIELDS.map(([k]) => [k, plan?.[k] === null ? '' : plan?.[k] === undefined ? (k === 'maxApps' ? '0' : '') : String(plan[k])])) as Record<LimitKey, string>,
  );
  const [disabled, setDisabled] = useState<PlanFeature[]>(plan?.disabledFeatures ?? []);
  const [enabled, setEnabled] = useState<PlanOptIn[]>(plan?.enabledFeatures ?? []);
  const [phpVersions, setPhpVersions] = useState<string[]>(plan?.phpVersions ?? []);
  const versions = useQuery<VersionsDTO>('/versions');
  const [maxUploadMb, setMaxUploadMb] = useState(plan?.maxUploadMb ?? 1024);
  const [extOff, setExtOff] = useState<string[]>(plan?.disabledExtensions ?? []);
  const [appsOff, setAppsOff] = useState<string[]>(plan?.disabledApps ?? []);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      const cents = Math.round(Number(price.replace(',', '.')) * 100);
      if (!Number.isFinite(cents) || cents < 0) throw new Error('Precio inválido');
      const body: Record<string, unknown> = { name, description: description.trim() || null, priceCents: cents, currency: currency.trim().toUpperCase(), billingPeriod, active };
      for (const [k] of LIMIT_FIELDS) body[k] = limits[k].trim() === '' ? null : Number(limits[k]);
      body.disabledFeatures = disabled;
      body.enabledFeatures = enabled;
      body.phpVersions = phpVersions;
      body.maxUploadMb = maxUploadMb;
      body.disabledExtensions = extOff;
      body.disabledApps = appsOff;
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
        <div className="grid grid--3">
          <Field label="Precio" hint="0 = gratis">{(id) => <Input id={id} type="number" min={0} step="0.01" value={price} onChange={(e) => setPrice(e.target.value)} required />}</Field>
          <Field label="Moneda">{(id) => <Input id={id} value={currency} onChange={(e) => setCurrency(e.target.value.toUpperCase())} maxLength={3} minLength={3} required placeholder="USD" />}</Field>
          <Field label="Cobro">
            {(id) => (
              <Select id={id} value={billingPeriod} onChange={(e) => setBillingPeriod(e.target.value as 'monthly' | 'yearly')}>
                <option value="monthly">Mensual</option>
                <option value="yearly">Anual</option>
              </Select>
            )}
          </Field>
        </div>
        <div className="field">
          <Checkbox label="Plan activo (se puede asignar a clientes)" checked={active} onChange={setActive} />
        </div>
        <div className="grid grid--2">
          {LIMIT_FIELDS.map(([k, label]) => (
            <Field key={k} label={label} hint="Vacío = ilimitado">
              {(id) => <Input id={id} type="number" min={LIMIT_MIN[k] ?? 0} value={limits[k]} onChange={(e) => setLimits({ ...limits, [k]: e.target.value })} placeholder="Ilimitado" />}
            </Field>
          ))}
        </div>
        <fieldset className="field">
          <legend className="small muted">Funciones incluidas</legend>
          <div className="grid grid--3">
            {PLAN_FEATURES.map((feat) => (
              <Checkbox
                key={feat}
                label={PLAN_FEATURE_LABEL[feat]}
                checked={!disabled.includes(feat)}
                onChange={(on) => setDisabled(on ? disabled.filter((x) => x !== feat) : [...disabled, feat])}
              />
            ))}
            {PLAN_OPT_IN.map((feat) => (
              <Checkbox
                key={feat}
                label={PLAN_FEATURE_LABEL[feat]}
                checked={enabled.includes(feat)}
                onChange={(on) => setEnabled(on ? [...enabled, feat] : enabled.filter((x) => x !== feat))}
              />
            ))}
          </div>
          <p className="small muted">ASP.NET y Cloudflare propio no están incluidos hasta que se marcan.</p>
        </fieldset>
        {versions.data && versions.data.php.length > 0 && (
          <fieldset className="field">
            <legend className="small muted">Versiones de PHP permitidas (ninguna marcada = todas)</legend>
            <div className="row">
              {versions.data.php.map((v) => (
                <Checkbox key={v} label={`PHP ${v}`} checked={phpVersions.includes(v)} onChange={(on) => setPhpVersions(on ? [...phpVersions, v] : phpVersions.filter((x) => x !== v))} />
              ))}
            </div>
          </fieldset>
        )}
        <Field label="Máximo de subida de PHP por sitio" hint="Cada cliente elige un valor igual o menor. Máximo de DOGPANEL: 1 GB.">
          {(id) => (
            <Select id={id} value={maxUploadMb} onChange={(e) => setMaxUploadMb(Number(e.target.value))}>
              {UPLOAD_SIZES_MB.map((n) => (
                <option key={n} value={n}>
                  {sizeText(n)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <fieldset className="field">
          <legend className="small muted">Extensiones de PHP incluidas</legend>
          <div className="check-grid">
            {Object.keys(EXTENSION_CATALOG).map((x) => (
              <Checkbox key={x} label={x} checked={!extOff.includes(x)} onChange={(on) => setExtOff(on ? extOff.filter((y) => y !== x) : [...extOff, x])} />
            ))}
          </div>
        </fieldset>
        <fieldset className="field">
          <legend className="small muted">Aplicaciones del instalador incluidas</legend>
          <div className="row">
            {APP_IDS.map((a) => (
              <Checkbox key={a} label={APPS[a].name} checked={!appsOff.includes(a)} onChange={(on) => setAppsOff(on ? appsOff.filter((y) => y !== a) : [...appsOff, a])} />
            ))}
          </div>
        </fieldset>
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
  const { can, allow } = useAuth();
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
          allow('plans.create') && allow('plans.limits') && (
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
                  <th>Precio</th>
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
                    <td>
                      {money(p.priceCents, p.currency)}
                      {p.priceCents > 0 && <span className="small faint"> /{p.billingPeriod === 'yearly' ? 'año' : 'mes'}</span>}
                      <div>{p.active ? <Badge tone="ok" plain>activo</Badge> : <Badge tone="warn" plain>desactivado</Badge>}</div>
                    </td>
                    <td>{limitText(p.diskMb, ' MB')}</td>
                    <td>
                      {limitText(p.maxSites)}
                      <div className="small faint">{limitText(p.maxApps)} apps</div>
                    </td>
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
                          {(allow('plans.edit') || allow('plans.limits')) && <Button size="sm" variant="ghost" icon="edit" aria-label="Editar" onClick={() => setEditing(p)} />}
                          {allow('plans.delete') && <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(p)} />}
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
