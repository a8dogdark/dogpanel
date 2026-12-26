import { useMemo, useState, type FormEvent } from 'react';
import {
  PHP_OPTIONS,
  SITE_TYPE_INFO,
  UPLOAD_SIZES_MB,
  type PhpAdminDTO,
  type PhpSettings,
  type PhpSiteDTO,
  type SiteDTO,
  type SiteExtensionDTO,
} from '@dogpanel/shared';
import { useInstallConsole } from '../components/InstallConsole';
import { Alert, Badge, Button, Card, Checkbox, Empty, ErrorBox, Field, Input, Loading, PageHead, Select, Tabs, useAction, useToast } from '../components/ui';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useQuery, waitForTask } from '../lib/hooks';

export const sizeText = (mb: number) => (mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`);
const seconds = (s: number) => (s >= 86400 ? `${s / 86400} día(s)` : s >= 3600 ? `${s / 3600} hora(s)` : s % 60 === 0 ? `${s / 60} min` : `${s} s`);

/** Selector con un valor "predeterminado" y opciones fijas; conserva un valor anterior fuera de la lista. */
function Choice({ label, hint, value, options, format, onChange }: { label: string; hint?: string; value: number | undefined; options: readonly number[]; format?: (n: number) => string; onChange: (v: number | undefined) => void }) {
  const all = value !== undefined && !options.includes(value) ? [...options, value].sort((a, b) => a - b) : options;
  return (
    <Field label={label} hint={hint}>
      {(id) => (
        <Select id={id} value={value ?? ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : undefined)}>
          <option value="">Predeterminado del servidor</option>
          {all.map((o) => (
            <option key={o} value={o}>
              {format ? format(o) : o.toLocaleString('es')}
            </option>
          ))}
        </Select>
      )}
    </Field>
  );
}

const cityOf = (zone: string) => zone.split('/').slice(1).join(' / ').replace(/_/g, ' ') || zone;
const regionOf = (zone: string) => (zone.includes('/') ? zone.split('/')[0]! : 'Otras');
const plain = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[_/]/g, ' ');

/** Región → ciudad, con búsqueda. La lista es la que informa el PHP del sitio. */
function TimezonePicker({ zones, value, onChange }: { zones: string[]; value: string; onChange: (v: string) => void }) {
  const [search, setSearch] = useState('');
  const [region, setRegion] = useState(value ? regionOf(value) : '');
  const regions = useMemo(() => [...new Set(zones.map(regionOf))].sort(), [zones]);
  const needle = plain(search.trim());
  const list = zones.filter((z) => (needle ? plain(z).includes(needle) : !region || regionOf(z) === region));
  return (
    <>
      <Field label="Buscar ciudad" hint="Ej.: Santiago, Madrid, Tokyo">
        {(id) => <Input id={id} type="search" value={search} onChange={(e) => setSearch(e.target.value)} />}
      </Field>
      <Field label="Continente o región">
        {(id) => (
          <Select id={id} value={needle ? '' : region} disabled={Boolean(needle)} onChange={(e) => setRegion(e.target.value)}>
            <option value="">Todas</option>
            {regions.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </Select>
        )}
      </Field>
      <Field label="Zona horaria (date.timezone)" hint={needle ? `${list.length} coincidencia(s)` : value ? `Seleccionada: ${value}` : 'Sin definir: la del servidor'}>
        {(id) => (
          <Select id={id} value={list.includes(value) ? value : ''} onChange={(e) => onChange(e.target.value)}>
            <option value="">{needle ? 'Elija una coincidencia…' : 'Predeterminada del servidor'}</option>
            {list.map((z) => (
              <option key={z} value={z}>
                {cityOf(z)} — {z}
              </option>
            ))}
          </Select>
        )}
      </Field>
    </>
  );
}

function PhpSettingsForm({ data, busy, disabled, onSave }: { data: PhpSiteDTO; busy: boolean; disabled: boolean; onSave: (s: PhpSettings) => void }) {
  const [s, setS] = useState<PhpSettings>(data.settings);
  const set = (p: Partial<PhpSettings>) => setS((v) => ({ ...v, ...p }));
  const max = data.limits.maxUploadMb;
  const sizes = UPLOAD_SIZES_MB.filter((n) => n <= max);
  const zones = data.timezones.length ? data.timezones : Intl.supportedValuesOf('timeZone');

  function submit(e: FormEvent) {
    e.preventDefault();
    const out = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined && v !== '')) as PhpSettings;
    // Un valor guardado cuando el plan permitía más se ajusta al límite actual.
    if (out.uploadMaxMb) out.uploadMaxMb = Math.min(out.uploadMaxMb, max);
    if (out.postMaxMb) out.postMaxMb = Math.min(out.postMaxMb, max);
    onSave(out);
  }

  return (
    <form onSubmit={submit}>
      <div className="grid grid--2">
        <Choice label="Tamaño máximo de subida (upload_max_filesize)" hint={`Hasta ${sizeText(max)}`} value={s.uploadMaxMb} options={sizes} format={sizeText} onChange={(v) => set({ uploadMaxMb: v })} />
        <Choice label="Tamaño máximo del formulario (post_max_size)" hint="Nunca menor que la subida; se añade un margen." value={s.postMaxMb} options={sizes} format={sizeText} onChange={(v) => set({ postMaxMb: v })} />
        <Choice label="Memoria por proceso (memory_limit)" value={s.memoryLimitMb} options={PHP_OPTIONS.memoryLimitMb} format={sizeText} onChange={(v) => set({ memoryLimitMb: v })} />
        <Choice label="Tiempo máximo de ejecución (max_execution_time)" value={s.maxExecutionSeconds} options={PHP_OPTIONS.maxExecutionSeconds} format={seconds} onChange={(v) => set({ maxExecutionSeconds: v })} />
        <Choice label="Tiempo máximo de recepción (max_input_time)" value={s.maxInputSeconds} options={PHP_OPTIONS.maxInputSeconds} format={seconds} onChange={(v) => set({ maxInputSeconds: v })} />
        <Choice label="Variables por formulario (max_input_vars)" value={s.maxInputVars} options={PHP_OPTIONS.maxInputVars} onChange={(v) => set({ maxInputVars: v })} />
        <Choice label="Archivos por subida (max_file_uploads)" value={s.maxFileUploads} options={PHP_OPTIONS.maxFileUploads} onChange={(v) => set({ maxFileUploads: v })} />
        <Choice label="Duración de las sesiones (session.gc_maxlifetime)" value={s.sessionLifetimeSeconds} options={PHP_OPTIONS.sessionLifetimeSeconds} format={seconds} onChange={(v) => set({ sessionLifetimeSeconds: v })} />
      </div>
      <div className="grid grid--3">
        <TimezonePicker zones={zones} value={s.timezone ?? ''} onChange={(timezone) => set({ timezone: timezone || undefined })} />
      </div>
      <div className="stack" style={{ gap: 6 }}>
        <Checkbox label="Permitir abrir direcciones remotas (allow_url_fopen)" checked={s.allowUrlFopen ?? true} onChange={(v) => set({ allowUrlFopen: v })} />
        <Checkbox label="Admitir la etiqueta corta <? (short_open_tag)" checked={s.shortOpenTag ?? false} onChange={(v) => set({ shortOpenTag: v })} />
        <Checkbox label="Mostrar errores en pantalla (display_errors; solo para depurar)" checked={s.displayErrors ?? false} onChange={(v) => set({ displayErrors: v })} />
      </div>
      <div className="form-actions">
        <Button type="submit" variant="primary" loading={busy} disabled={disabled}>
          Guardar y aplicar
        </Button>
      </div>
    </form>
  );
}

function Limits({ data }: { data: PhpSiteDTO }) {
  const e = data.effective;
  return (
    <>
      <dl className="kv">
        <dt>Subida configurada</dt>
        <dd>{data.settings.uploadMaxMb ? sizeText(data.settings.uploadMaxMb) : 'Predeterminada del servidor'}</dd>
        <dt>Máximo de su plan</dt>
        <dd>{data.limits.planMaxUploadMb ? sizeText(data.limits.planMaxUploadMb) : 'Sin plan (sitio del servidor)'}</dd>
        <dt>Máximo del servidor</dt>
        <dd>{sizeText(data.limits.serverMaxUploadMb)}</dd>
        <dt>Límite efectivo ahora</dt>
        <dd>
          <strong>{e.uploadMb === null ? 'No se pudo comprobar' : sizeText(e.uploadMb)}</strong>
          {data.running && (
            <div className="small muted">
              PHP {data.version}: upload_max_filesize {e.ini.upload_max_filesize}, post_max_size {e.ini.post_max_size}, memory_limit {e.ini.memory_limit} · Nginx admite{' '}
              {e.nginxMaxBodyMb ? sizeText(e.nginxMaxBodyMb) : '—'} por petición
            </div>
          )}
        </dd>
      </dl>
      {data.warnings.map((w) => (
        <Alert key={w} level="warning">
          {w}
        </Alert>
      ))}
    </>
  );
}

const REASONS: Record<NonNullable<SiteExtensionDTO['reason']>, string> = {
  builtin: 'parte de PHP, siempre activa',
  plan: 'no incluida en su plan',
  admin: 'desactivada por el administrador',
  missing: 'requiere que el administrador la instale',
};

function Extensions({ data, busy, disabled, onSave }: { data: PhpSiteDTO; busy: boolean; disabled: boolean; onSave: (off: string[]) => void }) {
  const [off, setOff] = useState(() => new Set(data.extensions.filter((x) => x.toggleable && !x.loaded).map((x) => x.name)));
  const groups = [
    ['Disponibles para activar o desactivar', data.extensions.filter((x) => x.toggleable)],
    ['No modificables', data.extensions.filter((x) => !x.toggleable)],
  ] as const;
  if (!data.extensions.length) return <Alert level="warning">No se pudo leer la lista de extensiones de PHP {data.version ?? ''}.</Alert>;
  return (
    <div className="stack">
      {groups.map(([title, list]) => (
        <fieldset key={title} className="field">
          <legend className="small muted">
            {title} ({list.length})
          </legend>
          <div className="check-grid">
            {list.map((x) =>
              x.toggleable ? (
                <Checkbox
                  key={x.name}
                  label={
                    <span title={x.label}>
                      {x.name} <span className="small faint">{x.version ?? ''}</span>
                    </span>
                  }
                  checked={!off.has(x.name)}
                  onChange={(on) => {
                    const next = new Set(off);
                    if (on) next.delete(x.name);
                    else next.add(x.name);
                    setOff(next);
                  }}
                />
              ) : (
                <div key={x.name} className="small" title={x.label}>
                  <Badge tone={x.loaded ? 'ok' : undefined}>{x.loaded ? 'activa' : 'inactiva'}</Badge> {x.name}{' '}
                  <span className="faint">{x.reason ? REASONS[x.reason] : ''}</span>
                </div>
              ),
            )}
          </div>
        </fieldset>
      ))}
      <div className="form-actions">
        <Button variant="primary" loading={busy} disabled={disabled} onClick={() => onSave([...off])}>
          Guardar extensiones
        </Button>
      </div>
    </div>
  );
}

/** Configuración PHP de un sitio: se usa en la ficha del dominio y en la sección PHP. */
export function PhpSitePanel({ siteId, onChanged }: { siteId: string; onChanged?: () => void }) {
  const { can } = useAuth();
  const q = useQuery<PhpSiteDTO>(`/sites/${siteId}/php`);
  const [tab, setTab] = useState<'settings' | 'extensions'>('settings');
  const [revision, setRevision] = useState(0);
  const { run, busy } = useAction();

  const save = (key: string, fn: () => Promise<unknown>, msg: string) =>
    run(key, fn, msg).then(async (ok) => {
      if (!ok) return;
      await q.reload();
      setRevision((r) => r + 1);
      onChanged?.();
    });

  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  const data = q.data;
  return (
    <div className="stack">
      <Tabs
        value={tab}
        onChange={setTab}
        tabs={[
          { id: 'settings', label: 'Parámetros' },
          { id: 'extensions', label: 'Extensiones' },
        ]}
      />
      {!data.running && <Alert level="warning">El PHP de este sitio no responde: {data.error}</Alert>}
      {tab === 'settings' ? (
        <>
          <Limits data={data} />
          <PhpSettingsForm key={revision} data={data} busy={busy === 'settings'} disabled={!can('sites:write')} onSave={(phpSettings) => void save('settings', () => api.patch(`/sites/${siteId}`, { phpSettings }), 'Ajustes de PHP aplicados')} />
        </>
      ) : (
        <Extensions key={revision} data={data} busy={busy === 'ext'} disabled={!can('sites:write')} onSave={(disabled) => void save('ext', () => api.put(`/sites/${siteId}/php/extensions`, { disabled }), 'Extensiones aplicadas')} />
      )}
    </div>
  );
}

// ───────────── Administración del servidor ─────────────

function VersionCard({ v, write, reload }: { v: PhpAdminDTO['versions'][number]; write: boolean; reload: () => Promise<void> }) {
  const [off, setOff] = useState(() => new Set(v.modules.filter((m) => m.disabled).map((m) => m.name)));
  const [install, setInstall] = useState('');
  const { run, busy } = useAction();
  const openConsole = useInstallConsole();
  const toast = useToast();

  const report = (r: { failed: string[] }) => {
    if (r.failed.length) toast.error(`No se pudo aplicar en: ${r.failed.join(', ')}`);
  };

  return (
    <Card title={`PHP ${v.version}`} icon="cog" actions={<Badge>{v.sites} sitio(s) fijados a esta versión</Badge>}>
      {v.error ? (
        <Alert level="error">{v.error}</Alert>
      ) : (
        <div className="stack">
          <fieldset className="field">
            <legend className="small muted">Extensiones instaladas (marcada = disponible para los sitios)</legend>
            <div className="check-grid">
              {v.modules.map((m) => (
                <Checkbox
                  key={m.name}
                  label={
                    <span title={m.label}>
                      {m.name} <span className="small faint">{m.packageVersion ?? ''}</span>
                    </span>
                  }
                  checked={!off.has(m.name)}
                  onChange={(on) => {
                    if (!write) return;
                    const next = new Set(off);
                    if (on) next.delete(m.name);
                    else next.add(m.name);
                    setOff(next);
                  }}
                />
              ))}
            </div>
          </fieldset>
          <p className="small faint">Integradas en PHP (no se pueden quitar): {v.builtin.join(', ') || '—'}</p>
          {write && (
            <>
              <div className="row">
                <Button
                  variant="primary"
                  loading={busy === 'save'}
                  onClick={() =>
                    void run('save', async () => report(await api.put<{ failed: string[] }>(`/php/versions/${v.version}/extensions`, { disabled: [...off] })), 'Disponibilidad guardada y aplicada').then(reload)
                  }
                >
                  Guardar disponibilidad
                </Button>
                <span style={{ flex: 1 }} />
                <Select aria-label={`Extensión para instalar en PHP ${v.version}`} value={install} onChange={(e) => setInstall(e.target.value)} style={{ width: 260 }}>
                  <option value="">Instalar una extensión…</option>
                  {v.installable.map((x) => (
                    <option key={x.name} value={x.name}>
                      {x.name} — {x.label}
                    </option>
                  ))}
                </Select>
                <Button
                  icon="download"
                  disabled={!install}
                  loading={busy === 'install'}
                  onClick={() =>
                    void run('install', async () => {
                      const { taskId } = await api.post<{ taskId: string }>(`/php/versions/${v.version}/install`, { extension: install });
                      openConsole(taskId);
                      const t = await waitForTask(taskId);
                      if (t.status === 'failed') throw new Error(t.error ?? 'Falló la instalación');
                      setInstall('');
                    }, 'Extensión instalada').then(reload)
                  }
                >
                  Instalar
                </Button>
              </div>
            </>
          )}
        </div>
      )}
    </Card>
  );
}

function PhpServer() {
  const { can } = useAuth();
  const q = useQuery<PhpAdminDTO>('/php/admin');
  const { run, busy } = useAction();
  const toast = useToast();
  const write = can('software:write');
  if (q.error) return <ErrorBox error={q.error} onRetry={q.reload} />;
  if (!q.data) return <Loading />;
  return (
    <div className="stack">
      <Card title="Límite de subida del servidor" icon="upload">
        <p className="small muted" style={{ marginTop: 0 }}>
          Ningún sitio puede superar este valor, aunque su plan permita más. El máximo de DOGPANEL es 1 GB. Los límites por plan se definen en Planes.
        </p>
        <Select
          aria-label="Máximo de subida del servidor"
          value={q.data.serverMaxUploadMb}
          disabled={!write || busy === 'max'}
          style={{ width: 200 }}
          onChange={(e) =>
            void run('max', async () => {
              const r = await api.put<{ failed: string[] }>('/php/limits', { serverMaxUploadMb: Number(e.target.value) });
              if (r.failed.length) toast.error(`No se pudo aplicar en: ${r.failed.join(', ')}`);
              await q.reload();
            }, 'Límite aplicado')
          }
        >
          {UPLOAD_SIZES_MB.map((n) => (
            <option key={n} value={n}>
              {sizeText(n)}
            </option>
          ))}
        </Select>
      </Card>
      {q.data.versions.length === 0 ? (
        <Card>
          <Empty icon="cog" title="PHP no está instalado">
            Instálelo desde Software.
          </Empty>
        </Card>
      ) : (
        q.data.versions.map((v) => <VersionCard key={v.version + v.modules.length} v={v} write={write} reload={q.reload} />)
      )}
    </div>
  );
}

export function PhpPage() {
  const { can } = useAuth();
  const sites = useQuery<SiteDTO[]>('/sites');
  const [tab, setTab] = useState<'sites' | 'server'>('sites');
  const [selected, setSelected] = useState('');
  const php = (sites.data ?? []).filter((s) => SITE_TYPE_INFO[s.type].runtime === 'php');
  const siteId = selected || php[0]?.id || '';
  const admin = can('software:read');
  return (
    <div className="stack">
      <PageHead title="PHP" subtitle="Parámetros y extensiones de cada dominio." />
      {admin && (
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'sites', label: 'Por dominio' },
            { id: 'server', label: 'Servidor' },
          ]}
        />
      )}
      {admin && tab === 'server' ? (
        <PhpServer />
      ) : sites.error ? (
        <ErrorBox error={sites.error} onRetry={sites.reload} />
      ) : !sites.data ? (
        <Loading />
      ) : !php.length ? (
        <Card>
          <Empty icon="cog" title="No hay dominios con PHP">
            Cree un sitio de tipo PHP, WordPress o Laravel.
          </Empty>
        </Card>
      ) : (
        <Card
          title={php.find((s) => s.id === siteId)?.domain}
          actions={
            <Select aria-label="Dominio" value={siteId} onChange={(e) => setSelected(e.target.value)} style={{ width: 260 }}>
              {php.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.domain}
                </option>
              ))}
            </Select>
          }
        >
          <PhpSitePanel key={siteId} siteId={siteId} />
        </Card>
      )}
    </div>
  );
}
