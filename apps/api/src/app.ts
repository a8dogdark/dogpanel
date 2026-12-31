import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import { ZodError } from 'zod';
import { can, type Permission } from '@dogpanel/shared';
import type { ApiConfig } from './config.js';
import type { Db } from './db.js';
import type { AgentClient } from './lib/agent-client.js';
import { HttpError, zodToHttp } from './lib/errors.js';
import { createMaintenance, type Maintenance } from './lib/maintenance.js';
import { cookieName, fromPortal, loadSession, type SessionInfo, type SessionUser } from './lib/services.js';
import { registerRoutes } from './routes/index.js';

declare module 'fastify' {
  interface FastifyInstance {
    db: Db;
    agent: AgentClient;
    cfg: ApiConfig;
    maintenance: Maintenance;
  }
  interface FastifyRequest {
    user: SessionUser | null;
    session: SessionInfo | null;
  }
  interface FastifyContextConfig {
    /** Ruta accesible sin sesión. */
    public?: boolean;
    /** Permiso RBAC requerido. */
    perm?: Permission;
    /** Permitida aunque el usuario deba cambiar su contraseña. */
    allowPasswordChange?: boolean;
    /** Parte del propio segundo factor: accesible sin haberlo superado. */
    mfaStep?: boolean;
  }
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export interface BuildOptions {
  config: ApiConfig;
  db: Db;
  agent: AgentClient;
  logger?: boolean | object;
}

export async function buildApp(opts: BuildOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? false,
    trustProxy: opts.config.trustProxy,
    bodyLimit: Math.ceil(opts.config.maxUploadMb * 1.4 + 1) * 1024 * 1024,
  });

  app.decorate('db', opts.db);
  app.decorate('agent', opts.agent);
  app.decorate('cfg', opts.config);
  app.decorate('maintenance', createMaintenance(opts.agent));
  app.decorateRequest('user', null);
  app.decorateRequest('session', null);

  await app.register(helmet, {
    contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
    crossOriginResourcePolicy: { policy: 'same-origin' },
  });
  await app.register(cookie);
  await app.register(rateLimit, {
    max: 600,
    timeWindow: '1 minute',
    allowList: (req) => req.url === '/api/health',
    errorResponseBuilder: (_req, ctx) =>
      new HttpError(ctx.statusCode, 'RATE_LIMITED', `Demasiados intentos desde su conexión. Vuelva a probar en ${Math.ceil(ctx.ttl / 60_000)} minuto(s).`),
  });
  await app.register(multipart, { limits: { fileSize: opts.config.maxUploadMb * 1024 * 1024, files: 1, fields: 10 } });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ZodError) err = zodToHttp(err);
    if (err instanceof HttpError) {
      void reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }
    const e = err as { statusCode?: number; code?: string; message?: string };
    if (e.statusCode && e.statusCode < 500) {
      void reply.status(e.statusCode).send({ error: { code: e.code ?? 'BAD_REQUEST', message: e.message ?? 'Petición inválida' } });
      return;
    }
    req.log.error(err);
    void reply.status(500).send({ error: { code: 'INTERNAL', message: 'Error interno del servidor' } });
  });

  app.setNotFoundHandler((_req, reply) => {
    void reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Ruta no encontrada' } });
  });

  // Autenticación, RBAC y CSRF centralizados.
  app.addHook('preHandler', async (req: FastifyRequest) => {
    const cfg = req.routeOptions.config;
    if (cfg?.public) return;
    const token = req.cookies[cookieName(req)];
    const session = token ? await loadSession(app.db, token, opts.config.sessionIdleMinutes) : null;
    if (!session || (fromPortal(req) && session.user.role !== 'client')) throw new HttpError(401, 'UNAUTHENTICATED', 'Sesión no válida o expirada');
    req.session = session;
    req.user = session.user;

    if (MUTATING.has(req.method)) {
      const header = req.headers['x-csrf-token'];
      if (typeof header !== 'string' || header !== session.csrfToken) {
        throw new HttpError(403, 'CSRF', 'Token CSRF inválido');
      }
    }
    // Segundo factor obligatorio para todos los roles: se exige aquí, para cualquier ruta privada.
    if (!session.mfaOk && !cfg?.mfaStep) {
      throw session.enrolled
        ? new HttpError(403, 'MFA_REQUIRED', 'Introduzca el código de su aplicación autenticadora')
        : new HttpError(403, 'MFA_SETUP_REQUIRED', 'Configure el doble factor antes de continuar');
    }
    if (session.user.mustChangePassword && !cfg?.allowPasswordChange) {
      throw new HttpError(403, 'PASSWORD_CHANGE_REQUIRED', 'Debe cambiar su contraseña antes de continuar');
    }
    if (session.user.role === 'client') {
      if (!session.user.accountId) throw new HttpError(403, 'NO_ACCOUNT', 'Su usuario no tiene una cuenta de hosting asociada');
      const st = session.user.accountStatus;
      if (st === 'suspended' && cfg?.perm && cfg.perm !== 'my:use') {
        throw new HttpError(403, 'ACCOUNT_SUSPENDED', 'Su cuenta está suspendida. Contacte con su proveedor de hosting.');
      }
      if (st === 'pending_payment' && cfg?.perm && cfg.perm !== 'my:use') {
        throw new HttpError(403, 'ACCOUNT_PENDING_PAYMENT', 'Su cuenta se activará cuando se complete el pago.');
      }
    }
    if (cfg?.perm && !can(session.user.role, cfg.perm)) {
      throw new HttpError(403, 'FORBIDDEN', 'No tiene permisos para esta acción');
    }
    // Con el panel actualizándose no se admiten cambios (iniciar y cerrar sesión sí).
    if (MUTATING.has(req.method) && !req.url.startsWith('/api/auth/') && !req.url.startsWith('/api/panel-update/') && (await app.maintenance.isActive())) {
      throw new HttpError(503, 'UPDATING', 'DOGPANEL se está actualizando: vuelva a intentarlo en unos minutos');
    }
  });

  // Ninguna respuesta de la API debe almacenarse en caché.
  app.addHook('onSend', async (_req, reply, payload) => {
    if (!reply.hasHeader('cache-control')) reply.header('cache-control', 'no-store');
    return payload;
  });

  await app.register(registerRoutes, { prefix: '/api' });
  return app;
}
