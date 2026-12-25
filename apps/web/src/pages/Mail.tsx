import { useState, type FormEvent } from 'react';
import type { DomainDTO, MailboxDTO, SiteDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Button, Card, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, SecretReveal, Select } from '../components/ui';

interface DnsNeeded {
  records: Array<{ name: string; type: string; value: string; priority: number | null }>;
}

function MailboxModal({ box, domains, onClose, onDone }: { box: MailboxDTO | null; domains: string[]; onClose: () => void; onDone: (password: string | null) => void }) {
  const [user, setUser] = useState('');
  const [domain, setDomain] = useState(domains[0] ?? '');
  const [password, setPassword] = useState('');
  const [quota, setQuota] = useState(String(box?.quotaMb ?? 512));
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      let generated: string | null = null;
      if (box) await api.patch(`/mail/${box.id}`, { quotaMb: Number(quota), ...(password ? { password } : {}) });
      else {
        const r = await api.post<{ generatedPassword: string | null }>('/mail', {
          address: `${user.trim().toLowerCase()}@${domain}`,
          quotaMb: Number(quota),
          ...(password ? { password } : {}),
        });
        generated = r.generatedPassword;
      }
      onDone(generated);
      onClose();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={box ? box.address : 'Nuevo buzón'} onClose={onClose}>
      <form onSubmit={submit}>
        {!box && (
          <div className="form-grid">
            <Field label="Nombre">{(id) => <Input id={id} value={user} onChange={(e) => setUser(e.target.value)} required autoFocus placeholder="contacto" />}</Field>
            <Field label="Dominio">
              {(id) => (
                <Select id={id} value={domain} onChange={(e) => setDomain(e.target.value)}>
                  {domains.map((d) => (
                    <option key={d} value={d}>
                      @{d}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
          </div>
        )}
        <Field label={box ? 'Nueva contraseña (opcional)' : 'Contraseña'} hint={box ? 'Vacío = no cambiarla' : 'Vacío = se genera una segura'}>
          {(id) => <Input id={id} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={12} />}
        </Field>
        <Field label="Cuota (MB)">{(id) => <Input id={id} type="number" min={16} max={102400} value={quota} onChange={(e) => setQuota(e.target.value)} required />}</Field>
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

function DnsModal({ domain, onClose }: { domain: string; onClose: () => void }) {
  const q = useQuery<DnsNeeded>(`/mail/dns/${domain}`);
  return (
    <Modal title={`Registros DNS de ${domain}`} onClose={onClose} wide>
      <p className="muted small">Publique estos registros donde esté la zona del dominio (pestaña «Registros DNS» o su proveedor). Sin ellos el correo suele acabar en spam.</p>
      {q.error ? (
        <ErrorBox error={q.error} />
      ) : !q.data ? (
        <Loading />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Nombre</th>
                <th>Tipo</th>
                <th>Valor</th>
              </tr>
            </thead>
            <tbody>
              {q.data.records.map((r) => (
                <tr key={`${r.name}${r.type}`}>
                  <td className="mono">{r.name}</td>
                  <td>{r.type}</td>
                  <td className="mono small" style={{ wordBreak: 'break-all' }}>
                    {r.priority !== null && `${r.priority} `}
                    {r.value}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

export function MailPage() {
  const { can } = useAuth();
  const q = useQuery<{ installed: boolean; mailboxes: MailboxDTO[] }>('/mail');
  const sites = useQuery<SiteDTO[]>('/sites');
  const aliases = useQuery<DomainDTO[]>('/domains');
  const [editing, setEditing] = useState<MailboxDTO | 'new' | null>(null);
  const [del, setDel] = useState<MailboxDTO | null>(null);
  const [dns, setDns] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const domains = [...(sites.data?.map((s) => s.domain) ?? []), ...(aliases.data?.map((d) => d.name) ?? [])].filter((d) => !d.startsWith('www.'));
  const write = can('mail:write') && q.data?.installed;

  return (
    <div className="stack">
      <PageHead
        title="Correo"
        subtitle="Buzones de sus dominios (IMAP 993, envío SMTP 587 con STARTTLS)."
        actions={
          write && (
            <Button variant="primary" icon="plus" disabled={!domains.length} onClick={() => setEditing('new')}>
              Nuevo buzón
            </Button>
          )
        }
      />
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      {q.data && !q.data.installed && (
        <Alert level="warning" title="El servidor de correo no está instalado">
          El administrador puede añadirlo desde Software (necesita al menos 2 GB de RAM).
        </Alert>
      )}
      <Card flush>
        {!q.data ? (
          <Loading />
        ) : q.data.mailboxes.length === 0 ? (
          <Empty icon="mail" title="No hay buzones" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Dirección</th>
                  <th>Cuota</th>
                  <th>Creado</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.mailboxes.map((m) => (
                  <tr key={m.id}>
                    <td className="mono">{m.address}</td>
                    <td>{m.quotaMb} MB</td>
                    <td className="small muted">{fmtDate(m.createdAt)}</td>
                    <td className="actions">
                      {write && (
                        <>
                          <Button size="sm" onClick={() => setDns(m.address.split('@')[1]!)}>
                            Registros DNS
                          </Button>
                          <Button size="sm" variant="ghost" icon="edit" aria-label="Editar" onClick={() => setEditing(m)} />
                          <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(m)} />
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
      {editing && (
        <MailboxModal
          box={editing === 'new' ? null : editing}
          domains={domains}
          onClose={() => setEditing(null)}
          onDone={(password) => {
            if (password) setSecret(password);
            void q.reload();
          }}
        />
      )}
      {dns && <DnsModal domain={dns} onClose={() => setDns(null)} />}
      {secret && <SecretReveal secret={secret} onClose={() => setSecret(null)} />}
      {del && (
        <ConfirmDialog
          title="Eliminar buzón"
          danger
          typeToConfirm={del.address}
          message={`Se quitará ${del.address}. Ya no podrá entrar ni recibir correo.`}
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.del(`/mail/${del.id}`);
            await q.reload();
          }}
        />
      )}
    </div>
  );
}
