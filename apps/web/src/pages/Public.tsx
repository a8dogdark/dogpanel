import { useContext, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { checkPasswordPolicy, type PublicConfigDTO, type PublicOrderDTO, type PublicPlanDTO, type SignupResultDTO } from '@dogpanel/shared';
import { api, errorMessage } from '../lib/api';
import { useAuth, useOptionalAuth } from '../lib/auth';
import { PublicSiteContext } from '../lib/publicSite';
import { useQuery } from '../lib/hooks';
import { Icon, Logo } from '../components/Icon';
import { Alert, Badge, Button, Card, Checkbox, ErrorBox, Field, Input, Loading, Select } from '../components/ui';
import { LoginPage } from './Auth';

export function money(cents: number, currency: string): string {
  if (cents === 0) return 'Gratis';
  return new Intl.NumberFormat('es', { style: 'currency', currency, maximumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
}

type PublicConfig = PublicConfigDTO & { portal: boolean; formToken: string };

export const periodText = (p: 'monthly' | 'yearly') => (p === 'yearly' ? 'año' : 'mes');

/** Características de un plan, en lenguaje claro, a partir de sus límites. */
export function planFeatures(p: PublicPlanDTO): string[] {
  const cnt = (v: number | null, one: string, many: string, all = 'ilimitados') => (v === null ? `${many} ${all}` : `${v.toLocaleString('es')} ${v === 1 ? one : many}`);
  const gb = (mb: number) => (mb >= 1024 ? `${(mb / 1024).toLocaleString('es', { maximumFractionDigits: 1 })} GB` : `${mb} MB`);
  const has = (f: string) => !p.disabledFeatures.includes(f as PublicPlanDTO['disabledFeatures'][number]);
  const list = [
    p.diskMb === null ? 'Espacio en disco ilimitado' : `${gb(p.diskMb)} de disco`,
    p.trafficGb === null ? 'Tráfico mensual sin límite' : `${p.trafficGb} GB de tráfico al mes`,
    cnt(p.maxSites, 'dominio (sitio web)', 'dominios (sitios web)'),
    cnt(p.maxSubdomains, 'subdominio o alias', 'subdominios y alias'),
    has('databases') && p.maxDatabases !== 0 && cnt(p.maxDatabases, 'base de datos', 'bases de datos', 'ilimitadas'),
    p.phpAvailable.length > 0 && `PHP ${p.phpAvailable.join(', ')} con subidas de hasta ${gb(p.maxUploadMb)}`,
    p.apps.length > 0 && `Instalador: ${p.apps.join(', ')}`,
    p.mailAvailable && cnt(p.maxMailboxes, 'cuenta de correo', 'cuentas de correo', 'ilimitadas'),
    p.maxSftp !== 0 && cnt(p.maxSftp, 'cuenta SFTP', 'cuentas SFTP', 'ilimitadas'),
    p.maxApps !== 0 && cnt(p.maxApps, 'aplicación Node.js o Python', 'aplicaciones Node.js y Python'),
    has('cron') && p.maxCron !== 0 && cnt(p.maxCron, 'tarea cron', 'tareas cron', 'ilimitadas'),
    has('backups') && p.maxBackups !== 0 && cnt(p.maxBackups, 'copia de seguridad', 'copias de seguridad', 'ilimitadas'),
    p.ramMb !== null && `${gb(p.ramMb)} de memoria`,
    p.cpuPercent !== null && `CPU: ${(p.cpuPercent / 100).toLocaleString('es')} núcleo(s)`,
    has('ssl') && 'Certificados SSL gratuitos',
  ].filter((t): t is string => Boolean(t));
  return list.map((t) => t.charAt(0).toUpperCase() + t.slice(1));
}

/** Enlace al inicio de sesión: ruta interna en el panel y el portal; en la web HTTP, el portal cifrado. */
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
  const site = useContext(PublicSiteContext);
  const { hash } = useLocation();
  // «#planes» lleva a la sección aunque los planes lleguen después de pintar la página.
  useEffect(() => {
    if (hash) document.getElementById(hash.slice(1))?.scrollIntoView({ behavior: 'smooth' });
  });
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
          <Link to="/#planes" onClick={() => document.getElementById('planes')?.scrollIntoView({ behavior: 'smooth' })}>
            Planes
          </Link>
          {!me && (site ? <a href={`${site.panelUrl}/registro`}>Registrarse</a> : <Link to="/registro">Registrarse</Link>)}
          <PanelLink className="btn btn--primary">{me ? 'Mi panel' : 'Ingresar'}</PanelLink>
        </nav>
      </header>
      <main className="public__main">{children}</main>
      <footer className="public__foot">
        {site ? <a href={`${site.panelUrl}/terminos`}>Términos y condiciones</a> : <Link to="/terminos">Términos y condiciones</Link>}
      </footer>
    </div>
  );
}

function PlanCard({ plan, canContract }: { plan: PublicPlanDTO; canContract: boolean }) {
  const secureUrl = useContext(PublicSiteContext)?.secureUrl;
  const cls = `btn ${plan.featured ? 'btn--primary' : ''}`;
  return (
    <article className={`plan-card${plan.featured ? ' plan-card--featured' : ''}`} aria-label={`Plan ${plan.name}`}>
      {plan.featured && <Badge tone="info">Destacado</Badge>}
      <h3 className="plan-card__name">{plan.name}</h3>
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
      {canContract &&
        (secureUrl ? (
          <a className={cls} href={`${secureUrl}/registro?plan=${plan.id}`}>
            Contratar
          </a>
        ) : (
          <Link className={cls} to={`/registro?plan=${plan.id}`}>
            Contratar
          </Link>
        ))}
    </article>
  );
}

const SERVICES: Array<[string, string]> = [
  ['Sitios web', 'HTML, PHP, WordPress, Laravel y aplicaciones React, con su propio dominio y subdominios.'],
  ['Aplicaciones', 'Instalador de aplicaciones web, además de servicios Node.js y Python aislados.'],
  ['Bases de datos', 'MariaDB y PostgreSQL con usuarios y permisos propios.'],
  ['Seguridad', 'Certificados SSL, cuentas SFTP enjauladas, doble factor y copias de seguridad.'],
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
 * Portada comercial: presentación y los planes publicados por la administración. Dentro del panel,
 * con el registro desactivado, muestra el inicio de sesión de siempre.
 */
export function PublicHome() {
  const site = useContext(PublicSiteContext);
  const cfg = useQuery<PublicConfig>('/public/config');
  const plans = useQuery<PublicPlanDTO[]>('/public/plans');
  if (cfg.error ?? plans.error) return <ErrorBox error={(cfg.error ?? plans.error)!} onRetry={() => (void cfg.reload(), void plans.reload())} />;
  if (!cfg.data || !plans.data) return <Loading />;
  if (!cfg.data.signupEnabled && !cfg.data.portal && !site) return <LoginPage />;

  return (
    <PublicShell>
      <section className="public__hero">
        <h1>Hosting web con su propio panel</h1>
        <p className="muted">Elija un plan, regístrese y administre sus sitios, dominios, bases de datos y archivos desde su cuenta.</p>
      </section>
      <Services />
      <section id="planes" aria-label="Planes">
        <h2 className="public__title">Planes</h2>
        {!cfg.data.signupEnabled && <p className="muted public__note">La contratación en línea no está disponible por ahora. Contacte con el administrador para contratar un plan.</p>}
        {plans.data.length === 0 ? (
          <p className="muted public__note">Aún no hay planes publicados. Vuelva pronto.</p>
        ) : (
          <div className="plans-grid">
            {plans.data.map((p) => (
              <PlanCard key={p.id} plan={p} canContract={cfg.data!.signupEnabled} />
            ))}
          </div>
        )}
      </section>
    </PublicShell>
  );
}

export function TermsPage() {
  const cfg = useQuery<PublicConfig>('/public/config');
  return (
    <PublicShell>
      <div className="public__narrow">
        <Card title="Términos y condiciones" icon="file">
          {cfg.error && <ErrorBox error={cfg.error} onRetry={cfg.reload} />}
          {cfg.data ? <p className="pre-line">{cfg.data.terms}</p> : !cfg.error && <Loading />}
        </Card>
      </div>
    </PublicShell>
  );
}

const FIELD_NAMES: Record<string, string> = {
  username: 'Usuario',
  email: 'Correo',
  domain: 'Dominio',
  planId: 'Plan',
  fullName: 'Nombre y apellidos',
  password: 'Contraseña',
  passwordConfirm: 'Confirmación',
  acceptTerms: 'Términos',
};

export function SignupPage() {
  const [params, setParams] = useSearchParams();
  const planId = params.get('plan') ?? '';
  const cfg = useQuery<PublicConfig>('/public/config');
  const plans = useQuery<PublicPlanDTO[]>('/public/plans');
  const [f, setF] = useState({ fullName: '', username: '', email: '', domain: '', password: '', passwordConfirm: '', website: '' });
  const [accept, setAccept] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SignupResultDTO | null>(null);
  const secureUrl = useContext(PublicSiteContext)?.secureUrl;
  const set = (p: Partial<typeof f>) => setF((cur) => ({ ...cur, ...p }));
  const policy = checkPasswordPolicy(f.password, f.username);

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
  const token = cfg.data.formToken;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr(null);
    if (!policy.ok) return setErr(`Contraseña: ${policy.errors.join('. ')}`);
    if (f.password !== f.passwordConfirm) return setErr('Las contraseñas no coinciden');
    if (!accept) return setErr('Debe aceptar los términos y condiciones');
    setBusy(true);
    try {
      setResult(
        await api.post<SignupResultDTO>('/public/signup', {
          ...f,
          planId,
          username: f.username.trim().toLowerCase(),
          email: f.email.trim(),
          domain: f.domain.trim().toLowerCase() || undefined,
          acceptTerms: accept,
          formToken: token,
        }),
      );
    } catch (ex) {
      // Los errores de validación llegan como "campo: motivo": se nombra el campo en español.
      setErr(errorMessage(ex).replace(/(^|; )(username|email|domain|planId|fullName|password|passwordConfirm|acceptTerms): /g, (_m, sep: string, k: string) => `${sep}${FIELD_NAMES[k]}: `));
    } finally {
      setBusy(false);
    }
  }

  if (!cfg.data.signupEnabled || plans.data.length === 0) {
    return (
      <PublicShell>
        <div className="public__narrow">
          <Card title="Registro" icon="user">
            <p>El registro de nuevas cuentas no está disponible por ahora. Contacte con el administrador para contratar un plan.</p>
            <Link className="btn" to="/">
              Volver a la portada
            </Link>
          </Card>
        </div>
      </PublicShell>
    );
  }

  if (result) {
    return (
      <PublicShell>
        <div className="public__narrow">
          <Card title={result.order ? 'Solicitud registrada' : '¡Cuenta creada!'} icon="check">
            <dl className="creds">
              <dt>Usuario</dt>
              <dd>
                <code>{result.username}</code>
              </dd>
              <dt>Plan</dt>
              <dd>{plan?.name}</dd>
              <dt>Dominio</dt>
              <dd>
                <code>{result.domain}</code>
              </dd>
              <dt>Estado</dt>
              <dd>{result.order ? <Badge tone="warn">Pendiente de confirmación</Badge> : <Badge tone="ok">Activo</Badge>}</dd>
            </dl>
            {result.siteError && <Alert level="warning">Su cuenta se creó, pero el sitio aún no se pudo preparar: {result.siteError}</Alert>}
            {result.order && (
              <Alert level="info">
                No se ha realizado ningún cobro: el plan de {money(result.order.amountCents, result.order.currency)} se activará cuando la administración confirme la solicitud.{' '}
                <Link to={`/pago/${result.order.token}`}>Consultar el estado</Link>
              </Alert>
            )}
            <h4>Qué hacer ahora</h4>
            <ol className="steps">
              <li>Ingrese con su usuario y la contraseña que acaba de elegir.</li>
              <li>Configure la verificación en dos pasos con una aplicación autenticadora y guarde los códigos de recuperación.</li>
              <li>{result.order ? 'En su portal verá el estado de la solicitud; las herramientas se habilitan al activarse.' : 'En su portal encontrará las herramientas para administrar su hosting.'}</li>
            </ol>
            <PanelLink className="btn btn--primary">Ir a ingresar</PanelLink>
          </Card>
        </div>
      </PublicShell>
    );
  }

  return (
    <PublicShell>
      <div className="public__narrow">
        <Card title={plan ? `Registro — plan ${plan.name}` : 'Crear una cuenta'} icon="user">
          <form onSubmit={submit}>
            <Field label="Plan" hint={plan ? `${money(plan.priceCents, plan.currency)}${plan.priceCents > 0 ? ` / ${periodText(plan.billingPeriod)} · se activa al confirmarse la solicitud` : ''}` : 'Elija el plan que quiere contratar.'}>
              {(id) => (
                <Select id={id} value={plan?.id ?? ''} onChange={(e) => setParams({ plan: e.target.value }, { replace: true })} required>
                  <option value="" disabled>
                    Elija un plan…
                  </option>
                  {plans.data!.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} — {money(p.priceCents, p.currency)}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Nombre y apellidos">{(id) => <Input id={id} value={f.fullName} onChange={(e) => set({ fullName: e.target.value })} required maxLength={100} autoComplete="name" autoFocus />}</Field>
            <Field label="Correo electrónico">{(id) => <Input id={id} type="email" value={f.email} onChange={(e) => set({ email: e.target.value })} required autoComplete="email" />}</Field>
            <Field label="Usuario" hint="3 a 20 caracteres: minúsculas, números y guion.">
              {(id) => <Input id={id} value={f.username} onChange={(e) => set({ username: e.target.value.toLowerCase() })} required minLength={3} maxLength={20} pattern="[a-z][a-z0-9\-]{2,19}" autoComplete="username" />}
            </Field>
            <Field label="Contraseña" hint="Mínimo 6 caracteres, con mayúscula, minúscula, número y símbolo." error={f.password && !policy.ok ? policy.errors[0] : null}>
              {(id) => <Input id={id} type="password" value={f.password} onChange={(e) => set({ password: e.target.value })} required autoComplete="new-password" />}
            </Field>
            <Field label="Confirmar contraseña" error={f.passwordConfirm && f.passwordConfirm !== f.password ? 'No coincide' : null}>
              {(id) => <Input id={id} type="password" value={f.passwordConfirm} onChange={(e) => set({ passwordConfirm: e.target.value })} required autoComplete="new-password" />}
            </Field>
            <Field label="Su dominio (opcional)" hint={`Si todavía no tiene uno, le asignamos ${f.username || 'usuario'}.${suffix} para que pruebe.`}>
              {(id) => <Input id={id} value={f.domain} onChange={(e) => set({ domain: e.target.value })} placeholder="mi-sitio.com" />}
            </Field>
            {/* Trampa para envíos automáticos: fuera de la vista y del orden de tabulación. */}
            <input className="hp" name="website" tabIndex={-1} autoComplete="off" aria-hidden="true" value={f.website} onChange={(e) => set({ website: e.target.value })} />
            <div className="field">
              <Checkbox label="Acepto los términos y condiciones" checked={accept} onChange={setAccept} />
              <Link className="small" to="/terminos" target="_blank">
                Leer los términos
              </Link>
            </div>
            {err && <Alert level="error">{err}</Alert>}
            <Button type="submit" variant="primary" loading={busy}>
              {plan && plan.priceCents > 0 ? 'Enviar solicitud' : 'Crear mi cuenta'}
            </Button>
          </form>
          <p className="small muted">
            ¿Ya tiene cuenta? <Link to="/login">Ingresar</Link>
          </p>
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

const ORDER_STATUS = { pending: ['warn', 'Pendiente de confirmación'], paid: ['ok', 'Aprobada'], cancelled: ['danger', 'Rechazada'] } as const;

/** Estado de una solicitud de contratación. No hay pasarela de pago: la confirma la administración. */
export function OrderPage() {
  const { token } = useParams();
  const me = useOptionalAuth()?.me;
  const secureUrl = useContext(PublicSiteContext)?.secureUrl;
  useEffect(() => {
    if (secureUrl) window.location.replace(`${secureUrl}/pago/${token}`);
  }, [secureUrl, token]);
  const q = useQuery<PublicOrderDTO>(`/public/orders/${token}`, { interval: 30_000 });

  return (
    <PublicShell>
      <div className="public__narrow">
        {q.error && <ErrorBox error={q.error} onRetry={q.reload} />}
        {!q.data && !q.error && <Loading />}
        {q.data && (
          <Card title="Su solicitud" icon="file">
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
              <dt>Importe</dt>
              <dd>
                <strong>{money(q.data.amountCents, q.data.currency)}</strong> / {periodText(q.data.billingPeriod)}
              </dd>
              <dt>Estado</dt>
              <dd>
                <Badge tone={ORDER_STATUS[q.data.status][0]}>{ORDER_STATUS[q.data.status][1]}</Badge>
              </dd>
            </dl>
            {q.data.status === 'pending' && <Alert level="info">No se ha realizado ningún cobro. La administración confirmará la solicitud y acordará el pago.</Alert>}
            <PanelLink className="btn btn--primary">{me ? 'Ir a mi panel' : 'Ir a ingresar'}</PanelLink>
          </Card>
        )}
      </div>
    </PublicShell>
  );
}
