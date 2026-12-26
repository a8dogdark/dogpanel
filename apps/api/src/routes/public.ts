import type { FastifyInstance } from 'fastify';
import type { PublicStatusDTO } from '@dogpanel/shared';
import { fromPortal } from '../lib/services.js';
import { router } from './helpers.js';

const CACHE_MS = 10_000;

/** Lo único accesible sin sesión: el estado del servicio para la portada. No hay registro público. */
export async function publicRoutes(app: FastifyInstance) {
  const r = router(app);

  let last: { at: number; online: boolean } | null = null;

  // Solo un sí o un no: ni componentes, ni versiones, ni rutas, ni datos del servidor.
  r.get('/public/status', 'public', async (): Promise<PublicStatusDTO> => {
    if (!last || Date.now() - last.at >= CACHE_MS) {
      const db = await app.db.query('SELECT 1').then(() => true).catch(() => false);
      const agent = await app.agent.ping().catch(() => false);
      last = { at: Date.now(), online: db && agent };
    }
    return { online: last.online };
  });

  r.get('/public/config', 'public', async (req) => ({ portal: fromPortal(req) }));
}
