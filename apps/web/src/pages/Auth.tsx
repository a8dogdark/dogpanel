import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { checkPasswordPolicy } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Logo } from '../components/Icon';
import { Alert, Button, Field, Input } from '../components/ui';

export function LoginPage() {
  const { login } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [portal, setPortal] = useState(false);

  useEffect(() => {
    api
      .get<{ portal: boolean }>('/public/config')
      .then((c) => setPortal(c.portal))
      .catch(() => setPortal(false));
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await login(username, password);
    } catch (err) {
      setError(errorMessage(err));
      setPassword('');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth">
      <form className="card auth__card" onSubmit={submit} aria-label="Inicio de sesión">
        <div className="auth__brand">
          <Logo size={40} />
          <div>
            DOG<span>PANEL</span>
            <div className="small muted" style={{ letterSpacing: 0, fontWeight: 400 }}>
              {portal ? 'Área de clientes' : 'Administración del servidor'}
            </div>
          </div>
        </div>
        <Field label="Usuario">
          {(id) => <Input id={id} name="username" autoComplete="username" value={username} onChange={(e) => setUsername(e.target.value)} required autoFocus />}
        </Field>
        <Field label="Contraseña">
          {(id) => (
            <Input id={id} name="password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
          )}
        </Field>
        {error && (
          <div className="mb">
            <Alert level="error">{error}</Alert>
          </div>
        )}
        <Button type="submit" variant="primary" loading={busy} className="" style={{ width: '100%' }}>
          Iniciar sesión
        </Button>
        <p className="small muted" style={{ textAlign: 'center', margin: '14px 0 0' }}>
          ¿No tienes una cuenta? <Link to="/registro">Regístrate</Link>
        </p>
        {portal && (
          <p className="small muted" style={{ textAlign: 'center', margin: '6px 0 0' }}>
            <Link to="/">Ver planes</Link>
          </p>
        )}
      </form>
    </div>
  );
}

export function PasswordForm({ onDone }: { onDone?: () => void }) {
  const { me, refresh } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState(false);
  const [busy, setBusy] = useState(false);
  const policy = checkPasswordPolicy(next, me?.user.username);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (next !== confirm) return setError('Las contraseñas no coinciden');
    if (!policy.ok) return setError(policy.errors.join('. '));
    setBusy(true);
    try {
      await api.post('/auth/change-password', { currentPassword: current, newPassword: next });
      setOk(true);
      setCurrent('');
      setNext('');
      setConfirm('');
      await refresh();
      onDone?.();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit}>
      <Field label="Contraseña actual">
        {(id) => <Input id={id} type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />}
      </Field>
      <Field label="Nueva contraseña" hint="Mínimo 6 caracteres, con mayúscula, minúscula, número y símbolo." error={next && !policy.ok ? policy.errors[0] : null}>
        {(id) => <Input id={id} type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} required />}
      </Field>
      <Field label="Confirmar nueva contraseña" error={confirm && confirm !== next ? 'No coincide' : null}>
        {(id) => <Input id={id} type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />}
      </Field>
      {error && (
        <div className="mb">
          <Alert level="error">{error}</Alert>
        </div>
      )}
      {ok && (
        <div className="mb">
          <Alert level="info">Contraseña actualizada. Se cerraron las demás sesiones.</Alert>
        </div>
      )}
      <div className="form-actions">
        <Button type="submit" variant="primary" loading={busy}>
          Cambiar contraseña
        </Button>
      </div>
    </form>
  );
}

export function ChangePasswordPage({ forced }: { forced?: boolean }) {
  const { logout } = useAuth();
  return (
    <div className="auth">
      <div className="card auth__card">
        <div className="auth__brand">
          <Logo size={40} />
          <div>
            DOG<span>PANEL</span>
          </div>
        </div>
        {forced && (
          <div className="mb">
            <Alert level="warning" title="Cambio de contraseña obligatorio">
              Debe establecer una nueva contraseña antes de continuar.
            </Alert>
          </div>
        )}
        <PasswordForm />
        <Button variant="ghost" icon="logout" onClick={() => void logout()}>
          Cerrar sesión
        </Button>
      </div>
    </div>
  );
}
