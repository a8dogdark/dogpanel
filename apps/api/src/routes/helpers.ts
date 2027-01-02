import type { FastifyInstance, FastifyReply, FastifyRequest, RouteShorthandOptions } from 'fastify';
import { clientBodyMb, MAX_UPLOAD_MB, PHP_DEFAULTS, SITE_TYPE_INFO, siteSpecSchema, siteSystemUser, type AppBinding, type Permission, type SiteDTO, type SiteSpec, type SiteType, type PhpSettings } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { notFound } from '../lib/errors.js';
import { iso } from '../lib/services.js';

type Handler = (req: FastifyRequest, reply: FastifyReply) => Promise<unknown>;
type Access = Permission | 'public' | 'authenticated';

/**
 * Definición de rutas que OBLIGA a declarar el nivel de acceso de cada una.
 */
import { accountLimits } from '../lib/hosting.js';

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

export const SITE_COLS = `s.id, s.domain, s.slug, s.type, s.doc_root, s.php_version, s.app_port, s.app_command, s.app_dir, s.proxy_target, s.dotnet_version,
  s.enabled, s.force_https, s.ssl_enabled, s.ssl_cert_path, s.ssl_key_path, s.ssl_expires_at, s.status, s.last_error,
  s.created_at, s.updated_at, s.account_id, s.suspended, s.in_home, s.welcome_pending,
  (SELECT u.username FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.id = s.account_id) AS owner_name,
  (SELECT p.app_memory_mb FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = s.account_id) AS app_memory_mb,
  (SELECT p.cpu_percent FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = s.account_id) AS cpu_percent,
  (SELECT p.ram_mb FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = s.account_id) AS ram_mb,
  (SELECT p.disk_mb FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = s.account_id) AS disk_mb,
  COALESCE((SELECT a.over_quota FROM accounts a WHERE a.id = s.account_id), false) AS over_quota,
  COALESCE((SELECT a.over_traffic FROM accounts a WHERE a.id = s.account_id), false) AS over_traffic,
  s.kind, s.parent_id, s.php_extensions_off,
  (SELECT p.max_upload_mb FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = s.account_id) AS max_upload_mb,
  (SELECT p.disabled_extensions FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = s.account_id) AS plan_extensions_off,
  (SELECT value FROM settings WHERE key = 'php_limits') AS php_limits,
  COALESCE((SELECT json_agg(json_build_object('app', i.app, 'path', i.path) ORDER BY i.path) FROM app_installs i WHERE i.site_id = s.id), '[]') AS apps,
  s.php_settings, s.node_version, s.web_server, s.apache_port, s.ssl_custom,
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
  app_dir: string;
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
  in_home: boolean;
  owner_name: string | null;
  suspended: boolean;
  app_memory_mb: number | null;
  cpu_percent: number | null;
  ram_mb: number | null;
  disk_mb: number | null;
  over_quota: boolean;
  over_traffic: boolean;
  /** Dominio nuevo al que aún no se le ha puesto la página de bienvenida. */
  welcome_pending: boolean;
  php_settings: PhpSettings;
  node_version: string | null;
  dotnet_version: '8' | '10' | null;
  web_server: 'nginx' | 'apache';
  apache_port: number | null;
  ssl_custom: boolean;
  aliases: string[];
  kind: SiteDTO['kind'];
  parent_id: string | null;
  php_extensions_off: string[];
  max_upload_mb: number | null;
  plan_extensions_off: string[] | null;
  php_limits: PhpServerSettings | null;
  apps: AppBinding[];
}

/** Ajustes de PHP de todo el servidor (tabla settings, clave php_limits). */
export interface PhpServerSettings {
  serverMaxUploadMb?: number;
  disabledExtensions?: Record<string, string[]>;
}

/** Subida máxima que puede configurar un sitio: la menor entre el plan y el servidor. */
export function uploadCeilingMb(s: Pick<SiteRow, 'max_upload_mb' | 'php_limits'>): number {
  return Math.min(MAX_UPLOAD_MB, s.max_upload_mb ?? MAX_UPLOAD_MB, s.php_limits?.serverMaxUploadMb ?? MAX_UPLOAD_MB);
}

/** Ajustes que se aplican: nunca por encima del límite vigente, aunque el plan haya bajado después. */
export function appliedPhpSettings(s: SiteRow): PhpSettings {
  // Solo los sitios con PHP reciben los valores predeterminados.
  const out: PhpSettings = { ...(SITE_TYPE_INFO[s.type].runtime === 'php' ? PHP_DEFAULTS : {}), ...(s.php_settings ?? {}) };
  const max = uploadCeilingMb(s);
  if (out.uploadMaxMb !== undefined) out.uploadMaxMb = Math.min(out.uploadMaxMb, max);
  if (out.postMaxMb !== undefined) out.postMaxMb = Math.min(out.postMaxMb, max);
  return out;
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
    appDir: r.app_dir,
    inHome: r.in_home,
    accountId: r.account_id,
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
    kind: r.kind,
    parentId: r.parent_id,
    phpSettings: r.php_settings ?? {},
    nodeVersion: r.node_version,
    dotnetVersion: r.dotnet_version,
    webServer: r.web_server,
    sslCustom: r.ssl_custom,
    overQuota: r.over_quota,
    overTraffic: r.over_traffic,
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
    appMemoryMb: s.app_memory_mb,
    owner: s.account_id && s.owner_name ? { id: s.account_id, name: s.owner_name.toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 32) || 'cuenta' } : null,
    account: s.account_id ? accountLimits(s.account_id, s.cpu_percent, s.ram_mb) : null,
    readOnly: s.over_quota,
    overTraffic: s.over_traffic,
    diskQuotaMb: s.disk_mb,
    phpSettings: appliedPhpSettings(s),
    phpExtensionsOff: [...new Set([...(s.php_extensions_off ?? []), ...(s.plan_extensions_off ?? [])])],
    phpExtensionsOffByVersion: s.php_limits?.disabledExtensions ?? {},
    apps: s.apps ?? [],
    nodeVersion: s.node_version,
    dotnetVersion: s.dotnet_version,
    webServer: s.web_server,
    apachePort: s.apache_port,
    clientMaxBodyMb: clientBodyMb(appliedPhpSettings(s)),
    appCommand: s.app_command,
    appDir: s.app_dir,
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
