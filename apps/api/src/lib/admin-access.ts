import type { FastifyRequest } from 'fastify';
import type { AdminPermission, SiteType } from '@dogpanel/shared';
import type { Db } from '../db.js';

/**
 * Qué necesita un administrador secundario para cada ruta protegida. Es el único sitio donde se
 * decide: una ruta que no figure aquí queda reservada a la cuenta principal (denegación por defecto;
 * una prueba comprueba además que no se olvide ninguna).
 */
export type Rule =
  /** Cualquier administrador con sesión. */
  | 'staff'
  /** Solo la cuenta principal. */
  | 'primary'
  | AdminPermission
  | { any: AdminPermission[] }
  | { all: Rule[] }
  /** Según lo que pida la petición (se evalúa con el cuerpo ya leído). */
  | ((req: FastifyRequest, db: Db) => Rule | Promise<Rule>);

const any = (...p: AdminPermission[]): Rule => ({ any: p });
const all = (...r: Rule[]): Rule => ({ all: r });

const body = (req: FastifyRequest): Record<string, unknown> => (req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {});
const param = (req: FastifyRequest, k: string): string => String((req.params as Record<string, unknown>)?.[k] ?? '');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lectura de apoyo: varias secciones necesitan la lista de sitios o de planes para sus formularios. */
const SITE_LOOKUP = any(
  'domains.view', 'domains.create', 'sites.config', 'files.view', 'files.manage', 'databases.view', 'software.databases', 'sftp.manage',
  'mail.view', 'mail.manage', 'backups.view', 'backups.manage', 'cron.view', 'cron.manage', 'software.view', 'software.php',
);
const PLAN_LOOKUP = any('plans.view', 'plans.create', 'plans.edit', 'plans.limits', 'plans.assign', 'clients.create', 'clients.view');

const componentRule = (component: string): AdminPermission | null => {
  if (component === 'php') return 'software.php';
  if (component === 'nodejs') return 'software.node';
  if (component === 'python') return 'software.python';
  if (component.startsWith('dotnet')) return 'software.dotnet';
  if (component === 'nginx' || component === 'apache') return 'software.webserver';
  if (['mariadb', 'postgresql', 'dbadmin'].includes(component)) return 'software.databases';
  return null;
};

/** Controlar una aplicación exige además gestionar su tecnología. */
const runtimeRule = async (req: FastifyRequest, db: Db): Promise<Rule> => {
  const id = param(req, 'id');
  const type = UUID.test(id) ? (await db.query<{ type: SiteType }>('SELECT type FROM sites WHERE id = $1', [id])).rows[0]?.type : undefined;
  const tech: AdminPermission = type === 'python' ? 'software.python' : type === 'aspnet' ? 'software.dotnet' : 'software.node';
  return all('sites.config', tech);
};

const PLAN_LIMIT_FIELDS: Record<string, string> = {
  diskMb: 'disk_mb', maxSites: 'max_sites', maxSubdomains: 'max_subdomains', maxDatabases: 'max_databases', maxSftp: 'max_sftp', maxCron: 'max_cron',
  maxBackups: 'max_backups', maxApps: 'max_apps', appMemoryMb: 'app_memory_mb', cpuPercent: 'cpu_percent', ramMb: 'ram_mb', trafficGb: 'traffic_gb',
  disabledFeatures: 'disabled_features', enabledFeatures: 'enabled_features', phpVersions: 'php_versions', maxMailboxes: 'max_mailboxes',
  maxUploadMb: 'max_upload_mb', disabledExtensions: 'disabled_extensions', disabledApps: 'disabled_apps',
};

/** El formulario envía el plan entero: solo cuentan los campos que de verdad cambian. */
const planUpdateRule = async (req: FastifyRequest, db: Db): Promise<Rule> => {
  const id = param(req, 'id');
  const b = body(req);
  const cur = UUID.test(id) ? (await db.query<Record<string, unknown>>('SELECT * FROM plans WHERE id = $1', [id])).rows[0] : undefined;
  const same = (a: unknown, c: unknown) => JSON.stringify(a ?? null) === JSON.stringify(c ?? null);
  const need: Rule[] = [];
  if (Object.entries(PLAN_LIMIT_FIELDS).some(([k, col]) => k in b && (!cur || !same(b[k], cur[col])))) need.push('plans.limits');
  const other: Record<string, string> = { name: 'name', description: 'description', active: 'active', priceCents: 'price_cents', currency: 'currency', billingPeriod: 'billing_period' };
  if (Object.entries(other).some(([k, col]) => k in b && (!cur || !same(b[k], cur[col])))) need.push('plans.edit');
  return need.length ? all(...need) : any('plans.edit', 'plans.limits');
};

const accountUpdateRule = async (req: FastifyRequest, db: Db): Promise<Rule> => {
  const id = param(req, 'id');
  const b = body(req);
  const need: Rule[] = [];
  if (b.password) need.push('clients.password');
  if (b.planId) {
    const keeps = UUID.test(id) && UUID.test(String(b.planId)) && (await db.query('SELECT 1 FROM accounts WHERE id = $1 AND plan_id = $2', [id, b.planId])).rows.length > 0;
    if (!keeps) need.push('plans.assign');
  }
  if (['email', 'notes', 'expiresAt'].some((k) => b[k] !== undefined)) need.push('clients.edit');
  return need.length ? all(...need) : any('clients.edit', 'plans.assign');
};

export const ADMIN_RULES: Record<string, Rule> = {
  // Inicio y servidor
  'GET /dashboard': 'staff',
  'GET /settings': 'staff',
  'GET /system/info': any('server.status', 'config.view'),
  'GET /metrics/history': any('server.status', 'stats.view'),
  'GET /services': 'server.status',
  'GET /services/:name/diagnose': 'server.status',
  'POST /services/:name/:action': 'server.services',
  'GET /logs/sources': 'server.logs',
  'GET /logs/read': 'server.logs',
  'GET /security/firewall': 'server.security.view',
  'GET /security/ports': 'server.security.view',
  'GET /security/bans': 'server.security.view',
  'GET /security/bans/:ip': 'server.security.view',
  'POST /security/bans': 'server.security.manage',
  'POST /security/bans/unban': 'server.security.manage',
  'PUT /security/trusted': 'server.security.manage',
  'GET /security/locked-users': 'server.security.view',
  'POST /security/locked-users/:id/unlock': 'server.security.manage',
  'POST /security/firewall/rules': 'server.security.manage',
  'DELETE /security/firewall/rules': 'server.security.manage',
  'GET /audit': 'audit.view',
  // Borrar historiales y reiniciar: solo la cuenta principal.
  'DELETE /audit': 'primary',
  'POST /logs/truncate': 'primary',
  'POST /logs/delete-lines': 'primary',
  'POST /system/reboot': 'primary',
  'GET /system/boot': 'staff',
  'DELETE /tasks': 'primary',
  'GET /tasks': 'staff',
  'GET /tasks/:id': 'staff',
  'GET /tasks/:id/events': 'staff',
  'GET /tasks/:id/stream': 'staff',

  // Software
  'GET /software': 'software.view',
  'GET /versions': any('software.view', 'software.php', 'software.node', 'software.python', 'software.dotnet', 'domains.view', 'domains.create', 'sites.config', 'plans.view', 'plans.create', 'plans.limits', 'databases.view', 'software.databases'),
  'POST /versions/node': all('software.install', 'software.node'),
  'POST /versions/php': all('software.install', 'software.php'),
  'POST /software/install': (req) => {
    const tech = componentRule(String(body(req).component ?? ''));
    return tech ? all('software.install', tech) : 'software.install';
  },
  'GET /updates': 'software.view',
  'GET /updates/notice': 'software.view',
  'POST /updates/check': 'software.update',
  'POST /updates/preview': 'software.update',
  'POST /updates/apply': 'software.update',
  'GET /php/admin': any('software.view', 'software.php'),
  'PUT /php/limits': 'software.php',
  'PUT /php/versions/:version/extensions': 'software.php',
  'POST /php/versions/:version/install': all('software.install', 'software.php'),
  'GET /webserver': any('software.view', 'software.webserver'),
  'POST /webserver/test': any('software.view', 'software.webserver'),
  'POST /webserver/reload': 'software.webserver',

  // Panel
  'GET /panel-update': 'panel.update',
  'GET /panel-update/notice': 'panel.update',
  'POST /panel-update/check': 'panel.update',
  'POST /panel-update/apply': 'panel.update',
  'GET /integrations/cloudflare': any('config.view', 'integrations.manage'),
  'PUT /integrations/cloudflare': 'integrations.manage',
  'DELETE /integrations/cloudflare': 'integrations.manage',
  'GET /integrations/cloudflare/zones': 'integrations.manage',
  'PUT /integrations/cloudflare/zone': 'integrations.manage',
  'POST /integrations/cloudflare/check': 'integrations.manage',

  // Administradores: ver la lista es delegable; crearlos o cambiarlos, no.
  'GET /admins': 'admins.view',
  'GET /admins/:id': 'admins.view',
  'POST /admins': 'primary',
  'PATCH /admins/:id': 'primary',
  'POST /admins/:id/password': 'primary',
  'DELETE /admins/:id/sessions': 'primary',
  'DELETE /admins/:id': 'primary',
  'GET /mfa/users': any('admins.view', 'clients.view'),
  // La ruta comprueba además que solo la cuenta principal restablezca a otro administrador.
  'POST /mfa/users/:id/reset': 'clients.password',

  // Clientes y planes
  'GET /accounts': 'clients.view',
  'GET /accounts/:id': 'clients.view',
  'POST /accounts/:id/refresh-usage': 'clients.view',
  'POST /accounts': (req) => (body(req).suspended ? all('clients.create', 'clients.status') : 'clients.create'),
  'PATCH /accounts/:id': accountUpdateRule,
  'POST /accounts/:id/activate': 'clients.status',
  'POST /accounts/:id/suspend': 'clients.status',
  'POST /accounts/:id/unsuspend': 'clients.status',
  'DELETE /accounts/:id': 'clients.delete',
  'GET /clients': 'clients.view',
  'PATCH /clients/:id': 'clients.edit',
  'POST /clients/:id/services': 'plans.assign',
  'POST /clients/:id/password': 'clients.password',
  'DELETE /clients/:id/sessions': 'clients.status',
  'POST /clients/:id/access': 'clients.status',
  'GET /orders': 'billing.view',
  'POST /orders/:id/approve': 'billing.manage',
  'POST /orders/:id/reject': 'billing.manage',
  'GET /plans': PLAN_LOOKUP,
  'POST /plans': all('plans.create', 'plans.limits'),
  'PATCH /plans/:id': planUpdateRule,
  'DELETE /plans/:id': 'plans.delete',

  // Dominios y sitios
  'GET /sites': SITE_LOOKUP,
  'GET /sites/:id': SITE_LOOKUP,
  'GET /sites/options': 'domains.create',
  'GET /domains/owners': 'domains.create',
  'POST /domains/migrate-homes': 'domains.edit',
  'POST /sites': 'domains.create',
  'PATCH /sites/:id': 'sites.config',
  'POST /sites/:id/reapply': 'sites.config',
  'POST /sites/:id/enable': 'domains.status',
  'POST /sites/:id/disable': 'domains.status',
  'DELETE /sites/:id': 'domains.delete',
  'GET /sites/:id/nginx': 'sites.config',
  'GET /sites/:id/status': any('domains.view', 'sites.config'),
  'GET /sites/:id/logs/:kind': any('server.logs', 'sites.config'),
  'POST /sites/:id/app/:action': runtimeRule,
  'POST /sites/:id/dependencies': runtimeRule,
  'POST /sites/:id/publish': runtimeRule,
  'GET /sites/:id/php': any('domains.view', 'sites.config', 'software.php'),
  'PUT /sites/:id/php/extensions': 'sites.config',
  'GET /domains': any('domains.view', 'domains.create'),
  'POST /domains': 'domains.create',
  'DELETE /domains/:id': 'domains.delete',
  'GET /dns': 'domains.view',
  'POST /dns': 'domains.edit',
  'DELETE /dns/:id': 'domains.edit',
  'GET /dns/export/:zone': 'domains.view',
  'GET /ssl': 'domains.view',
  'POST /ssl/:id/issue': 'domains.edit',
  'POST /ssl/:id/custom': 'domains.edit',
  'POST /ssl/:id/disable': 'domains.edit',
  'POST /ssl/:id/refresh': 'domains.view',
  'POST /ssl/renew': 'domains.edit',
  'GET /sites/:id/cloudflare': 'domains.view',
  'PUT /sites/:id/cloudflare': 'domains.edit',
  'DELETE /sites/:id/cloudflare': 'domains.edit',
  'GET /sites/:id/cloudflare/zones': 'domains.view',
  'PUT /sites/:id/cloudflare/zone': 'domains.edit',
  'POST /sites/:id/cloudflare/check': 'domains.edit',

  // Aplicaciones web instalables
  'GET /apps': any('domains.view', 'sites.config', 'software.view'),
  'GET /apps/installs': any('domains.view', 'sites.config', 'software.view'),
  'GET /apps/installs/:id/status': any('domains.view', 'sites.config', 'software.view'),
  'POST /apps/catalog/refresh': 'software.update',
  'PATCH /apps/catalog/:app': 'config.edit',
  'POST /apps/installs': all('software.install', 'sites.config'),
  'POST /apps/installs/:id/update': all('software.update', 'sites.config'),
  'DELETE /apps/installs/:id': all('software.uninstall', 'sites.config'),

  // Bases de datos
  'GET /databases/status': any('databases.view', 'software.databases', 'domains.create'),
  'GET /databases': any('databases.view', 'software.databases', 'domains.create', 'sites.config', 'backups.manage'),
  'POST /databases': 'software.databases',
  'DELETE /databases/:id': 'software.databases',
  'POST /databases/:id/export': 'software.databases',
  'POST /databases/:id/import': 'software.databases',
  'GET /databases/users': 'databases.view',
  'POST /databases/users': 'software.databases',
  'POST /databases/users/:id/password': 'software.databases',
  'DELETE /databases/users/:id': 'software.databases',
  'POST /databases/:id/grants': 'software.databases',
  'DELETE /databases/:id/grants/:userId': 'software.databases',

  // Archivos
  'GET /files/limits': any('files.view', 'files.manage'),
  'GET /files/list': 'files.view',
  'GET /files/read': 'files.view',
  'GET /files/download': 'files.view',
  'PUT /files/write': 'files.manage',
  'POST /files/new': 'files.manage',
  'POST /files/upload': 'files.manage',
  'POST /files/uploads': 'files.manage',
  'PUT /files/uploads/:id': 'files.manage',
  'GET /files/uploads/:id': 'files.manage',
  'DELETE /files/uploads/:id': 'files.manage',
  'POST /files/mkdir': 'files.manage',
  'POST /files/rename': 'files.manage',
  'POST /files/delete': 'files.manage',
  'POST /files/copy': 'files.manage',
  'POST /files/move': 'files.manage',
  'POST /files/extract': 'files.manage',
  'GET /files/extract': 'files.manage',
  'GET /files/extract/:id': 'files.manage',
  'POST /files/fix-permissions': 'files.manage',
  'POST /files/chmod': 'files.manage',

  // SFTP, copias, cron y correo
  'GET /sftp': 'sftp.manage',
  'POST /sftp': 'sftp.manage',
  'POST /sftp/:id/password': 'sftp.manage',
  'POST /sftp/:id/:state': 'sftp.manage',
  'DELETE /sftp/:id': 'sftp.manage',
  'GET /backups': 'backups.view',
  'POST /backups': 'backups.manage',
  'POST /backups/:id/verify': 'backups.view',
  'POST /backups/:id/restore': 'backups.restore',
  'DELETE /backups/:id': 'backups.manage',
  'GET /backups/schedules': 'backups.view',
  'POST /backups/schedules': 'backups.manage',
  'PATCH /backups/schedules/:id': 'backups.manage',
  'DELETE /backups/schedules/:id': 'backups.manage',
  'POST /backups/schedules/:id/run': 'backups.manage',
  'GET /cron': 'cron.view',
  'POST /cron': 'cron.manage',
  'PATCH /cron/:id': 'cron.manage',
  'DELETE /cron/:id': 'cron.manage',
  'GET /cron/:id/history': 'cron.view',
  'GET /mail': 'mail.view',
  'POST /mail': 'mail.manage',
  'PATCH /mail/:id': 'mail.manage',
  'DELETE /mail/:id': 'mail.manage',
  'GET /mail/dns/:domain': 'mail.view',
};

export async function satisfies(rule: Rule, granted: ReadonlySet<string>, req: FastifyRequest, db: Db): Promise<boolean> {
  if (rule === 'staff') return true;
  if (rule === 'primary') return false;
  if (typeof rule === 'function') return satisfies(await rule(req, db), granted, req, db);
  if (typeof rule === 'string') return granted.has(rule);
  if ('any' in rule) return rule.any.some((p) => granted.has(p));
  for (const r of rule.all) if (!(await satisfies(r, granted, req, db))) return false;
  return true;
}

/** ¿Puede el administrador secundario usar la ruta de esta petición? */
export async function staffAllowed(db: Db, req: FastifyRequest): Promise<boolean> {
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const rule = ADMIN_RULES[`${method} ${(req.routeOptions.url ?? '').replace(/^\/api/, '')}`];
  return rule !== undefined && satisfies(rule, new Set(req.user?.adminPermissions ?? []), req, db);
}
