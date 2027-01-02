import { mfaRoutes } from './mfa.js';
import { adminRoutes } from './admins.js';
import type { FastifyInstance } from 'fastify';
import { authRoutes } from './auth-users.js';
import { siteRoutes } from './sites.js';
import { dataRoutes } from './data.js';
import { uploadRoutes } from './uploads.js';
import { opsRoutes } from './ops.js';
import { systemRoutes } from './system.js';
import { accountRoutes } from './accounts.js';
import { publicRoutes } from './public.js';
import { mailRoutes } from './mail.js';
import { phpRoutes } from './php.js';
import { appRoutes } from './apps.js';
import { updateRoutes } from './updates.js';
import { panelUpdateRoutes } from './panel-update.js';
import { securityRoutes } from './security.js';
import { cloudflareRoutes } from './cloudflare.js';

/** Registra todos los módulos en el mismo contexto (comparten decoradores). */
export async function registerRoutes(app: FastifyInstance) {
  await systemRoutes(app);
  await authRoutes(app);
  await mfaRoutes(app);
  await adminRoutes(app);
  await siteRoutes(app);
  await dataRoutes(app);
  await uploadRoutes(app);
  await opsRoutes(app);
  await accountRoutes(app);
  await publicRoutes(app);
  await mailRoutes(app);
  await phpRoutes(app);
  await appRoutes(app);
  await updateRoutes(app);
  await panelUpdateRoutes(app);
  await securityRoutes(app);
  await cloudflareRoutes(app);
}
