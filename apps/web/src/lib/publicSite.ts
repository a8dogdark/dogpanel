import { createContext } from 'react';

/** Presente solo en la web pública (puertos 80/443); es null dentro del panel. */
export interface PublicSite {
  /** Origen del panel de administración, p. ej. https://servidor:8443 */
  panelUrl: string;
  /** Origen cifrado donde registrarse; cadena vacía si la página ya se sirve por HTTPS. */
  secureUrl: string;
}

export const PublicSiteContext = createContext<PublicSite | null>(null);
