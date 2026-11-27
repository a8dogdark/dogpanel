import { useState, type FormEvent } from 'react';
import type { SftpAccountDTO, SiteDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Alert, Badge, Button, Card, Checkbox, ConfirmDialog, Empty, ErrorBox, Field, Input, Loading, Modal, PageHead, SecretReveal, Select, useAction } from '../components/ui';

export function SftpPage() {
  const { can } = useAuth();
  const q = useQuery<SftpAccountDTO[]>('/sftp');
  const sites = useQuery<SiteDTO[]>('/sites');
  const [creating, setCreating] = useState(false);
  const [username, setUsername] = useState('');
  const [siteId, setSiteId] = useState('');
  const [password, setPassword] = useState('');
  const [generate, setGenerate] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [secret, setSecret] = useState<string | null>(null);
  const [del, setDel] = useState<SftpAccountDTO | null>(null);
  const { run, busy } = useAction();
  const write = can('sftp:write');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    try {
      const r = await api.post<{ generatedPassword: string | null }>('/sftp', {
        username,
        siteId: siteId || sites.data?.[0]?.id,
        ...(generate ? { generate: true } : { password }),
      });
      setCreating(false);
      setUsername('');
      setPassword('');
      if (r.generatedPassword) setSecret(r.generatedPassword);
      await q.reload();
    } catch (ex) {
      setErr(errorMessage(ex));
    }
  }

  return (
    <div className="stack">
      <PageHead
        title="Cuentas SFTP"
        subtitle="Acceso por SFTP enjaulado (chroot) a la carpeta de un sitio. Sin shell ni reenvío de puertos."
        actions={
          write && (
            <Button variant="primary" icon="plus" disabled={!sites.data?.length} onClick={() => setCreating(true)}>
              Nueva cuenta
            </Button>
          )
        }
      />
      <Alert level="info" title="Por qué SFTP y no FTP">
        FTP transmite credenciales en texto plano. DOGPANEL usa SFTP (sobre SSH, puerto 22): el usuario solo ve la carpeta de su sitio y escribe en
        public/ y app/. Conéctese con FileZilla, WinSCP o <code>sftp usuario@servidor</code>.
      </Alert>
      <Card flush>
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data ? (
          <Loading />
        ) : q.data.length === 0 ? (
          <Empty icon="key" title="No hay cuentas SFTP" />
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Usuario</th>
                  <th>Sitio</th>
                  <th>Estado</th>
                  <th>Creada</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {q.data.map((a) => (
                  <tr key={a.id}>
                    <td className="mono">{a.username}</td>
                    <td>{a.siteDomain}</td>
                    <td>{a.enabled ? <Badge tone="ok">Activa</Badge> : <Badge tone="warn">Bloqueada</Badge>}</td>
                    <td className="small muted">{fmtDate(a.createdAt)}</td>
                    <td className="actions">
                      {write && (
                        <>
                          <Button
                            size="sm"
                            icon="refresh"
                            loading={busy === `pw${a.id}`}
                            onClick={() =>
                              void run(`pw${a.id}`, async () => {
                                const r = await api.post<{ generatedPassword: string }>(`/sftp/${a.id}/password`, { generate: true });
                                setSecret(r.generatedPassword);
                              })
                            }
                          >
                            Nueva contraseña
                          </Button>
                          <Button
                            size="sm"
                            icon={a.enabled ? 'lock' : 'check'}
                            loading={busy === `st${a.id}`}
                            onClick={() => void run(`st${a.id}`, () => api.post(`/sftp/${a.id}/${a.enabled ? 'disable' : 'enable'}`), a.enabled ? 'Cuenta bloqueada' : 'Cuenta activada').then(() => q.reload())}
                          >
                            {a.enabled ? 'Bloquear' : 'Activar'}
                          </Button>
                          <Button size="sm" variant="ghost" icon="trash" aria-label="Eliminar" onClick={() => setDel(a)} />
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
      {creating && (
        <Modal title="Nueva cuenta SFTP" onClose={() => setCreating(false)}>
          <form onSubmit={submit}>
            <Field label="Usuario" hint="Minúsculas, números, _ y -. El prefijo dp_ está reservado.">
              {(id) => <Input id={id} value={username} onChange={(e) => setUsername(e.target.value.toLowerCase())} pattern="[a-z_][a-z0-9_-]{0,30}" required className="mono" />}
            </Field>
            <Field label="Sitio">
              {(id) => (
                <Select id={id} value={siteId} onChange={(e) => setSiteId(e.target.value)}>
                  {sites.data?.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.domain}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <div className="field">
              <Checkbox label="Generar contraseña segura" checked={generate} onChange={setGenerate} />
            </div>
            {!generate && (
              <Field label="Contraseña" hint="Mínimo 12 caracteres; sin comillas, espacios ni barras invertidas.">
                {(id) => <Input id={id} type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={12} required />}
              </Field>
            )}
            {err && <Alert level="error">{err}</Alert>}
            <div className="form-actions">
              <Button onClick={() => setCreating(false)}>Cancelar</Button>
              <Button type="submit" variant="primary">
                Crear cuenta
              </Button>
            </div>
          </form>
        </Modal>
      )}
      {del && (
        <ConfirmDialog
          title="Eliminar cuenta SFTP"
          danger
          message={`Se eliminará el usuario del sistema ${del.username}. Los archivos del sitio no se tocan.`}
          onClose={() => setDel(null)}
          onConfirm={async () => {
            await api.del(`/sftp/${del.id}`);
            await q.reload();
          }}
        />
      )}
      {secret && <SecretReveal secret={secret} onClose={() => setSecret(null)} />}
    </div>
  );
}
