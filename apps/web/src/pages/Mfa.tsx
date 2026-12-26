import { useEffect, useState, type FormEvent } from 'react';
import type { MfaStatusDTO, MfaUserDTO } from '@dogpanel/shared';
import { api, errorMessage, setCsrfToken } from '../lib/api';
import { useAuth } from '../lib/auth';
import { fmtDate, useQuery } from '../lib/hooks';
import { Logo } from '../components/Icon';
import { Alert, Badge, Button, Card, ErrorBox, Field, Input, Loading, Modal } from '../components/ui';

function CodeInput({ value, onChange, label = 'Código de 6 dígitos' }: { value: string; onChange: (v: string) => void; label?: string }) {
  return (
    <Field label={label}>
      {(id) => (
        <Input
          id={id}
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="\d{6}"
          maxLength={6}
          value={value}
          onChange={(e) => onChange(e.target.value.replace(/\D/g, ''))}
          required
          autoFocus
        />
      )}
    </Field>
  );
}

/** Los códigos solo existen en esta pantalla: después nadie puede volver a consultarlos. */
function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const text = `Códigos de recuperación de DogPanel (cada uno sirve una sola vez)\n\n${codes.join('\n')}\n`;
  function download() {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'dogpanel-codigos-recuperacion.txt';
    a.click();
    URL.revokeObjectURL(url);
  }
  return (
    <div>
      <Alert level="warning" title="Guarde estos códigos ahora">
        Se muestran una sola vez. Si pierde el teléfono, son su forma de entrar.
      </Alert>
      <pre className="recovery-codes" aria-label="Códigos de recuperación">
        {codes.join('\n')}
      </pre>
      <div className="row">
        <Button size="sm" onClick={() => void navigator.clipboard?.writeText(text).then(() => setCopied(true))}>
          {copied ? 'Copiados' : 'Copiar'}
        </Button>
        <Button size="sm" icon="download" onClick={download}>
          Descargar
        </Button>
      </div>
      <label className="row mt">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> He guardado los códigos en un lugar seguro
      </label>
      <div className="form-actions">
        <Button variant="primary" disabled={!saved} onClick={onDone}>
          Continuar
        </Button>
      </div>
    </div>
  );
}

function Setup({ onEnabled }: { onEnabled: (codes: string[]) => void }) {
  const [qr, setQr] = useState<{ qr: string; account: string } | null>(null);
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .post<{ qr: string; account: string }>('/auth/mfa/setup')
      .then(setQr)
      .catch((e: unknown) => setError(errorMessage(e)));
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ recoveryCodes: string[]; csrfToken: string }>('/auth/mfa/enable', { code });
      setCsrfToken(r.csrfToken);
      onEnabled(r.recoveryCodes);
    } catch (err) {
      setError(errorMessage(err));
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <p className="small">
        El doble factor es obligatorio. Escanee este código con Google Authenticator, Microsoft Authenticator, Aegis u otra aplicación TOTP y escriba el número que
        le muestre.
      </p>
      {qr ? (
        <div style={{ textAlign: 'center' }}>
          <img className="mfa-qr" src={qr.qr} alt="Código QR para registrar la cuenta en la aplicación autenticadora" />
          <div className="small muted">Cuenta: DogPanel ({qr.account})</div>
        </div>
      ) : (
        !error && <Loading />
      )}
      <CodeInput value={code} onChange={setCode} />
      {error && <Alert level="error">{error}</Alert>}
      <Button type="submit" variant="primary" loading={busy} disabled={code.length !== 6} style={{ width: '100%' }}>
        Activar doble factor
      </Button>
    </form>
  );
}

function Verify() {
  const { refresh } = useAuth();
  const [recovery, setRecovery] = useState(false);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ csrfToken: string }>('/auth/mfa/verify', recovery ? { recoveryCode: value.trim() } : { code: value });
      setCsrfToken(r.csrfToken);
      await refresh();
    } catch (err) {
      setError(errorMessage(err));
      setValue('');
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} aria-label="Segundo factor">
      {recovery ? (
        <Field label="Código de recuperación">{(id) => <Input id={id} value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" required autoFocus />}</Field>
      ) : (
        <CodeInput value={value} onChange={setValue} />
      )}
      {error && (
        <div className="mb">
          <Alert level="error">{error}</Alert>
        </div>
      )}
      <Button type="submit" variant="primary" loading={busy} style={{ width: '100%' }}>
        Verificar
      </Button>
      <Button
        variant="ghost"
        onClick={() => {
          setRecovery(!recovery);
          setValue('');
          setError(null);
        }}
      >
        {recovery ? 'Usar la aplicación autenticadora' : 'He perdido el teléfono: usar un código de recuperación'}
      </Button>
    </form>
  );
}

export function MfaPage() {
  const { me, refresh, logout } = useAuth();
  const [codes, setCodes] = useState<string[] | null>(null);
  return (
    <div className="auth">
      <div className="card auth__card">
        <div className="auth__brand">
          <Logo size={40} />
          <div>
            DOG<span>PANEL</span>
            <div className="small muted" style={{ letterSpacing: 0, fontWeight: 400 }}>
              Verificación en dos pasos
            </div>
          </div>
        </div>
        {codes ? <RecoveryCodes codes={codes} onDone={() => void refresh()} /> : me?.mfa === 'setup' ? <Setup onEnabled={setCodes} /> : <Verify />}
        {!codes && (
          <Button variant="ghost" icon="logout" onClick={() => void logout()}>
            Cancelar y salir
          </Button>
        )}
      </div>
    </div>
  );
}

export function SecurityNotices() {
  const { me, refresh } = useAuth();
  if (!me?.notices?.length) return null;
  return (
    <div className="mb">
      <Alert level="warning" title="Avisos de seguridad">
        {me.notices.map((n) => (
          <div key={n.id}>{n.message}</div>
        ))}
        <Button size="sm" onClick={() => void api.post('/auth/notices/read').then(refresh)}>
          Entendido
        </Button>
      </Alert>
    </div>
  );
}

/** Ajustes propios: estado, códigos nuevos y revocar el autenticador (siempre con contraseña y código). */
export function MfaSettings() {
  const { refresh } = useAuth();
  const q = useQuery<MfaStatusDTO>('/auth/mfa/status');
  const [action, setAction] = useState<'codes' | 'revoke' | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const close = () => {
    setAction(null);
    setCodes(null);
    setPassword('');
    setCode('');
    setError(null);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (action === 'codes') {
        setCodes((await api.post<{ recoveryCodes: string[] }>('/auth/mfa/recovery-codes', { password, code })).recoveryCodes);
        await q.reload();
      } else {
        await api.post('/auth/mfa/revoke', { password, code });
        await refresh();
      }
    } catch (err) {
      setError(errorMessage(err));
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Doble factor" icon="lock">
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      {q.data && (
        <dl className="kv">
          <dt>Estado</dt>
          <dd>
            <Badge tone="ok">Activado</Badge> {q.data.enabledAt && <span className="small muted">desde {fmtDate(q.data.enabledAt)}</span>}
          </dd>
          <dt>Códigos sin usar</dt>
          <dd>{q.data.recoveryRemaining}</dd>
        </dl>
      )}
      <div className="row mt">
        <Button size="sm" onClick={() => setAction('codes')}>
          Generar códigos nuevos
        </Button>
        <Button size="sm" variant="danger" onClick={() => setAction('revoke')}>
          Revocar mi autenticador
        </Button>
      </div>
      {action && (
        <Modal title={action === 'codes' ? 'Generar códigos de recuperación' : 'Revocar mi autenticador'} onClose={close}>
          {codes ? (
            <RecoveryCodes codes={codes} onDone={close} />
          ) : (
            <form onSubmit={submit}>
              <p className="small muted">
                {action === 'codes' ? 'Los códigos anteriores dejarán de valer.' : 'Se cerrarán sus sesiones y tendrá que registrar un autenticador al volver a entrar.'}
              </p>
              <Field label="Contraseña">{(id) => <Input id={id} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />}</Field>
              <CodeInput value={code} onChange={setCode} />
              {error && <Alert level="error">{error}</Alert>}
              <div className="form-actions">
                <Button onClick={close}>Cancelar</Button>
                <Button type="submit" variant="primary" loading={busy} disabled={code.length !== 6}>
                  Confirmar
                </Button>
              </div>
            </form>
          )}
        </Modal>
      )}
    </Card>
  );
}

/** Para administradores: quién tiene 2FA y restablecerlo. */
export function MfaUsers() {
  const { can, me } = useAuth();
  const q = useQuery<MfaUserDTO[]>('/mfa/users');
  const [target, setTarget] = useState<MfaUserDTO | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const close = () => {
    setTarget(null);
    setPassword('');
    setCode('');
    setReason('');
    setError(null);
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api.post(`/mfa/users/${target!.id}/reset`, { password, code, reason });
      close();
      await q.reload();
    } catch (err) {
      setError(errorMessage(err));
      setCode('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Doble factor de los usuarios" icon="lock" flush>
      {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
      {!q.data ? (
        !q.error && <Loading />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Usuario</th>
                <th>Rol</th>
                <th>Doble factor</th>
                <th>Activado</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.map((u) => (
                <tr key={u.id}>
                  <td>{u.username}</td>
                  <td>{u.role}</td>
                  <td>{u.enabledAt ? <Badge tone="ok">configurado</Badge> : <Badge tone="warn">pendiente</Badge>}</td>
                  <td className="small">{u.enabledAt ? fmtDate(u.enabledAt) : '—'}</td>
                  <td className="actions">
                    {can('users:write') && u.id !== me?.user.id && u.enabledAt && (
                      <Button size="sm" onClick={() => setTarget(u)}>
                        Restablecer
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {target && (
        <Modal title={`Restablecer el doble factor de ${target.username}`} onClose={close}>
          <form onSubmit={submit}>
            <p className="small muted">
              Compruebe antes que quien lo pide es esa persona. Se cerrarán sus sesiones, registrará un autenticador nuevo al entrar, verá un aviso y quedará en la
              auditoría.
            </p>
            <Field label="Motivo">{(id) => <Input id={id} value={reason} onChange={(e) => setReason(e.target.value)} required minLength={5} />}</Field>
            <Field label="Su contraseña de administrador">
              {(id) => <Input id={id} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />}
            </Field>
            <CodeInput value={code} onChange={setCode} label="Su código de 6 dígitos" />
            {error && <Alert level="error">{error}</Alert>}
            <div className="form-actions">
              <Button onClick={close}>Cancelar</Button>
              <Button type="submit" variant="danger" loading={busy} disabled={code.length !== 6}>
                Restablecer
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </Card>
  );
}
