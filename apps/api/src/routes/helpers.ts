import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from 'fastify';
import { siteSpecSchema, siteSystemUser, type Permission, type SiteDTO, type SiteSpec, type SiteType } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { notFound } from '../lib/errors.js';
import { iso } from '../lib/services.js';

type Handler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type Access = Permission | 'public' | 'authenticated';

/**
 * Definición de rutas que OBLIGA a declarar el nivel de acceso de cada una.
 */
export function router(app: FastifyInstance) {
  const add =
    (method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE') =>
    (url: string, access: Access, handler: Handler, extra: RouteShorthandOptions['config'] & { rateLimit?: unknown } = {}) => {
      const { rateLimit, ...cfg } = extra as Record<string, unknown>;
      app.route({
        method,
        url,
        handler,
        config: {
          ...cfg,
          ...(access === 'public' ? { public: true } : access === 'authenticated' ? {} : { perm: access }),
          ...(rateLimit ? { rateLimit } : {}),
        },
      });
    };
  return { get: add('GET'), post: add('POST'), put: add('PUT'), patch: add('PATCH'), del: add('DELETE') };
}

export const SITE_COLS = `s.id, s.domain, s.slug, s.type, s.doc_root, s.php_version, s.app_port, s.app_command, s.proxy_target,
  s.enabled, s.force_https, s.ssl_enabled, s.ssl_cert_path, s.ssl_key_path, s.ssl_expires_at, s.status, s.last_error,
  s.created_at, s.updated_at, s.account_id, s.suspended,
  COALESCE((SELECT array_agg(d.name ORDER BY d.name) FROM domains d WHERE d.site_id = s.id), '{}') AS aliases`;

export interface SiteRow {
  id: string;
  domain: string;
  slug: string;
  type: SiteType;
  doc_root: string;
  php_version: string | null;
  app_port: number | null;
  app_command: string | null;
  proxy_target: string | null;
  enabled: boolean;
  force_https: boolean;
  ssl_enabled: boolean;
  ssl_cert_path: string | null;
  ssl_key_path: string | null;
  ssl_expires_at: Date | null;
  status: SiteDTO['status'];
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
  account_id: string | null;
  suspended: boolean;
  aliases: string[];
}

export function siteDTO(r: SiteRow, sitesRoot = '/var/www/dogpanel'): SiteDTO {
  return {
    id: r.id,
    domain: r.domain,
    slug: r.slug,
    type: r.type,
    docRoot: r.doc_root,
    phpVersion: r.php_version,
    appPort: r.app_port,
    appCommand: r.app_command,
    proxyTarget: r.proxy_target,
    enabled: r.enabled,
    forceHttps: r.force_https,
    sslEnabled: r.ssl_enabled,
    sslExpiresAt: iso(r.ssl_expires_at),
    status: r.status,
    lastError: r.last_error,
    systemUser: siteSystemUser(r.slug),
    rootPath: `${sitesRoot}/${r.slug}`,
    aliases: r.aliases ?? [],
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

export async function getSite(db: Db, id: string): Promise<SiteRow> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw notFound('Sitio');
  const r = await db.query<SiteRow>(`SELECT ${SITE_COLS} FROM sites s WHERE s.id = $1`, [id]);
  if (!r.rows[0]) throw notFound('Sitio');
  return r.rows[0];
}

/**
 * Cuenta a la que está acotada la petición: el id de la cuenta si el usuario es un cliente,
 * o null para el personal del servidor (sin restricción de propiedad).
 */
export function scopeOf(req: FastifyRequest): string | null {
  return req.user?.role === 'client' ? (req.user.accountId ?? '00000000-0000-0000-0000-000000000000') : null;
}

/** Lanza 404 si el recurso pertenece a otra cuenta (nunca revela que existe). */
export function ensureOwned(req: FastifyRequest, ownerAccountId: string | null | undefined, what = 'Recurso'): void {
  const scope = scopeOf(req);
  if (scope && ownerAccountId !== scope) throw notFound(what);
}

/** Como getSite, pero un cliente solo puede obtener los sitios de su cuenta. */
export async function siteFor(db: Db, req: FastifyRequest, id: string): Promise<SiteRow> {
  const s = await getSite(db, id);
  ensureOwned(req, s.account_id, 'Sitio');
  return s;
}

export function buildSpec(s: SiteRow): SiteSpec {
  return siteSpecSchema.parse({
    slug: s.slug,
    domain: s.domain,
    aliases: s.aliases ?? [],
    type: s.type,
    docRoot: s.doc_root,
    phpVersion: s.php_version,
    appPort: s.app_port,
    appCommand: s.app_command,
    proxyTarget: s.proxy_target,
    enabled: s.enabled,
    forceHttps: s.force_https,
    ssl: s.ssl_enabled && s.ssl_cert_path && s.ssl_key_path ? { certPath: s.ssl_cert_path, keyPath: s.ssl_key_path } : null,
  });
}

export function actor(req: FastifyRequest): string {
  return req.user?.username ?? 'system';
}

export const uuidParam = (req: FastifyRequest, key = 'id'): string => {
  const v = (req.params as Record<string, string>)[key] ?? '';
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) throw notFound();
  return v;
};
