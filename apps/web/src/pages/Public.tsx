import { useState, type FormEvent, type ReactNode } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import type { PlanLimits, PublicConfigDTO, PublicOrderDTO, PublicPlanDTO, SignupResultDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useQuery } from '../lib/hooks';
import { Icon, Logo } from '../components/Icon';
import { Alert, Badge, Button, Card, ErrorBox, Field, Input, Loading } from '../components/ui';
import { LoginPage } from './Auth';

export function money(cents: number, currency: string): string {
  if (cents === 0) return 'Gratis';
  return new Intl.NumberFormat('es', { style: 'currency', currency, maximumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
}

export const periodText = (p: 'monthly' | 'yearly') => (p === 'yearly' ? 'año' : 'mes');

/** Características de un plan, en lenguaje claro, a partir de sus límites. */
export function planFeatures(p: PlanLimits): string[] {
  const cnt = (v: number | null, one: string, many: string) => (v === null ? `${many} ilimitados` : `${v.toLocaleString('es')} ${v === 1 ? one : many}`);
  const disk = p.diskMb === null ? 'Espacio en disco ilimitado' : p.diskMb >= 1024 ? `${(p.diskMb / 1024).toLocaleString('es', { maximumFractionDigits: 1 })} GB de disco` : `${p.diskMb} MB de disco`;
  const list = [
    disk,
    cnt(p.maxSites, 'sitio web', 'sitios web'),
    cnt(p.maxSubdomains, 'subdominio o alias', 'subdominios y alias'),
    cnt(p.maxDatabases, 'base de datos', 'bases de datos'),
    cnt(p.maxSftp, 'cuenta SFTP', 'cuentas SFTP'),
    cnt(p.maxCron, 'tarea cron', 'tareas cron'),
    'Certificados SSL gratuitos',
  ];
  return list.map((t) => t.charAt(0).toUpperCase() + t.slice(1));
}

function PublicShell({ children }: { children: ReactNode }) {
  const { me } = useAuth();
  return (
    <div className="public">
      <header className="public__bar">
        <Link to="/" className="public__brand">
          <Logo size={34} />
          <span>
            DOG<b>PANEL</b>
          </span>
        </Link>
        <nav className="public__nav">
          <Link to="/">Planes</Link>
          <Link className="btn btn--primary" to={me ? '/' : '/login'}>
            {me ? 'Mi panel' : 'Ingresar'}
          </Link>
        </nav>
      </header>
      <main className="public__main">{children}</main>
      <footer className="public__foot">Servicio en fase de pruebas: los pagos son simulados y no se realiza ningún cobro real.</footer>
    </div>
  );
}

function PlanCard({ plan, featured }: { plan: PublicPlanDTO; featured: boolean }) {
  return (
    <article className={`plan-card${featured ? ' plan-card--featured' : ''}`}>
      {featured && <Badge tone="info">Más elegido</Badge>}
      <h2 className="plan-card__name">{plan.name}</h2>
      {plan.description && <p className="plan-card__desc">{plan.description}</p>}
      <div className="plan-card__price">
        <span className="plan-card__amount">{money(plan.priceCents, plan.currency)}</span>
        {plan.priceCents > 0 && <span className="muted"> / {periodText(plan.billingPeriod)}</span>}
      </div>
      <ul className="plan-card__list">
        {planFeatures(plan).map((f) => (
          <li key={f}>
            <Icon name="check" size={15} /> {f}
          </li>
        ))}
      </ul>
      <Link className={`btn ${featured ? 'btn--primary' : ''}`} to={`/registro?plan=${plan.id}`}>
        {plan.priceCents === 0 ? 'Empezar gratis' : 'Elegir este plan'}
      </Link>
    </article>
  );
}

/** Portada pública: lista de planes. Si el registro está desactivado, muestra el inicio de sesión de siempre. */
export function PublicHome() {
  const cfg = useQuery<PublicConfigDTO>('/public/config');
  const plans = useQuery<PublicPlanDTO[]>('/public/plans');
  if (cfg.error) return <ErrorBox error={cfg.error} onRetry={cfg.reload} />;
  if (!cfg.data || (cfg.data.signupEnabled && !plans.data)) return <Loading />;
  if (!cfg.data.signupEnabled) return <LoginPage />;
  const list = plans.data ?? [];
  const featured = list.length >= 3 ? list[1]!.id : null;

  return (
    <PublicShell>
      <section className="public__hero">
        <h1>Hosting simple, rápido y a su medida</h1>
        <p className="muted">Elija un plan, regístrese en un minuto y administre sus sitios, dominios, bases de datos y archivos desde su propio panel.</p>
      </section>
      {list.length === 0 ? (
        <p className="muted" style={{ textAlign: 'center' }}>Aún no hay planes disponibles. Vuelva pronto.</p>
      ) : (
        <div className="plans-grid">
          {list.map((p) => (
            <PlanCard key={p.id} plan={p} featured={p.id === featured} />
          ))}
        </div>
      )}
    </PublicShell>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      icon={done ? 'check' : 'file'}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          /* el navegador no permite copiar: el usuario puede seleccionar el texto */
        }
      }}
    >
      {done ? 'Copiado' : 'Copiar'}
    </Button>
  );
}

export function SignupPage() {
  const [params] = useSearchParams();
  const planId = params.get('plan');
  const cfg = useQuery<PublicConfigDTO>('/public/config');
  const plans = useQuery<PublicPlanDTO[]>('/public/plans');
  const [f, setF] = useState({ username: '', email: '', domain: '' });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SignupResultDTO | null>(null);

  if (!cfg.data || !plans.data) return <Loading />;
  const plan = plans.data.find((p) => p.id === planId);
  const suffix = cfg.data.freeDomainSuffix;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      setResult(await api.post<SignupResultDTO>('/public/signup', { planId, username: f.username.trim().toLowerCase(), email: f.email.trim(), domain: f.domain.trim().toLowerCase() || undefined }));
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  if (!cfg.data.signupEnabled || !plan) {
    return (
      <PublicShell>
        <Card>
          <p>{cfg.data.signupEnabled ? 'El plan elegido ya no está disponible.' : 'El registro de nuevas cuentas no está disponible por ahora.'}</p>
          <Link className="btn" to="/">
            Volver a los planes
          </Link>
        </Card>
      </PublicShell>
    );
  }

  if (result) {
    return (
      <PublicShell>
        <div className="public__narrow">
          <Card title="¡Cuenta creada!" icon="check">
            <p>
              Guarde ahora sus datos de acceso. <strong>No se envían por correo y la contraseña solo se muestra esta vez</strong>; deberá cambiarla al ingresar.
            </p>
            <dl className="creds">
              <dt>Usuario</dt>
              <dd>
                <code>{result.username}</code>
              </dd>
              <dt>Contraseña temporal</dt>
              <dd>
                <code>{result.generatedPassword}</code> <CopyButton text={result.generatedPassword} />
              </dd>
              <dt>Dominio</dt>
              <dd>
                <code>{result.domain}</code>
              </dd>
            </dl>
            {result.siteError && <Alert level="warning">Su cuenta se creó, pero el sitio aún no se pudo preparar: {result.siteError}</Alert>}
            {result.order ? (
              <>
                <Alert level="info">Su cuenta se activará al completar el pago de {money(result.order.amountCents, result.order.currency)}.</Alert>
                <Link className="btn btn--primary" to={`/pago/${result.order.token}`}>
                  Continuar al pago
                </Link>
              </>
            ) : (
              <Link className="btn btn--primary" to="/login">
                Ir a ingresar
              </Link>
            )}
          </Card>
        </div>
      </PublicShell>
    );
  }

  return (
    <PublicShell>
      <div className="public__narrow">
        <Card title={`Registro — plan ${plan.name}`} icon="user">
          <p className="small muted">
            {money(plan.priceCents, plan.currency)}
            {plan.priceCents > 0 && ` / ${periodText(plan.billingPeriod)}`} · <Link to="/">cambiar de plan</Link>
          </p>
          <form onSubmit={submit}>
            <Field label="Usuario" hint="3 a 20 caracteres: minúsculas, números y guion.">
              {(id) => <Input id={id} value={f.username} onChange={(e) => setF({ ...f, username: e.target.value.toLowerCase() })} required minLength={3} maxLength={20} pattern="[a-z][a-z0-9\-]{2,19}" autoComplete="username" autoFocus />}
            </Field>
            <Field label="Correo electrónico">{(id) => <Input id={id} type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} required autoComplete="email" />}</Field>
            <Field label="Su dominio (opcional)" hint={`Si todavía no tiene uno, le asignamos ${f.username || 'usuario'}.${suffix} para que pruebe.`}>
              {(id) => <Input id={id} value={f.domain} onChange={(e) => setF({ ...f, domain: e.target.value })} placeholder="mi-sitio.com" />}
            </Field>
            {err && <Alert level="error">{err}</Alert>}
            <Button type="submit" variant="primary" loading={busy}>
              {plan.priceCents === 0 ? 'Crear mi cuenta gratis' : 'Continuar'}
            </Button>
          </form>
        </Card>
      </div>
    </PublicShell>
  );
}

export function CheckoutPage() {
  const { token } = useParams();
  const { me } = useAuth();
  const q = useQuery<PublicOrderDTO>(`/public/orders/${token}`);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [siteError, setSiteError] = useState<string | null>(null);

  async function pay() {
    setBusy(true);
    setErr(null);
    try {
      const r = await api.post<{ siteError: string | null }>(`/public/orders/${token}/pay`, {});
      setSiteError(r.siteError);
      await q.reload();
    } catch (ex) {
      setErr(errorMessage(ex));
    } finally {
      setBusy(false);
    }
  }

  return (
    <PublicShell>
      <div className="public__narrow">
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data && !q.error && <Loading />}
        {q.data && (
          <Card title="Pago" icon="lock">
            <dl className="creds">
              <dt>Plan</dt>
              <dd>{q.data.planName}</dd>
              <dt>Cuenta</dt>
              <dd>{q.data.username}</dd>
              {q.data.domain && (
                <>
                  <dt>Dominio</dt>
                  <dd>{q.data.domain}</dd>
                </>
              )}
              <dt>Total</dt>
              <dd>
                <strong>{money(q.data.amountCents, q.data.currency)}</strong> / {periodText(q.data.billingPeriod)}
              </dd>
            </dl>
            {q.data.status === 'pending' ? (
              <>
                <Alert level="info" title="Modo de pruebas">
                  Este botón simula el pago: no se realiza ningún cobro real. Cuando se conecte una pasarela de pago, aquí se mostrará su formulario.
                </Alert>
                {err && <Alert level="error">{err}</Alert>}
                <Button variant="primary" loading={busy} onClick={() => void pay()}>
                  Pagar {money(q.data.amountCents, q.data.currency)} (simulado)
                </Button>
              </>
            ) : (
              <>
                <Alert level="info" title="Pago recibido">
                  Su cuenta está activa.
                </Alert>
                {siteError && <Alert level="warning">El sitio aún no se pudo preparar: {siteError}</Alert>}
                <Link className="btn btn--primary" to={me ? '/' : '/login'}>
                  {me ? 'Ir a mi panel' : 'Ir a ingresar'}
                </Link>
              </>
            )}
          </Card>
        )}
      </div>
    </PublicShell>
  );
}
