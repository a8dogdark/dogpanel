import { useState, type FormEvent } from 'react';
import { DNS_RECORD_TYPES, type DnsRecordDTO, type DomainDTO, type SiteDTO, type VersionsDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery, waitForTask } from '../lib/hooks';
import { Alert, Badge, Button, Card, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, Select, Tabs, Textarea, useAction, useToast } from '../components/ui';

function AddDomainModal({ sites, onClose, onDone }: { sites: SiteDTO[]; onClose: () => void; onDone: () => void }) {
  const [siteId, setSiteId] = useState(sites[0]?.id ?? '');
  const [kind, setKind] = useState<'alias' | 'subdomain'>('alias');
  const [name, setName] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const site = sites.find((s) => s.id === siteId);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api.post('/domains', { siteId, name: name.trim().toLowerCase(), kind });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="Añadir dominio" onClose={onClose}>
      <form onSubmit={submit}>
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
        <Field label="Tipo">
          {(id) => (
            <Select id={id} value={kind} onChange={(e) => setKind(e.target.value as 'alias')}>
              <option value="alias">Alias (otro dominio que sirve el mismo sitio, ej. www)</option>
              <option value="subdomain">Subdominio del sitio</option>
            </Select>
          )}
        </Field>
        <Field label="Nombre" hint={kind === 'subdomain' && site ? `Debe terminar en .${site.domain}` : 'Ej.: www.ejemplo.com'}>
          {(id) => <Input id={id} value={name} onChange={(e) => setName(e.target.value)} required placeholder={site ? `www.${site.domain}` : ''} />}
        </Field>
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy}>
            Añadir
          </Button>
        </div>
      </form>
    </Modal>
  );
}

function DnsTab() {
  const { can } = useAuth();
  const sites = useQuery<SiteDTO[]>('/sites');
  const versions = useQuery<VersionsDTO>('/versions');
  const [zone, setZone] = useState('');
  const activeZone = zone || sites.data?.[0]?.domain || '';
  const q = useQuery<DnsRecordDTO[]>(activeZone ? `/dns?zone=${encodeURIComponent(activeZone)}` : null);
  const [form, setForm] = useState({ name: '@', type: 'A', value: '', ttl: '3600', priority: '' });
  const { run, busy } = useAction();

  return (
    <div className="stack">
      {versions.data && (
        <Alert level="info" title="Zona DNS">
          {versions.data.components.DNS
            ? 'Este servidor publica las zonas. Para que internet las use, delegue el dominio a sus servidores de nombres en el registrador.'
            : 'Este servidor no tiene DNS instalado: los registros se guardan y puede exportar la zona en formato BIND para su proveedor (Cloudflare, registrador, etc.).'}
        </Alert>
      )}
      <div className="row">
        <Field label="Zona">
          {(id) => (
            <Input id={id} list="zones" value={activeZone} onChange={(e) => setZone(e.target.value.toLowerCase())} placeholder="ejemplo.com" />
          )}
        </Field>
        <datalist id="zones">
          {sites.data?.map((s) => (
            <option key={s.id} value={s.domain} />
          ))}
        </datalist>
        {activeZone && (
          <a className="btn" href={`/api/dns/export/${encodeURIComponent(activeZone)}`} download>
            Exportar zona
          </a>
        )}
      </div>
      {can('dns:write') && activeZone && (
        <Card title="Nuevo registro">
          <form
            className="row"
            style={{ alignItems: 'flex-end' }}
            onSubmit={(e) => {
              e.preventDefault();
              void run(
                'add',
                () =>
                  api.post('/dns', {
                    zone: activeZone,
                    name: form.name,
                    type: form.type,
                    value: form.value,
                    ttl: Number(form.ttl),
                    priority: form.priority ? Number(form.priority) : null,
                  }),
                'Registro añadido',
              ).then((ok) => ok && (setForm({ ...form, value: '' }), void q.reload()));
            }}
          >
            <Field label="Nombre">{(id) => <Input id={id} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} style={{ width: 140 }} />}</Field>
            <Field label="Tipo">
              {(id) => (
                <Select id={id} value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })} style={{ width: 100 }}>
                  {DNS_RECORD_TYPES.map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Valor">{(id) => <Input id={id} value={form.value} onChange={(e) => setForm({ ...form, value: e.target.value })} required style={{ width: 260 }} />}</Field>
            <Field label="TTL">{(id) => <Input id={id} type="number" value={form.ttl} onChange={(e) => setForm({ ...form, ttl: e.target.value })} style={{ width: 100 }} />}</Field>
            {(form.type === 'MX' || form.type === 'SRV') && (
              <Field label="Prioridad">
                {(id) => <Input id={id} type="number" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} style={{ width: 90 }} />}
              </Field>
            )}
            <div className="field">
              <Button type="submit" variant="primary" icon="plus" loading={busy === 'add'}>
                Añadir
              </Button>
            </div>
          </form>
        </Card>
      )}
      <Card flush>
        {q.error && <ErrorBox error={q.error} />}
        {!activeZone ? (
          <Empty title="Indique una zona" />
        ) : !q.data ? (
          <Loading />
        ) : q.data.length === 0 ? (
          <Empty icon="dns" title="Sin registros en esta zona" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Nombre</th>
                  <th>Tipo</th>
                  <th>Valor</th>
                  <th>TTL</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((r) => (
                  <tr key={r.id}>
                    <td className="mono">{r.name}</td>
                    <td>
                      <Badge plain>{r.type}</Badge>
                    </td>
                    <td className="mono small">
                      {r.priority !== null && `${r.priority} `}
                      {r.value}
                    </td>
                    <td>{r.ttl}</td>
                    <td className="actions">
                      {can('dns:write') && (
                        <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => void run('del', () => api.del(`/dns/${r.id}`), 'Registro eliminado').then(() => q.reload())} />
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

export function DomainsPage() {
  const { can } = useAuth();
  const [tab, setTab] = useState<'domains' | 'dns'>('domains');
  const sites = useQuery<SiteDTO[]>('/sites');
  const q = useQuery<DomainDTO[]>('/domains');
  const [adding, setAdding] = useState(false);
  const [del, setDel] = useState<DomainDTO | null>(null);

  return (
    <div className="stack">
      <PageHead
        title={can('dns:read') ? 'Dominios y DNS' : 'Dominios'}
        subtitle={can('dns:read') ? 'Dominios principales, alias, subdominios y registros DNS.' : 'Subdominios y alias de sus sitios.'}
        actions={
          tab === 'domains' &&
          can('domains:write') && (
            <Button variant="primary" icon="plus" disabled={!sites.data?.length} onClick={() => setAdding(true)}>
              Añadir dominio
            </Button>
          )
        }
      />
      {can('dns:read') && (
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'domains', label: 'Dominios' },
            { id: 'dns', label: 'Registros DNS' },
          ]}
        />
      )}
      {tab === 'dns' && can('dns:read') ? (
        <DnsTab />
      ) : (
        <Card flush>
          {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
          {!q.data || !sites.data ? (
            <Loading />
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Dominio</th>
                    <th>Tipo</th>
                    <th>Sitio</th>
                    <th>SSL</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {sites.data.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <strong>{s.domain}</strong>
                      </td>
                      <td>
                        <Badge tone="brand">Principal</Badge>
                      </td>
                      <td>{s.domain}</td>
                      <td>{s.sslEnabled ? <Badge tone="ok">Sí</Badge> : <Badge>No</Badge>}</td>
                      <td />
                    </tr>
                  ))}
                  {q.data.map((d) => (
                    <tr key={d.id}>
                      <td>{d.name}</td>
                      <td>
                        <Badge tone="info">{d.kind === 'alias' ? 'Alias' : 'Subdominio'}</Badge>
                      </td>
                      <td>{d.siteDomain}</td>
                      <td className="small muted">reemitir certificado para incluirlo</td>
                      <td className="actions">
                        {can('domains:write') && <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(d)} />}
                      </td>
                    </tr>
                  ))}
                  {sites.data.length === 0 && (
                    <tr>
                      <td colSpan={5}>
                        <Empty icon="globe" title="Sin dominios">
                          Los dominios se crean junto con los sitios.
                        </Empty>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {adding && sites.data && <AddDomainModal sites={sites.data} onClose={() => setAdding(false)} onDone={() => (void q.reload(), void sites.reload())} />}
      {del && (
        <ConfirmDialog
          title="Eliminar dominio"
          danger
          message={`Se quitará ${del.name} de la configuración de ${del.siteDomain} y se recargará Nginx.`}
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.del(`/domains/${del.id}`);
            await q.reload();
          }}
        />
      )}
    </div>
  );
}

// ───────────── SSL ─────────────

interface SslRow {
  siteId: string;
  domain: string;
  aliases: string[];
  sslEnabled: boolean;
  certPath: string | null;
  expiresAt: string | null;
  daysLeft: number | null;
  custom: boolean;
}

function CustomCertModal({ row, onClose, onDone }: { row: SslRow; onClose: () => void; onDone: () => void }) {
  const [certificate, setCertificate] = useState('');
  const [privateKey, setPrivateKey] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api.post(`/ssl/${row.siteId}/custom`, { certificate, privateKey });
      onDone();
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title={`Certificado propio para ${row.domain}`} onClose={onClose} wide>
      <form onSubmit={submit}>
        <Field label="Certificado y cadena intermedia (PEM)">
          {(id) => <Textarea id={id} className="mono" rows={8} value={certificate} onChange={(e) => setCertificate(e.target.value)} required placeholder="-----BEGIN CERTIFICATE-----" />}
        </Field>
        <Field label="Clave privada (PEM, sin contraseña)" hint="Se guarda solo en el servidor, legible únicamente por el sistema. No se vuelve a mostrar.">
          {(id) => <Textarea id={id} className="mono" rows={8} value={privateKey} onChange={(e) => setPrivateKey(e.target.value)} required autoComplete="off" spellCheck={false} />}
        </Field>
        {err && <Alert level="error">{err}</Alert>}
        <div className="form-actions">
          <Button onClick={onClose}>Cancelar</Button>
          <Button type="submit" variant="primary" loading={busy}>
            Instalar certificado
          </Button>
        </div>
      </form>
    </Modal>
  );
}

export function SslPage() {
  const { can } = useAuth();
  const q = useQuery<SslRow[]>('/ssl');
  const [issue, setIssue] = useState<SslRow | null>(null);
  const [email, setEmail] = useState('');
  const [custom, setCustom] = useState<SslRow | null>(null);
  const { run, busy } = useAction();
  const toast = useToast();

  const doIssue = async (row: SslRow) => {
    const { taskId } = await api.post<{ taskId: string }>(`/ssl/${row.siteId}/issue`, { email: email || null });
    toast.info(`Solicitando certificado para ${row.domain}…`);
    const t = await waitForTask(taskId);
    if (t.status === 'failed') throw new Error(t.error ?? 'Error al emitir el certificado');
    const r = t.result as { dryRun?: boolean; note?: string } | null;
    if (r?.dryRun) toast.info(r.note ?? 'Modo sandbox');
    await q.reload();
  };

  return (
    <div className="stack">
      <PageHead
        title="SSL / TLS"
        subtitle="Certificados Let's Encrypt (certbot, validación HTTP-01) con renovación automática."
        actions={
          can('ssl:renew') && (
            <Button
              icon="refresh"
              loading={busy === 'renew'}
              onClick={() =>
                void run('renew', async () => {
                  const { taskId } = await api.post<{ taskId: string }>('/ssl/renew');
                  const t = await waitForTask(taskId);
                  if (t.status === 'failed') throw new Error(t.error ?? 'Error');
                }, 'Renovación completada')
              }
            >
              Renovar ahora
            </Button>
          )
        }
      />
      <Alert level="info">
        Requisitos: el dominio (y sus alias) debe apuntar por DNS a la IP pública de este servidor y el puerto 80 debe estar accesible desde Internet.
        La renovación automática la gestiona el temporizador de certbot del sistema; Nginx se recarga tras cada renovación.
      </Alert>
      <Card flush>
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          <Loading />
        ) : q.data.length === 0 ? (
          <Empty icon="lock" title="No hay sitios" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Sitio</th>
                  <th>Estado</th>
                  <th>Expira</th>
                  <th>Certificado</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((r) => (
                  <tr key={r.siteId}>
                    <td>
                      <strong>{r.domain}</strong>
                      {r.aliases.length > 0 && <div className="small faint">{r.aliases.join(', ')}</div>}
                    </td>
                    <td>
                      {r.sslEnabled ? (
                        <Badge tone={r.daysLeft !== null && r.daysLeft < 14 ? 'warn' : 'ok'}>{r.custom ? 'Activo (propio)' : 'Activo'}</Badge>
                      ) : (
                        <Badge>Sin SSL</Badge>
                      )}
                    </td>
                    <td>
                      {r.expiresAt ? (
                        <>
                          {fmtDate(r.expiresAt)} <span className="faint small">({r.daysLeft} días)</span>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="mono small truncate">{r.certPath ?? '—'}</td>
                    <td className="actions">
                      {can('ssl:write') && (
                        <div className="row" style={{ justifyContent: 'flex-end' }}>
                          <Button size="sm" icon="lock" onClick={() => setIssue(r)}>
                            {r.sslEnabled ? 'Reemitir' : 'Emitir'}
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setCustom(r)}>
                            Certificado propio
                          </Button>
                          {r.sslEnabled && (
                            <>
                              <Button size="sm" icon="refresh" loading={busy === `ref${r.siteId}`} onClick={() => void run(`ref${r.siteId}`, () => api.post(`/ssl/${r.siteId}/refresh`).then(q.reload), 'Estado actualizado')}>
                                Verificar
                              </Button>
                              <Button size="sm" variant="ghost" loading={busy === `dis${r.siteId}`} onClick={() => void run(`dis${r.siteId}`, () => api.post(`/ssl/${r.siteId}/disable`).then(q.reload), 'HTTPS desactivado')}>
                                Desactivar
                              </Button>
                            </>
                          )}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {custom && <CustomCertModal row={custom} onClose={() => setCustom(null)} onDone={() => void q.reload()} />}
      {issue && (
        <ConfirmDialog
          title={`Certificado para ${issue.domain}`}
          confirmLabel="Solicitar certificado"
          message={<span>Se solicitará a Let&apos;s Encrypt un certificado para: {[issue.domain, ...issue.aliases].join(', ')}.</span>}
          onClose={() => setIssue(null)}
          onConfirm={() => doIssue(issue)}
        >
          <Field label="Email de contacto (opcional, para avisos de expiración)">
            {(id) => <Input id={id} type="email" value={email} onChange={(e) => setEmail(e.target.value)} />}
          </Field>
        </ConfirmDialog>
      )}
    </div>
  );
}
