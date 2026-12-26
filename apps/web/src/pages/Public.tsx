import { useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import type { PlanLimits, PublicConfigDTO, PublicOrderDTO, PublicPlanDTO, SignupResultDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth, useOptionalAuth } from '../lib/auth';
import { PublicSiteContext } from '../lib/publicSite';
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
    ...(p.maxApps === 0 ? [] : [cnt(p.maxApps, 'aplicación Node.js o Python', 'aplicaciones Node.js y Python')]),
    cnt(p.maxCron, 'tarea cron', 'tareas cron'),
    `Subidas de PHP de hasta ${p.maxUploadMb >= 1024 ? `${p.maxUploadMb / 1024} GB` : `${p.maxUploadMb} MB`}`,
    'Certificados SSL gratuitos',
  ];
  return list.map((t) => t.charAt(0).toUpperCase() + t.slice(1));
}

/** Enlace al inicio de sesión: ruta interna en el panel; en la web pública, el puerto del panel. */
function PanelLink({ className, children }: { className?: string; children: ReactNode }) {
  const site = useContext(PublicSiteContext);
  const me = useOptionalAuth()?.me;
  if (site) {
    return (
      <a className={className} href={`${site.panelUrl}/login`}>
        {children}
      </a>
    );
  }
  return (
    <Link className={className} to={me ? '/' : '/login'}>
      {children}
    </Link>
  );
}

function PublicShell({ children }: { children: ReactNode }) {
  const me = useOptionalAuth()?.me;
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
          <PanelLink className="btn btn--primary">{me ? 'Mi panel' : 'Ingresar'}</PanelLink>
        </nav>
      </header>
      <main className="public__main">{children}</main>
      <footer className="public__foot">Servicio en fase de pruebas: los pagos son simulados y no se realiza ningún cobro real.</footer>
    </div>
  );
}

function PlanCard({ plan, featured }: { plan: PublicPlanDTO; featured: boolean }) {
  const secureUrl = useContext(PublicSiteContext)?.secureUrl;
  const cls = `btn ${featured ? 'btn--primary' : ''}`;
  const label = plan.priceCents === 0 ? 'Empezar gratis' : 'Elegir este plan';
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
      {secureUrl ? (
        <a className={cls} href={`${secureUrl}/registro?plan=${plan.id}`}>
          {label}
        </a>
      ) : (
        <Link className={cls} to={`/registro?plan=${plan.id}`}>
          {label}
        </Link>
      )}
    </article>
  );
}

const SERVICES: Array<[string, string]> = [
  ['Sitios web', 'HTML, PHP, WordPress, Laravel y aplicaciones React, con su propio dominio y subdominios.'],
  ['Aplicaciones', 'Node.js y Python, cada una en su propio servicio aislado.'],
  ['Bases de datos', 'MariaDB y PostgreSQL con usuarios y permisos propios.'],
  ['Seguridad', 'Certificados SSL gratuitos, cuentas SFTP enjauladas y copias de seguridad.'],
];

function Services() {
  return (
    <section className="public__services">
      {SERVICES.map(([title, text]) => (
        <Card key={title} title={title} icon="check">
          <p className="muted">{text}</p>
        </Card>
      ))}
    </section>
  );
}

/**
 * Portada pública: presentación y planes. Dentro del panel, con el registro desactivado,
 * muestra el inicio de sesión de siempre; la web pública (puertos 80/443) sigue presentando el servicio.
 */
export function PublicHome() {
  const site = useContext(PublicSiteContext);
  const cfg = useQuery<PublicConfigDTO>('/public/config');
  const plans = useQuery<PublicPlanDTO[]>('/public/plans');
  if (cfg.error) return <ErrorBox error={cfg.error} onRetry={cfg.reload} />;
  if (!cfg.data || (cfg.data.signupEnabled && !plans.data)) return <Loading />;
  if (!cfg.data.signupEnabled && !site) return <LoginPage />;
  const list = plans.data ?? [];
  const featured = list.length >= 3 ? list[1]!.id : null;

  return (
    <PublicShell>
      <section className="public__hero">
        <h1>Hosting simple, rápido y a su medida</h1>
        <p className="muted">Elija un plan, regístrese en un minuto y administre sus sitios, dominios, bases de datos y archivos desde su propio panel.</p>
      </section>
      {site && <Services />}
      {!cfg.data.signupEnabled ? (
        <p className="muted" style={{ textAlign: 'center' }}>El registro en línea no está disponible por ahora. Contacte con el administrador para contratar un espacio.</p>
      ) : list.length === 0 ? (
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

const FIELD_NAMES: Record<string, string> = { username: 'Usuario', email: 'Correo', domain: 'Dominio', planId: 'Plan' };

export function SignupPage() {
  const [params] = useSearchParams();
  const planId = params.get('plan');
  const cfg = useQuery<PublicConfigDTO>('/public/config');
  const plans = useQuery<PublicPlanDTO[]>('/public/plans');
  const [f, setF] = useState({ username: '', email: '', domain: '' });
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SignupResultDTO | null>(null);
  const secureUrl = useContext(PublicSiteContext)?.secureUrl;

  // Las credenciales nunca se envían por HTTP: el registro se hace siempre cifrado.
  useEffect(() => {
    if (secureUrl) window.location.replace(`${secureUrl}/registro${window.location.search}`);
  }, [secureUrl]);

  // Un fallo al cargar se muestra: nunca una espera sin fin.
  const loadError = cfg.error ?? plans.error;
  if (!secureUrl && loadError) {
    return (
      <PublicShell>
        <ErrorBox error={loadError} onRetry={() => (void cfg.reload(), void plans.reload())} />
      </PublicShell>
    );
  }
  if (secureUrl || !cfg.data || !plans.data) return <Loading />;
  const plan = plans.data.find((p) => p.id === planId);
  const suffix = cfg.data.freeDomainSuffix;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    setBusy(true);
    try {
      setResult(await api.post<SignupResultDTO>('/public/signup', { planId, username: f.username.trim().toLowerCase(), email: f.email.trim(), domain: f.domain.trim().toLowerCase() || undefined }));
    } catch (ex) {
      // Los errores de validación llegan como "campo: motivo": se nombra el campo en español.
      setErr(errorMessage(ex).replace(/(^|; )(username|email|domain|planId): /g, (_m, sep: string, k: string) => `${sep}${FIELD_NAMES[k]}: `));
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
            <h4>Qué hacer ahora</h4>
            <ol className="steps">
              <li>Copie y guarde la contraseña temporal.</li>
              {result.order && <li>Complete el pago para activar la cuenta.</li>}
              <li>Ingrese con su usuario y esa contraseña.</li>
              <li>Configure la verificación en dos pasos con una aplicación autenticadora y guarde los códigos de recuperación.</li>
              <li>Elija su contraseña definitiva. Después llegará al inicio de su panel.</li>
            </ol>
            {result.order ? (
              <>
                <Alert level="info">Su cuenta se activará al completar el pago de {money(result.order.amountCents, result.order.currency)}.</Alert>
                <Link className="btn btn--primary" to={`/pago/${result.order.token}`}>
                  Continuar al pago
                </Link>
              </>
            ) : (
              <PanelLink className="btn btn--primary">Ir a ingresar</PanelLink>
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

export function SignupWithSession() {
  const { me, logout } = useAuth();
  const navigate = useNavigate();
  const { search } = useLocation();
  return (
    <PublicShell>
      <div className="public__narrow">
        <Card title="Ya tiene una sesión abierta" icon="user">
          <Alert level="warning">
            Este navegador tiene iniciada la sesión de <strong>{me?.user.username}</strong>. Para registrar una cuenta nueva, primero cierre esa sesión.
          </Alert>
          <div className="row">
            <Button variant="primary" onClick={() => void logout().then(() => navigate(`/registro${search}`, { replace: true }))}>
              Cerrar sesión y registrarme
            </Button>
            <Link className="btn" to="/">
              Volver a mi panel
            </Link>
          </div>
        </Card>
      </div>
    </PublicShell>
  );
}

export function CheckoutPage() {
  const { token } = useParams();
  const me = useOptionalAuth()?.me;
  const secureUrl = useContext(PublicSiteContext)?.secureUrl;
  useEffect(() => {
    if (secureUrl) window.location.replace(`${secureUrl}/pago/${token}`);
  }, [secureUrl, token]);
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
                <PanelLink className="btn btn--primary">{me ? 'Ir a mi panel' : 'Ir a ingresar'}</PanelLink>
              </>
            )}
          </Card>
        )}
      </div>
    </PublicShell>
  );
}
