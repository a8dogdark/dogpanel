import { createContext } from 'react';

/** Presente solo en la web pública (puertos 80/443); es null dentro del panel. */
export interface PublicSite {
  /** Origen cifrado donde iniciar sesión, p. ej. https://servidor */
  panelUrl: string;
}

export const PublicSiteContext = createContext<PublicSite | null>(null);
