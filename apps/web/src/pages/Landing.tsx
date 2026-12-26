import { useContext } from 'react';
import { Link } from 'react-router-dom';
import type { PublicStatusDTO } from '@dogpanel/shared';
import { PublicSiteContext } from '../lib/publicSite';
import { useQuery } from '../lib/hooks';
import { Icon, Logo, type IconName } from '../components/Icon';

const FEATURES: Array<[IconName, string, string]> = [
  ['globe', 'Sitios y dominios', 'Cada sitio con su carpeta, su configuración y sus certificados.'],
  ['database', 'Archivos y datos', 'Administrador de archivos, bases de datos y copias de seguridad.'],
  ['lock', 'Acceso protegido', 'Cuentas separadas y verificación en dos pasos obligatoria.'],
];

/** Estado real del servicio: se consulta al servidor cada 30 segundos, nunca se da por supuesto. */
function ServiceState() {
  const q = useQuery<PublicStatusDTO>('/public/status', { interval: 30_000 });
  // Un fallo reciente manda sobre la última respuesta buena.
  const state = q.error || q.data?.online === false ? 'down' : q.data ? 'up' : 'checking';
  return (
    <p className={`status status--${state}`} role="status">
      <span className="status__dot" aria-hidden="true" />
      {state === 'up' ? 'Servidor online' : state === 'down' ? 'Servicio no disponible' : 'Comprobando el servicio…'}
    </p>
  );
}

/** Enlace al inicio de sesión: ruta interna en el panel y el portal; en la web HTTP, el portal cifrado. */
function LoginLink({ className }: { className: string }) {
  const site = useContext(PublicSiteContext);
  return site ? (
    <a className={className} href={`${site.panelUrl}/login`}>
      Ingresar
    </a>
  ) : (
    <Link className={className} to="/login">
      Ingresar
    </Link>
  );
}

/** Portada institucional. DogPanel es privado: aquí no hay planes, precios ni registro. */
export function LandingPage() {
  return (
    <div className="public">
      <header className="public__bar">
        <span className="public__brand">
          <Logo size={34} />
          <span>
            DOG<b>PANEL</b>
          </span>
        </span>
        <LoginLink className="btn" />
      </header>
      <main className="public__main">
        <section className="public__hero">
          <Logo size={88} />
          <h1>
            DOG<b>PANEL</b>
          </h1>
          <p className="muted">Plataforma privada de administración de hosting.</p>
          <ServiceState />
          <LoginLink className="btn btn--primary" />
        </section>
        <section className="public__features">
          {FEATURES.map(([icon, title, text]) => (
            <article key={title} className="public__feature">
              <Icon name={icon} size={26} />
              <h2>{title}</h2>
              <p className="muted">{text}</p>
            </article>
          ))}
        </section>
      </main>
      <footer className="public__foot">Las cuentas las crea la administración del servidor.</footer>
    </div>
  );
}
