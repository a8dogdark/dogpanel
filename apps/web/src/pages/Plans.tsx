import { useState, type FormEvent } from 'react';
import { APP_IDS, APPS, EXTENSION_CATALOG, UPLOAD_SIZES_MB, PLAN_FEATURE_LABEL, PLAN_FEATURES, type PlanDTO, type PlanFeature, type SignupSettings, type VersionsDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, Select } from '../components/ui';
import { money } from './Public';
import { sizeText } from './Php';

const LIMIT_MIN: Partial<Record<string, number>> = { diskMb: 1, appMemoryMb: 64, cpuPercent: 5, ramMb: 64, trafficGb: 1 };
const LIMIT_FIELDS = [
  ['diskMb', 'Espacio en disco (MB)'],
  ['maxSites', 'Sitios web (dominio principal y adicionales)'],
  ['maxApps', 'Aplicaciones Node.js/Python (0 = ninguna)'],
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
  const [isPublic, setIsPublic] = useState(plan?.public ?? true);
  const [featured, setFeatured] = useState(plan?.featured ?? false);
  const [limits, setLimits] = useState<Record<LimitKey, string>>(() =>
    Object.fromEntries(LIMIT_FIELDS.map(([k]) => [k, plan?.[k] === null ? '' : plan?.[k] === undefined ? (k === 'maxApps' ? '0' : '') : String(plan[k])])) as Record<LimitKey, string>,
  );
  const [disabled, setDisabled] = useState<PlanFeature[]>(plan?.disabledFeatures ?? []);
  const [phpVersions, setPhpVersions] = useState<string[]>(plan?.phpVersions ?? []);
  const versions = useQuery<VersionsDTO>('/versions');
  const [maxUploadMb, setMaxUploadMb] = useState(plan?.maxUploadMb ?? 128);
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
      const body: Record<string, unknown> = { name, description: description.trim() || null, priceCents: cents, currency: currency.trim().toUpperCase(), billingPeriod, public: isPublic, featured };
      for (const [k] of LIMIT_FIELDS) body[k] = limits[k].trim() === '' ? null : Number(limits[k]);
      body.disabledFeatures = disabled;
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
          <Checkbox label="Mostrar este plan en la página pública de registro" checked={isPublic} onChange={setIsPublic} />
          <Checkbox label="Destacar este plan en la página pública" checked={featured} onChange={setFeatured} />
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
          </div>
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

function SignupCard() {
  const { can } = useAuth();
  const q = useQuery<SignupSettings>('/signup-settings');
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [suffix, setSuffix] = useState<string | null>(null);
  const [terms, setTerms] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!q.data) return q.error ? <ErrorBox error={q.error} onRetry={q.reload} /> : <Loading />;
  const en = enabled ?? q.data.enabled;
  const suf = suffix ?? q.data.freeDomainSuffix;
  const text = terms ?? q.data.terms;
  const write = can('plans:write');

  async function save() {
    setBusy(true);
    setMsg(null);
    try {
      await api.put('/signup-settings', { enabled: en, freeDomainSuffix: suf, terms: text });
      await q.reload();
      setMsg({ ok: true, text: 'Guardado' });
    } catch (ex) {
      setMsg({ ok: false, text: errorMessage(ex) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Registro público" icon="globe">
      <p className="small muted">
        La portada pública muestra siempre los planes marcados como públicos. Con el registro activo, además, el visitante puede contratarlos: los gratuitos se activan al instante y los de pago quedan pendientes de su aprobación.
      </p>
      <div className="field">
        <Checkbox label="Permitir que los visitantes se registren" checked={en} onChange={write ? setEnabled : () => undefined} />
      </div>
      <Field label="Dominio de prueba para quien se registra sin dominio" hint={`Se asigna usuario.${suf}. Solo para pruebas: ese dominio no existe en internet.`}>
        {(id) => <Input id={id} value={suf} onChange={(e) => setSuffix(e.target.value)} disabled={!write} />}
      </Field>
      <Field label="Términos y condiciones" hint="Es el texto que el cliente acepta al registrarse. Revíselo antes de abrir el registro.">
        {(id) => <textarea id={id} className="input" rows={8} value={text} onChange={(e) => setTerms(e.target.value)} disabled={!write} />}
      </Field>
      <Alert level="info">No hay pasarela de pago: las solicitudes de planes de pago quedan pendientes hasta que las apruebe en «Cuentas».</Alert>
      {msg && <Alert level={msg.ok ? 'info' : 'error'}>{msg.text}</Alert>}
      {write && (
        <Button variant="primary" loading={busy} onClick={() => void save()}>
          Guardar
        </Button>
      )}
    </Card>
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
      <SignupCard />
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
                      <div>{p.public ? <Badge tone="ok" plain>público</Badge> : <Badge plain>oculto</Badge>}</div>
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
