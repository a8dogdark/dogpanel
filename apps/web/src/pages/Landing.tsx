import type { PublicStatusDTO } from '@dogpanel/shared';
import { useQuery } from '../lib/hooks';
import { Logo } from '../components/Icon';

/** Estado real del servidor: se consulta cada 30 segundos, nunca se da por supuesto. */
function ServerState() {
  const q = useQuery<PublicStatusDTO>('/public/status', { interval: 30_000 });
  // Un fallo reciente manda sobre la última respuesta buena.
  const state = q.error || q.data?.online === false ? 'down' : q.data ? 'up' : 'checking';
  return (
    <p className={`status status--${state}`} role="status">
      <span className="status__dot" aria-hidden="true" />
      {state === 'up' ? 'Servidor ONLINE' : state === 'down' ? 'Servidor no disponible' : 'Comprobando el servidor…'}
    </p>
  );
}

/** Portada de bienvenida: identidad, saludo y estado del servidor. Nada más. */
export function LandingPage() {
  return (
    <main className="welcome">
      <Logo size={104} />
      <h1>
        DOG<b>PANEL</b>
      </h1>
      <p className="welcome__text">Te damos la bienvenida. Tu espacio en la web, cuidado y en buenas manos.</p>
      <ServerState />
    </main>
  );
}
