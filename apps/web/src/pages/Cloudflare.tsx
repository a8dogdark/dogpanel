import { useState, type FormEvent } from 'react';
import { CLOUDFLARE_STATUS_LABEL, type CloudflareDTO, type CloudflareZone, type SiteDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, ErrorBox, Field, Input, Loading, Select } from '../components/ui';

/** Conexión con Cloudflare del panel o de un sitio. El token se escribe aquí y no vuelve a salir del servidor. */
export function CloudflareCard({ base, title, write }: { base: string; title: string; write: boolean }) {
  const q = useQuery<CloudflareDTO>(base);
  const [token, setToken] = useState('');
  const [zones, setZones] = useState<CloudflareZone[] | null>(null);
  const [zoneId, setZoneId] = useState('');
  const [account, setAccount] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function act(fn: () => Promise<unknown>) {
    setErr(null);
    setBusy(true);
    try {
      await fn();
      q.reload();
    } catch (e) {
      setErr(errorMessage(e));
      q.reload();
    } finally {
      setBusy(false);
    }
  }

  function connect(e: FormEvent) {
    e.preventDefault();
    void act(async () => {
      await api.put(base, { token: token.trim() });
      setToken('');
      setZones(null);
    });
  }

  const d = q.data;
  const connected = d && d.status !== 'not_configured';
  const accounts = [...new Map((zones ?? []).map((z) => [z.accountId, z.accountName || z.accountId]))];

  return (
    <Card title={title} icon="globe">
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      {!d ? (
        !q.error && <Loading />
      ) : (
        <div className="stack">
          <dl className="kv">
            <dt>Estado</dt>
            <dd>
              <Badge plain>{CLOUDFLARE_STATUS_LABEL[d.status]}</Badge>
            </dd>
            {connected && (
              <>
                <dt>Token</dt>
                <dd className="mono">••••{d.tokenHint}</dd>
                <dt>Cuenta</dt>
                <dd>{d.accountName ?? 'Sin seleccionar'}</dd>
                <dt>Zona</dt>
                <dd>{d.zoneName ?? 'Sin seleccionar'}</dd>
                <dt>Última comprobación</dt>
                <dd>{d.checkedAt ? fmtDate(d.checkedAt) : '—'}</dd>
              </>
            )}
          </dl>
          <p className="small muted">
            DOGPANEL solo lee sus zonas: no modifica registros DNS, nameservers ni el proxy de Cloudflare. El token necesita únicamente el permiso
            «Zone → Zone → Read»{d.domain ? `, sobre la zona de ${d.domain}` : ''}.
          </p>
          {write && (
            <form onSubmit={connect}>
              <Field label={connected ? 'Sustituir API Token' : 'API Token'}>
                {(id) => <Input id={id} type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} required />}
              </Field>
              <Button type="submit" variant="primary" loading={busy}>
                Validar y guardar
              </Button>
            </form>
          )}
          {connected && (
            <div className="row">
              <Button
                loading={busy}
                onClick={() =>
                  void act(async () => {
                    const r = await api.get<{ zones: CloudflareZone[] }>(`${base}/zones`);
                    setZones(r.zones);
                    setAccount(r.zones[0]?.accountId ?? '');
                    setZoneId('');
                  })
                }
              >
                Ver cuentas y zonas
              </Button>
              {write && (
                <>
                  <Button loading={busy} onClick={() => void act(() => api.post(`${base}/check`))}>
                    Comprobar conexión
                  </Button>
                  <Button
                    variant="danger"
                    loading={busy}
                    onClick={() => {
                      if (window.confirm('¿Quitar la conexión? El token se borra de DOGPANEL; revóquelo también en Cloudflare.')) {
                        void act(async () => {
                          await api.del(base);
                          setZones(null);
                        });
                      }
                    }}
                  >
                    Quitar conexión
                  </Button>
                </>
              )}
            </div>
          )}
          {zones && zones.length === 0 && <Alert level="info">El token no alcanza ninguna zona que corresponda a este dominio.</Alert>}
          {zones && zones.length > 0 && (
            <div className="grid grid--2">
              <Field label="Cuenta">
                {(id) => (
                  <Select
                    id={id}
                    value={account}
                    onChange={(e) => {
                      setAccount(e.target.value);
                      setZoneId('');
                    }}
                  >
                    {accounts.map(([aid, name]) => (
                      <option key={aid} value={aid}>
                        {name}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <Field label="Zona">
                {(id) => (
                  <Select id={id} value={zoneId} onChange={(e) => setZoneId(e.target.value)} disabled={!write}>
                    <option value="">Elija una zona</option>
                    {zones
                      .filter((z) => z.accountId === account)
                      .map((z) => (
                        <option key={z.id} value={z.id}>
                          {z.name}
                        </option>
                      ))}
                  </Select>
                )}
              </Field>
              {write && (
                <Button variant="primary" disabled={!zoneId} loading={busy} onClick={() => void act(() => api.put(`${base}/zone`, { zoneId }))}>
                  Guardar zona
                </Button>
              )}
            </div>
          )}
          {err && <Alert level="error">{err}</Alert>}
        </div>
      )}
    </Card>
  );
}

/** Pestaña del propietario: una conexión independiente por sitio. */
export function SiteCloudflare({ sites }: { sites: SiteDTO[] }) {
  const { can } = useAuth();
  const [siteId, setSiteId] = useState(sites[0]?.id ?? '');
  if (!sites.length) return <Alert level="info">Cree primero un sitio para conectarlo con Cloudflare.</Alert>;
  return (
    <div className="stack">
      <Field label="Sitio">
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
      <CloudflareCard key={siteId} base={`/sites/${siteId}/cloudflare`} title="Cloudflare del sitio" write={can('domains:write')} />
    </div>
  );
}
