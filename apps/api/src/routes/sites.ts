import type { FastifyInstance, FastifyRequest } from 'fastify';
import { checkPhpSettings } from './php.js';
import { applySiteById, planFeatures, requireFeature, syncAllCron, syncDns, syncMail } from '../lib/hosting.js';
import { z } from 'zod';
import {
  appCommandSchema,
  appDirSchema,
  appPortSchema,
  isPrivateDocRoot,
  projectNameSchema,
  DNS_RECORD_TYPES,
  docRootSchema,
  domainSchema,
  phpVersionSchema,
  proxyTargetSchema,
  renderNginxVhost,
  SITE_TYPE_INFO,
  SITE_TYPES,
  slugFromDomain,
  type DnsRecordDTO,
  type PlanFeature,
  type SiteOptionsDTO,
  type VersionsDTO,
  type DomainDTO,
  type SiteDTO,
  type SiteType,
  NODE_VERSIONS,
  DOTNET_VERSIONS,
  commandFitsType,
  COMMAND_MISMATCH,
  phpSettingsSchema,
  dnsEntrySchema,
} from '@dogpanel/shared';
import { badRequest, conflict, HttpError, isUniqueViolation, notFound, parse } from '../lib/errors.js';
import { audit, iso, runTask } from '../lib/services.js';
import { enforceLimit, ensureDiskAvailable, ensureDomainNotForeign, withAccountLock } from '../lib/accounts.js';
import { freeDomainSuffix } from '../lib/clients.js';
import { actor, buildSpec, getSite, router, scopeOf, siteFor, SITE_COLS, siteDTO, uuidParam, type SiteRow } from './helpers.js';

const publicDocRoot = docRootSchema.refine((p) => !isPrivateDocRoot(p), 'deploy/ y process/ son privadas: no pueden publicarse');

/** Un cliente solo publica public_html (y app/public en los Laravel creados antes de la 1.0.5). */
function ensureClientDocRoot(type: SiteType, docRoot: string): void {
  const top = docRoot.split('/').filter((s) => s && s !== '.').join('/');
  if (top === 'public_html' || top.startsWith('public_html/') || (type === 'laravel' && top === 'app/public')) return;
  throw new HttpError(422, 'VALIDATION', 'La carpeta pública de su dominio es public_html (o una carpeta dentro de ella)');
}

const siteCreate = z
  .object({
    domain: domainSchema,
    type: z.enum(SITE_TYPES),
    docRoot: publicDocRoot.optional(),
    appDir: appDirSchema.optional(),
    phpVersion: phpVersionSchema.nullable().optional(),
    appPort: appPortSchema.nullable().optional(),
    appCommand: appCommandSchema.nullable().optional(),
    proxyTarget: proxyTargetSchema.nullable().optional(),
    forceHttps: z.boolean().optional(),
    webServer: z.enum(['nginx', 'apache']).optional(),
    nodeVersion: z.enum(NODE_VERSIONS).nullable().optional(),
    dotnetVersion: z.enum(DOTNET_VERSIONS).nullable().optional(),
    /** Solo personal: asigna el sitio a una cuenta de hosting. */
    accountId: z.string().uuid().nullable().optional(),
  })
  .superRefine((v, ctx) => {
    const rt = SITE_TYPE_INFO[v.type].runtime;
    if (rt === 'process') {
      if (!v.appCommand) ctx.addIssue({ code: 'custom', path: ['appCommand'], message: 'Requerido para aplicaciones Node/Python' });
      else if (!commandFitsType(v.type, v.appCommand)) ctx.addIssue({ code: 'custom', path: ['appCommand'], message: COMMAND_MISMATCH });
    }
    if (v.type === 'aspnet' && !v.dotnetVersion) ctx.addIssue({ code: 'custom', path: ['dotnetVersion'], message: 'Elija la versión de .NET' });
    if (rt === 'proxy' && !v.proxyTarget) ctx.addIssue({ code: 'custom', path: ['proxyTarget'], message: 'Requerido para proxy inverso' });
  });

const siteUpdate = z.object({
  docRoot: publicDocRoot.optional(),
  appDir: appDirSchema.optional(),
  phpVersion: phpVersionSchema.nullable().optional(),
  appPort: appPortSchema.nullable().optional(),
  appCommand: appCommandSchema.nullable().optional(),
  proxyTarget: proxyTargetSchema.nullable().optional(),
  forceHttps: z.boolean().optional(),
  webServer: z.enum(['nginx', 'apache']).optional(),
  nodeVersion: z.enum(NODE_VERSIONS).nullable().optional(),
  dotnetVersion: z.enum(DOTNET_VERSIONS).optional(),
  phpSettings: phpSettingsSchema.optional(),
});

export async function siteRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;
  const sitesRoot = process.env.DOGPANEL_SITES_ROOT ?? '/var/www/dogpanel';

  /** Aplica la configuración del sitio en el servidor y actualiza su estado. */
  async function applySite(req: FastifyRequest, id: string) {
    await applySiteById(app, id, actor(req));
    return siteDTO(await getSite(db, id), sitesRoot);
  }

  const syncCron = (req: FastifyRequest) => syncAllCron(app, actor(req));

  /** Versión de PHP permitida por el plan; si no se indica y el plan restringe, la más reciente. */
  async function phpFor(accountId: string | null, requested: string | null): Promise<string | null> {
    if (!accountId) return requested;
    const { phpVersions } = await planFeatures(db, accountId);
    if (!phpVersions.length) return requested;
    if (requested && !phpVersions.includes(requested)) throw new HttpError(403, 'NOT_IN_PLAN', `Su plan no incluye PHP ${requested}`);
    if (requested) return requested;
    const installed = (await app.agent.call<{ php: string[] }>('versions.status', {})).php;
    const best = installed.filter((v) => phpVersions.includes(v)).at(-1);
    if (!best) throw new HttpError(409, 'PHP_NOT_INSTALLED', 'El servidor no tiene ninguna de las versiones de PHP de su plan');
    return best;
  }

  async function freeApachePort(): Promise<number> {
    const used = new Set((await db.query<{ apache_port: number }>('SELECT apache_port FROM sites WHERE apache_port IS NOT NULL')).rows.map((x) => x.apache_port));
    for (let p = 20_000; p < 30_000; p++) if (!used.has(p)) return p;
    throw conflict('No quedan puertos libres para Apache');
  }

  r.get('/sites', 'sites:read', async (req) => {
    const res = await db.query<SiteRow>(`SELECT ${SITE_COLS} FROM sites s WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY s.domain`, [scopeOf(req)]);
    return res.rows.map((s) => siteDTO(s, sitesRoot));
  });

  r.get('/sites/:id', 'sites:read', async (req) => siteDTO(await siteFor(db, req, uuidParam(req)), sitesRoot));

  type SiteCreateInput = z.infer<typeof siteCreate>;

  /** Tecnologías y versiones que admite un sitio nuevo de `accountId` en este servidor. */
  async function siteOptions(accountId: string | null): Promise<SiteOptionsDTO> {
    const v = await app.agent.call<VersionsDTO>('versions.status', {});
    const plan = accountId ? await planFeatures(db, accountId) : { disabled: [], phpVersions: [] as string[] };
    const has = (f: PlanFeature) => !plan.disabled.includes(f);
    const php = has('php') ? v.php.filter((x) => !plan.phpVersions.length || plan.phpVersions.includes(x)) : [];
    const node = has('node') ? { system: v.node.system, installed: v.node.installed } : { system: '', installed: [] };
    const python = has('python') ? v.python : null;
    const dotnet = has('aspnet') ? v.dotnet : [];
    const available: Record<SiteType, boolean> = {
      static: true,
      react: true,
      php: php.length > 0,
      laravel: php.length > 0,
      wordpress: php.length > 0,
      node: Boolean(node.system || node.installed.length),
      python: Boolean(python),
      aspnet: dotnet.length > 0,
      proxy: false,
    };
    const engines = has('databases') ? await app.agent.call<Record<'mariadb' | 'postgresql', { installed: boolean }>>('db.status', {}) : null;
    return {
      types: SITE_TYPES.filter((t) => available[t]),
      php,
      node,
      python,
      dotnet,
      apache: has('apache') && v.apache,
      databases: engines ? (['mariadb', 'postgresql'] as const).filter((e) => engines[e].installed) : [],
      ssl: has('ssl'),
    };
  }

  /** El plan y el servidor deciden: ocultar una opción en la interfaz no basta. */
  async function ensureAvailable(accountId: string | null, type: SiteType, pick: { phpVersion?: string | null; nodeVersion?: string | null; dotnetVersion?: string | null }) {
    const runtime = SITE_TYPE_INFO[type].runtime;
    if (runtime === 'php') await requireFeature(db, accountId, 'php');
    if (type === 'node' || type === 'python' || type === 'aspnet') await requireFeature(db, accountId, type);
    if (runtime === 'nginx' || runtime === 'proxy') return;
    if (accountId && pick.phpVersion && runtime === 'php') {
      const { phpVersions } = await planFeatures(db, accountId);
      if (phpVersions.length && !phpVersions.includes(pick.phpVersion)) throw new HttpError(403, 'NOT_IN_PLAN', `Su plan no incluye PHP ${pick.phpVersion}`);
    }
    const o = await siteOptions(accountId);
    const missing = (what: string) => new HttpError(409, 'NOT_INSTALLED', `${what} no está instalado en el servidor`);
    if (!o.types.includes(type)) throw missing(SITE_TYPE_INFO[type].label);
    if (pick.phpVersion && runtime === 'php' && !o.php.includes(pick.phpVersion)) throw missing(`PHP ${pick.phpVersion}`);
    if (pick.nodeVersion && type === 'node' && !o.node.installed.includes(pick.nodeVersion)) throw missing(`Node.js ${pick.nodeVersion}`);
    if (pick.dotnetVersion && type === 'aspnet' && !o.dotnet.includes(pick.dotnetVersion)) throw missing(`.NET ${pick.dotnetVersion}`);
  }

  r.get('/sites/options', 'sites:write', async (req) => {
    const q = parse(z.object({ accountId: z.string().uuid().optional() }), req.query);
    const scope = scopeOf(req);
    const options = await siteOptions(scope ?? q.accountId ?? null);
    // Los proxies inversos son solo del personal.
    return scope ? options : { ...options, types: [...options.types, 'proxy' as const] };
  });

  /** Registra el sitio (propiedad de `accountId`) y lo aplica en el servidor. */
  async function createSite(req: FastifyRequest, b: SiteCreateInput, accountId: string | null, parent: Parent | null = null, rollback = false) {
    const taken = await db.query('SELECT 1 FROM sites WHERE domain = $1 UNION SELECT 1 FROM domains WHERE name = $1', [b.domain]);
    if (taken.rows.length) throw conflict('El dominio ya está en uso');
    // Sin sesión de personal (cliente o tarea interna) se aplica la regla. El personal sí puede delegar subdominios entre cuentas.
    if (accountId && (!req.user || req.user.role === 'client')) {
      await ensureDomainNotForeign(db, b.domain, accountId, await freeDomainSuffix(db));
    }
    const rtCheck = SITE_TYPE_INFO[b.type].runtime;
    // Un subdominio hereda la versión de PHP de su dominio: se comprueba la pedida expresamente.
    await ensureAvailable(accountId, b.type, b);
    // Un subdominio hereda la versión de PHP de su dominio.
    const phpVersion = rtCheck === 'php' ? await phpFor(accountId, b.phpVersion ?? parent?.php_version ?? null) : null;
    const kind = parent ? 'subdomain' : 'domain';
    let apachePort: number | null = null;
    if (b.webServer === 'apache') {
      if (rtCheck === 'process' || rtCheck === 'proxy') throw new HttpError(422, 'VALIDATION', 'Apache solo se ofrece para sitios estáticos y PHP');
      await requireFeature(db, accountId, 'apache');
      if (!(await app.agent.call<{ apache: boolean }>('versions.status', {})).apache) throw new HttpError(409, 'APACHE_NOT_INSTALLED', 'Apache no está instalado en el servidor');
      apachePort = await freeApachePort();
    }
    let slug = slugFromDomain(b.domain);
    const usedSlug = async (s: string) =>
      (await db.query('SELECT 1 FROM sites WHERE slug = $1 UNION SELECT 1 FROM retired_slugs WHERE slug = $1 AND account_id IS DISTINCT FROM $2::uuid', [s, accountId])).rows.length > 0;
    for (let i = 2; await usedSlug(slug); i++) {
      slug = `${slugFromDomain(b.domain).slice(0, 28)}-${i}`;
    }
    const rt = SITE_TYPE_INFO[b.type].runtime;
    // Para poder deshacer sin borrar nada anterior: ¿había ya archivos con este identificador?
    const hadFiles = rollback ? (await app.agent.call<{ dirExists: boolean }>('sites.status', { slug })).dirExists : false;
    const retired = rollback ? (await db.query<{ account_id: string | null }>('SELECT account_id FROM retired_slugs WHERE slug = $1', [slug])).rows[0] : undefined;
    let id: string;
    try {
      const res = await db.query<{ id: string }>(
        `INSERT INTO sites (domain, slug, type, doc_root, php_version, app_port, app_command, proxy_target, force_https, account_id, web_server, apache_port, node_version, kind, parent_id, dotnet_version, app_dir, welcome_pending)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,true) RETURNING id`,
        [
          b.domain,
          slug,
          b.type,
          b.docRoot ?? SITE_TYPE_INFO[b.type].defaultDocRoot,
          phpVersion,
          rt === 'process' ? (b.appPort ?? null) : null,
          rt === 'process' ? (b.appCommand ?? null) : null,
          rt === 'proxy' ? (b.proxyTarget ?? null) : null,
          b.forceHttps ?? true,
          accountId,
          apachePort ? 'apache' : 'nginx',
          apachePort,
          b.type === 'node' ? (b.nodeVersion ?? null) : null,
          kind,
          parent?.id ?? null,
          b.type === 'aspnet' ? (b.dotnetVersion ?? null) : null,
          rt === 'process' ? (b.appDir ?? 'app') : 'app',
        ],
      );
      id = res.rows[0]!.id;
      await db.query('DELETE FROM retired_slugs WHERE slug = $1', [slug]);
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('Dominio o puerto de aplicación ya en uso');
      throw e;
    }
    await audit(db, req, 'sites.create', b.domain, true, { type: b.type, accountId });
    try {
      return await applySite(req, id);
    } catch (e) {
      if (rollback) {
        try {
          // Solo se borran archivos si los creó este mismo alta.
          await app.agent.call('sites.remove', { slug, deleteFiles: !hadFiles }, { actor: actor(req), timeoutMs: 120_000 });
          await db.query('DELETE FROM sites WHERE id = $1', [id]);
          if (retired) await db.query('INSERT INTO retired_slugs (slug, account_id) VALUES ($1, $2) ON CONFLICT (slug) DO NOTHING', [slug, retired.account_id]);
          await audit(db, req, 'sites.create_rollback', b.domain, true, { error: e instanceof Error ? e.message.slice(0, 500) : 'error' });
          const status = e instanceof HttpError ? e.status : 502;
          const code = e instanceof HttpError ? e.code : 'APPLY_FAILED';
          throw new HttpError(status, code, `No se pudo crear el dominio y se deshicieron los cambios: ${e instanceof Error ? e.message : String(e)}`);
        } catch (undo) {
          if (undo instanceof HttpError) throw undo;
          // Si ni siquiera se puede limpiar, el registro queda visible para eliminarlo después.
        }
      }
      // El registro se conserva en estado "error" para poder reintentar o eliminar.
      if (e instanceof HttpError) throw new HttpError(e.status, e.code, `Sitio registrado pero no aplicado: ${e.message}`);
      throw e;
    }
  }

  type Parent = { id: string; domain: string; account_id: string | null; php_version: string | null };

  /** Dominio de la misma cuenta del que `domain` es subdominio (el más específico). */
  async function parentOf(domain: string, accountId: string | null): Promise<Parent | null> {
    const rows = await db.query<Parent>(
      'SELECT id, domain, account_id, php_version FROM sites WHERE account_id IS NOT DISTINCT FROM $1::uuid ORDER BY length(domain) DESC',
      [accountId],
    );
    return rows.rows.find((s) => domain.endsWith(`.${s.domain}`)) ?? null;
  }

  /** Alta de un dominio por un cliente, con los límites de su plan según el tipo. */
  function createForClient(req: FastifyRequest, b: SiteCreateInput, scope: string, parent: Parent | null) {
    const rt = SITE_TYPE_INFO[b.type].runtime;
    // Los proxies inversos permitirían a un cliente alcanzar servicios internos del servidor.
    if (rt === 'proxy') throw new HttpError(403, 'NOT_ALLOWED', 'Los proxies inversos solo los crea el administrador');
    if (b.docRoot !== undefined) ensureClientDocRoot(b.type, b.docRoot);
    return withAccountLock(scope, async () => {
      if (b.type === 'node' || b.type === 'python' || b.type === 'aspnet') await requireFeature(db, scope, b.type);
      await enforceLimit(db, scope, parent ? 'subdomains' : 'sites');
      if (rt === 'process') await enforceLimit(db, scope, 'apps');
      await ensureDiskAvailable(app, scope);
      // El puerto lo asigna el servidor: un cliente no puede elegir el de otro servicio.
      // La carpeta pública de un dominio propio es public_html (Laravel: public_html/public).
      const input = { ...b, docRoot: b.docRoot ?? (b.type === 'laravel' ? 'public_html/public' : 'public_html') };
      return createSite(req, rt === 'process' ? { ...input, appPort: await freeAppPort() } : input, scope, parent, true);
    });
  }

  /** Primer puerto libre para una aplicación (rango 10000-19999). */
  async function freeAppPort(): Promise<number> {
    const used = new Set((await db.query<{ app_port: number }>('SELECT app_port FROM sites WHERE app_port IS NOT NULL')).rows.map((x) => x.app_port));
    for (let p = 10_000; p < 20_000; p++) if (!used.has(p)) return p;
    throw conflict('No quedan puertos libres para aplicaciones');
  }

  /** Todo dominio nuevo tiene un usuario propietario. */
  async function requireOwner(accountId: string | null | undefined): Promise<string> {
    if (!accountId) throw new HttpError(422, 'OWNER_REQUIRED', 'Seleccione el usuario propietario del dominio');
    if (!(await db.query('SELECT 1 FROM accounts WHERE id = $1', [accountId])).rows.length) throw notFound('Cuenta');
    return accountId;
  }

  /** Usuarios que pueden recibir un dominio. */
  r.get('/domains/owners', 'sites:write', async (req) => {
    if (scopeOf(req)) throw new HttpError(403, 'NOT_ALLOWED', 'Solo el administrador ve los usuarios');
    const res = await db.query<{ id: string; username: string }>('SELECT a.id, u.username FROM accounts a JOIN users u ON u.id = a.user_id ORDER BY lower(u.username)');
    return res.rows;
  });

  /** Traslada a /home/<usuario>/dominios/ los dominios anteriores que tienen propietario. */
  r.post('/domains/migrate-homes', 'sites:write', async (req) => {
    if (scopeOf(req)) throw new HttpError(403, 'NOT_ALLOWED', 'Solo el administrador puede trasladar dominios');
    const pending = await db.query<{ id: string; domain: string }>('SELECT id, domain FROM sites WHERE account_id IS NOT NULL AND NOT in_home ORDER BY domain');
    if (!pending.rows.length) throw conflict('No hay dominios pendientes de trasladar');
    await audit(db, req, 'domains.migrate_homes', `${pending.rows.length} dominio(s)`);
    const taskId = await runTask(db, { type: 'sites.migrate', title: `Trasladar ${pending.rows.length} dominio(s) a /home`, createdBy: actor(req) }, async () => {
      const moved: string[] = [];
      const failed: string[] = [];
      for (const p of pending.rows) {
        try {
          const s = await siteFor(db, req, p.id);
          const sftp = await db.query<{ username: string }>('SELECT username FROM sftp_accounts WHERE site_id = $1', [p.id]);
          await app.agent.call('sites.migrate', { spec: buildSpec(s), sftpUsers: sftp.rows.map((x) => x.username) }, { timeoutMs: 6 * 3600_000, actor: actor(req) });
          await db.query('UPDATE sites SET in_home = true WHERE id = $1', [p.id]);
          moved.push(p.domain);
        } catch (e) {
          failed.push(`${p.domain}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      // Las tareas cron llevan la ruta del dominio en su unidad y su script.
      if (moved.length) await syncCron(req).catch((e: unknown) => failed.push(`tareas cron: ${e instanceof Error ? e.message : String(e)}`));
      if (failed.length) throw new Error(`Trasladados: ${moved.length}. Sin trasladar (siguen funcionando): ${failed.join('; ')}`);
      return { moved };
    });
    return { taskId };
  });

  r.post('/sites', 'sites:write', async (req, reply) => {
    const b = parse(siteCreate, req.body);
    const scope = scopeOf(req);
    const rt = SITE_TYPE_INFO[b.type].runtime;
    if (scope) return reply.status(201).send(await createForClient(req, b, scope, await parentOf(b.domain, scope)));
    if (rt === 'process' && !b.appPort) throw new HttpError(422, 'VALIDATION', 'appPort: Requerido para aplicaciones Node/Python');
    const owner = await requireOwner(b.accountId);
    return reply.status(201).send(await createSite(req, b, owner, await parentOf(b.domain, owner)));
  });

  r.patch('/sites/:id', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(siteUpdate, req.body);
    const s = await siteFor(db, req, id);
    const rt = SITE_TYPE_INFO[s.type].runtime;
    if (rt === 'php' && b.phpVersion !== undefined) b.phpVersion = await phpFor(s.account_id, b.phpVersion);
    // Solo se comprueba lo que cambia: un sitio ya configurado se puede seguir editando.
    const changed = <T,>(next: T, current: T) => (next && next !== current ? next : undefined);
    const pick = {
      phpVersion: changed(b.phpVersion, s.php_version),
      nodeVersion: changed(b.nodeVersion, s.node_version),
      dotnetVersion: changed<string | null | undefined>(b.dotnetVersion, s.dotnet_version),
    };
    if (pick.phpVersion || pick.nodeVersion || pick.dotnetVersion) await ensureAvailable(s.account_id, s.type, pick);
    if (rt === 'php' && b.phpSettings) await checkPhpSettings(app, s, b.phpSettings);
    if (b.webServer === 'apache') {
      if (rt === 'process' || rt === 'proxy') throw new HttpError(422, 'VALIDATION', 'Apache solo se ofrece para sitios estáticos y PHP');
      await requireFeature(db, s.account_id, 'apache');
      if (!(await app.agent.call<{ apache: boolean }>('versions.status', {})).apache) throw new HttpError(409, 'APACHE_NOT_INSTALLED', 'Apache no está instalado en el servidor');
    }
    if (rt === 'process' && b.appCommand && !commandFitsType(s.type, b.appCommand)) throw new HttpError(422, 'VALIDATION', `appCommand: ${COMMAND_MISMATCH}`);
    const apachePort = b.webServer === 'apache' ? (s.apache_port ?? (await freeApachePort())) : null;
    if (scopeOf(req)) {
      // La interfaz envía siempre la carpeta actual: solo se valida si cambia.
      if (b.docRoot !== undefined && b.docRoot !== s.doc_root) ensureClientDocRoot(s.type, b.docRoot);
      b.appPort = undefined;
      if (rt === 'proxy' && b.proxyTarget !== undefined) throw new HttpError(403, 'NOT_ALLOWED', 'El destino del proxy lo configura el administrador');
    }
    try {
      await db.query(
        `UPDATE sites SET doc_root = COALESCE($2, doc_root),
           php_version = CASE WHEN $3::boolean THEN $4 ELSE php_version END,
           app_port = CASE WHEN $5::boolean THEN $6::int ELSE app_port END,
           app_command = CASE WHEN $5::boolean THEN $7 ELSE app_command END,
           proxy_target = CASE WHEN $8::boolean THEN $9 ELSE proxy_target END,
           force_https = COALESCE($10, force_https),
           web_server = COALESCE($11, web_server),
           apache_port = CASE WHEN $11::text IS NULL THEN apache_port ELSE $12::int END,
           node_version = CASE WHEN $13::boolean THEN $14 ELSE node_version END,
           php_settings = COALESCE($15::jsonb, php_settings), dotnet_version = COALESCE($16, dotnet_version),
           app_dir = COALESCE($17, app_dir), updated_at = now()
         WHERE id = $1`,
        [
          id,
          b.docRoot ?? null,
          rt === 'php' && b.phpVersion !== undefined,
          b.phpVersion ?? null,
          rt === 'process' && (b.appPort !== undefined || b.appCommand !== undefined),
          b.appPort ?? s.app_port,
          b.appCommand ?? s.app_command,
          rt === 'proxy' && b.proxyTarget !== undefined,
          b.proxyTarget ?? null,
          b.forceHttps ?? null,
          b.webServer ?? null,
          apachePort,
          rt === 'process' && b.nodeVersion !== undefined,
          b.nodeVersion ?? null,
          rt === 'php' && b.phpSettings ? JSON.stringify(b.phpSettings) : null,
          s.type === 'aspnet' ? (b.dotnetVersion ?? null) : null,
          rt === 'process' ? (b.appDir ?? null) : null,
        ],
      );
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('El puerto de aplicación ya está en uso');
      throw e;
    }
    await audit(db, req, 'sites.update', s.domain, true, b);
    return applySite(req, id);
  });

  r.post('/sites/:id/reapply', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    await audit(db, req, 'sites.reapply', s.domain);
    return applySite(req, id);
  });

  r.post('/sites/:id/enable', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    if (scopeOf(req) && s.suspended) throw new HttpError(403, 'SUSPENDED', 'El sitio fue suspendido por el administrador');
    await db.query('UPDATE sites SET enabled = true WHERE id = $1', [id]);
    await audit(db, req, 'sites.enable', s.domain);
    return applySite(req, id);
  });

  r.post('/sites/:id/disable', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    await db.query('UPDATE sites SET enabled = false WHERE id = $1', [id]);
    await audit(db, req, 'sites.disable', s.domain);
    return applySite(req, id);
  });

  r.del('/sites/:id', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ confirm: z.string(), deleteFiles: z.boolean().default(false) }), req.body ?? {});
    const s = await siteFor(db, req, id);
    if (b.confirm !== s.domain) throw badRequest('Debe escribir el dominio exacto para confirmar la eliminación');
    if (!b.deleteFiles) {
      await db.query(
        'INSERT INTO retired_slugs (slug, account_id) VALUES ($1, $2) ON CONFLICT (slug) DO UPDATE SET account_id = EXCLUDED.account_id',
        [s.slug, s.account_id],
      );
    }
    const children = await db.query<{ domain: string }>('SELECT domain FROM sites WHERE parent_id = $1 ORDER BY domain', [id]);
    if (children.rows.length) {
      throw conflict(`Elimine primero sus subdominios: ${children.rows.map((c) => c.domain).join(', ')}`);
    }
    const sftp = await db.query<{ username: string }>('SELECT username FROM sftp_accounts WHERE site_id = $1', [id]);
    for (const a of sftp.rows) {
      await app.agent.call('sftp.delete', { username: a.username }, { actor: actor(req) }).catch(() => {});
    }
    await app.agent.call('sites.remove', { slug: s.slug, deleteFiles: b.deleteFiles }, { timeoutMs: 300_000, actor: actor(req) });
    // Con el sitio se van las zonas y buzones de sus dominios: otra cuenta podría registrarlos.
    const names = [s.domain, ...(s.aliases ?? [])];
    await db.query('DELETE FROM dns_records WHERE zone = ANY($1)', [names]);
    const boxes = await db.query("DELETE FROM mailboxes WHERE split_part(address, '@', 2) = ANY($1) RETURNING id", [names]);
    if (boxes.rows.length) await syncMail(app, actor(req)).catch(() => {});
    await publishDns(req).catch(() => {});
    await db.query('DELETE FROM sites WHERE id = $1', [id]);
    await syncCron(req).catch(() => {});
    await audit(db, req, 'sites.delete', s.domain, true, { deleteFiles: b.deleteFiles });
    return { ok: true };
  });

  r.get('/sites/:id/nginx', 'webserver:read', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    const spec = buildSpec(s);
    return { config: renderNginxVhost(spec, { siteDir: `${sitesRoot}/${s.slug}`, phpFpmSocket: `/run/php/dogpanel-${s.slug}.sock` }) };
  });

  r.get('/sites/:id/status', 'sites:read', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    return app.agent.call('sites.status', { slug: s.slug });
  });

  // ───────────── Aplicaciones (Node/Python) ─────────────

  r.post('/sites/:id/app/:action', 'apps:control', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    const action = parse(z.enum(['start', 'stop', 'restart', 'status']), (req.params as { action: string }).action);
    if (SITE_TYPE_INFO[s.type].runtime !== 'process') throw badRequest('Este sitio no ejecuta una aplicación de proceso');
    if ((action === 'start' || action === 'restart') && (!s.enabled || s.suspended)) {
      throw new HttpError(403, 'SITE_DISABLED', 'El sitio está desactivado; actívelo antes de arrancar la aplicación');
    }
    const out = await app.agent.call('apps.control', { slug: s.slug, action }, { actor: actor(req) });
    if (action !== 'status') await audit(db, req, `apps.${action}`, s.domain);
    return out;
  });

  r.post('/sites/:id/dependencies', 'apps:control', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    if (s.type !== 'node' && s.type !== 'python') throw badRequest('Este sitio no ejecuta una aplicación de proceso');
    const runtime = s.type;
    const scope = scopeOf(req);
    if (scope) await ensureDiskAvailable(app, scope);
    await audit(db, req, 'apps.dependencies', s.domain);
    const taskId = await runTask(db, { type: 'apps.dependencies', title: `Instalar dependencias de ${s.domain}`, createdBy: actor(req) }, (operationId) =>
      app.agent.call('apps.install', { operationId, slug: s.slug, runtime, appDir: s.app_dir, memoryMb: s.app_memory_mb, nodeVersion: buildSpec(s).nodeVersion as never ?? null, account: buildSpec(s).account ?? null }, { timeoutMs: 1_000_000, actor: actor(req) }),
    );
    return { taskId };
  });

  /** Compila un proyecto (React, Vite…) de la carpeta que indique el usuario y publica el resultado. */
  r.post('/sites/:id/publish', 'apps:control', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    const rt = SITE_TYPE_INFO[s.type].runtime;
    if (rt !== 'nginx' && rt !== 'php') throw badRequest('La publicación de archivos estáticos no aplica a este tipo de sitio');
    // `project` es la forma anterior: un proyecto dentro de deploy/.
    const body = parse(z.object({ dir: appDirSchema.optional(), project: projectNameSchema.optional() }), req.body);
    const dir = body.dir ?? (body.project ? `deploy/${body.project}` : null);
    if (!dir) throw badRequest('Indique la carpeta del proyecto');
    const scope = scopeOf(req);
    if (scope) {
      if (s.suspended) throw new HttpError(403, 'SUSPENDED', 'El sitio fue suspendido por el administrador');
      await ensureDiskAvailable(app, scope);
    }
    await audit(db, req, 'apps.publish', s.domain, true, { dir });
    const spec = buildSpec(s);
    const taskId = await runTask(db, { type: 'apps.build', title: `Publicar ${dir} en ${s.domain}`, createdBy: actor(req) }, (operationId) =>
      app.agent.call('apps.build', { operationId, slug: s.slug, dir, docRoot: s.doc_root, memoryMb: s.app_memory_mb, nodeVersion: (spec.nodeVersion ?? null) as never, account: spec.account ?? null }, { timeoutMs: 1_000_000, actor: actor(req) }),
    );
    return { taskId };
  });

  // ───────────── Servidor web ─────────────

  r.get('/webserver', 'webserver:read', async () => app.agent.call('nginx.status', {}));
  r.post('/webserver/test', 'webserver:read', async () => app.agent.call('nginx.test', {}));
  r.post('/webserver/reload', 'webserver:write', async (req) => {
    const out = await app.agent.call('nginx.reload', {}, { actor: actor(req) });
    await audit(db, req, 'webserver.reload', 'nginx');
    return out;
  });

  // ───────────── Dominios (alias y subdominios) ─────────────

  r.get('/domains', 'domains:read', async (req): Promise<DomainDTO[]> => {
    const res = await db.query<{ id: string; site_id: string; site_domain: string; name: string; kind: DomainDTO['kind']; created_at: Date }>(
      'SELECT d.id, d.site_id, s.domain AS site_domain, d.name, d.kind, d.created_at FROM domains d JOIN sites s ON s.id = d.site_id WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY d.name',
      [scopeOf(req)],
    );
    return res.rows.map((d) => ({ id: d.id, siteId: d.site_id, siteDomain: d.site_domain, name: d.name, kind: d.kind, createdAt: iso(d.created_at)! }));
  });

  /**
   * Alta de un dominio. `domain` y `subdomain` crean un sitio con su propia carpeta; `alias`
   * solo añade un nombre al sitio elegido (comparten contenido).
   */
  r.post('/domains', 'domains:write', async (req, reply) => {
    const b = parse(
      z
        .object({
          siteId: z.string().uuid().nullable().optional(),
          name: domainSchema,
          kind: z.enum(['domain', 'subdomain', 'alias']),
          type: z.enum(SITE_TYPES).default('php'),
          accountId: z.string().uuid().nullable().optional(),
        })
        // El resto (versiones, servidor web, comando…) se valida igual que en POST /sites.
        .passthrough(),
      req.body,
    );
    const scope = scopeOf(req);
    const s = b.siteId ? await siteFor(db, req, b.siteId) : null;
    if (b.kind !== 'domain' && !s) throw badRequest('Elija el dominio al que pertenece');
    if (b.kind === 'subdomain' && !b.name.endsWith(`.${s!.domain}`)) throw badRequest(`Un subdominio debe terminar en .${s!.domain}`);
    if (b.kind !== 'alias') {
      const { siteId: _s, name: _n, kind: _k, accountId: _a, ...config } = b;
      const input = parse(siteCreate, { ...config, domain: b.name });
      const parent = b.kind === 'subdomain' ? s : null;
      if (scope) return reply.status(201).send(await createForClient(req, input, scope, parent));
      if (parent && !parent.account_id) throw new HttpError(422, 'OWNER_REQUIRED', 'Ese dominio no tiene usuario propietario: asigne el subdominio a un dominio de un usuario');
      const accountId = await requireOwner(parent ? parent.account_id : b.accountId);
      const port = SITE_TYPE_INFO[input.type].runtime === 'process' && !input.appPort ? await freeAppPort() : input.appPort;
      return reply.status(201).send(await createSite(req, { ...input, appPort: port }, accountId, parent));
    }
    const taken = await db.query('SELECT 1 FROM sites WHERE domain = $1', [b.name]);
    if (taken.rows.length) throw conflict('El dominio ya está en uso por otro sitio');
    await withAccountLock(scope, async () => {
      if (scope) {
        await enforceLimit(db, scope, 'subdomains');
        await ensureDomainNotForeign(db, b.name, scope, await freeDomainSuffix(db));
      }
      try {
        await db.query("INSERT INTO domains (site_id, name, kind) VALUES ($1,$2,'alias')", [s!.id, b.name]);
      } catch (e) {
        if (isUniqueViolation(e)) throw conflict('El dominio ya existe');
        throw e;
      }
    });
    await audit(db, req, 'domains.create', b.name, true, { site: s!.domain, kind: b.kind });
    try {
      await applySite(req, s!.id);
    } catch (e) {
      await db.query('DELETE FROM domains WHERE name = $1', [b.name]);
      await applySite(req, s!.id).catch(() => {});
      throw e;
    }
    return reply.status(201).send({ ok: true });
  });

  r.del('/domains/:id', 'domains:write', async (req) => {
    const id = uuidParam(req);
    const res = await db.query<{ site_id: string; name: string }>(
      `DELETE FROM domains d USING sites s WHERE d.id = $1 AND s.id = d.site_id AND ($2::uuid IS NULL OR s.account_id = $2) RETURNING d.site_id, d.name`,
      [id, scopeOf(req)],
    );
    const d = res.rows[0];
    if (!d) throw notFound('Dominio');
    await audit(db, req, 'domains.delete', d.name);
    await applySite(req, d.site_id);
    return { ok: true };
  });

  // ───────────── Registros DNS (gestión de zona y exportación BIND) ─────────────

  const dnsRecord = z.object({
    zone: domainSchema,
    name: z.string().trim(),
    type: z.enum(DNS_RECORD_TYPES),
    value: z.string().trim(),
    ttl: z.coerce.number().int().default(3600),
    priority: z.coerce.number().int().nullable().optional(),
  });

  /** Un cliente solo administra zonas de dominios que aloja su cuenta. */
  async function ensureZone(req: FastifyRequest, zone: string): Promise<void> {
    const scope = scopeOf(req);
    if (!scope) return;
    const own = await db.query(
      `SELECT 1 FROM sites WHERE domain = $1 AND account_id = $2
       UNION ALL SELECT 1 FROM domains d JOIN sites s ON s.id = d.site_id WHERE d.name = $1 AND s.account_id = $2`,
      [zone, scope],
    );
    if (!own.rows.length) throw notFound('Zona');
  }

  /** Publica las zonas en BIND si está instalado; sin él los registros solo se guardan y exportan. */
  async function publishDns(req: FastifyRequest): Promise<{ published: boolean; errors: string[] }> {
    const status = await app.agent.call<{ components?: Record<string, string> }>('versions.status', {});
    if (status.components?.DNS !== '1') return { published: false, errors: [] };
    const out = await syncDns(app, actor(req));
    return { published: true, errors: out.errors };
  }

  const dnsDTO = (d: Record<string, unknown>): DnsRecordDTO => ({
    id: String(d.id),
    zone: String(d.zone),
    name: String(d.name),
    type: d.type as DnsRecordDTO['type'],
    value: String(d.value),
    ttl: Number(d.ttl),
    priority: d.priority === null ? null : Number(d.priority),
  });

  r.get('/dns', 'dns:read', async (req) => {
    const zone = (req.query as { zone?: string }).zone;
    const scope = scopeOf(req);
    if (zone) await ensureZone(req, parse(domainSchema, zone));
    const res = zone
      ? await db.query('SELECT * FROM dns_records WHERE zone = $1 ORDER BY name, type', [parse(domainSchema, zone)])
      : await db.query(
          `SELECT * FROM dns_records WHERE $1::uuid IS NULL OR zone IN (
              SELECT domain FROM sites WHERE account_id = $1
              UNION SELECT d.name FROM domains d JOIN sites s ON s.id = d.site_id WHERE s.account_id = $1)
            ORDER BY zone, name, type`,
          [scope],
        );
    return res.rows.map(dnsDTO);
  });

  r.post('/dns', 'dns:write', async (req, reply) => {
    const b = parse(dnsRecord, req.body);
    parse(dnsEntrySchema, { name: b.name, type: b.type, value: b.value, ttl: b.ttl, priority: b.priority ?? null });
    await ensureZone(req, b.zone);
    const scope = scopeOf(req);
    if (scope) await requireFeature(db, scope, 'dns');
    const count = (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM dns_records WHERE zone = $1', [b.zone])).rows[0]!.n;
    if (count >= 500) throw conflict('La zona alcanzó el máximo de 500 registros');
    const res = await db.query('INSERT INTO dns_records (zone, name, type, value, ttl, priority) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [
      b.zone,
      b.name,
      b.type,
      b.value,
      b.ttl,
      b.priority ?? null,
    ]);
    await audit(db, req, 'dns.create', `${b.name}.${b.zone}`, true, { type: b.type });
    const published = await publishDns(req);
    return reply.status(201).send({ ...dnsDTO(res.rows[0]!), ...published });
  });

  r.del('/dns/:id', 'dns:write', async (req) => {
    const id = uuidParam(req);
    const cur = (await db.query<{ zone: string; name: string }>('SELECT zone, name FROM dns_records WHERE id = $1', [id])).rows[0];
    if (!cur) throw notFound('Registro');
    await ensureZone(req, cur.zone);
    await db.query('DELETE FROM dns_records WHERE id = $1', [id]);
    await audit(db, req, 'dns.delete', `${cur.name}.${cur.zone}`);
    return { ok: true, ...(await publishDns(req)) };
  });

  r.get('/dns/export/:zone', 'dns:read', async (req, reply) => {
    const zone = parse(domainSchema, (req.params as { zone: string }).zone);
    await ensureZone(req, zone);
    const res = await db.query('SELECT * FROM dns_records WHERE zone = $1 ORDER BY name, type', [zone]);
    const serial = new Date().toISOString().slice(0, 10).replace(/-/g, '') + '01';
    const lines = [
      `; Zona ${zone} — exportada por DOGPANEL ${new Date().toISOString()}`,
      `$ORIGIN ${zone}.`,
      '$TTL 3600',
      `@ IN SOA ns1.${zone}. hostmaster.${zone}. ( ${serial} 7200 3600 1209600 3600 )`,
      ...res.rows.map(dnsDTO).map((d) => {
        const value = d.type === 'TXT' ? `"${d.value.replace(/"/g, '\\"')}"` : d.value;
        return `${d.name}\t${d.ttl}\tIN\t${d.type}\t${d.priority !== null && (d.type === 'MX' || d.type === 'SRV') ? `${d.priority} ` : ''}${value}`;
      }),
      '',
    ];
    void reply.header('content-type', 'text/plain; charset=utf-8').header('content-disposition', `attachment; filename="${zone}.zone"`);
    return lines.join('\n');
  });

  // ───────────── Registros del sitio ─────────────

  r.get('/sites/:id/logs/:kind', 'sites:read', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    const kind = parse(z.enum(['access', 'error', 'app', 'php-error', 'apache-error']), (req.params as { kind: string }).kind);
    const q = parse(z.object({ lines: z.coerce.number().int().min(1).max(1000).default(200) }), req.query);
    return app.agent.call<{ lines: string[]; missing?: boolean }>('logs.read', { source: `site:${s.slug}:${kind}`, lines: q.lines });
  });

  // ───────────── SSL ─────────────

  r.get('/ssl', 'ssl:read', async (req) => {
    const res = await db.query<SiteRow>(`SELECT ${SITE_COLS} FROM sites s WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY s.domain`, [scopeOf(req)]);
    return res.rows.map((s) => ({
      siteId: s.id,
      domain: s.domain,
      aliases: s.aliases ?? [],
      sslEnabled: s.ssl_enabled,
      certPath: s.ssl_cert_path,
      expiresAt: iso(s.ssl_expires_at),
      custom: s.ssl_custom,
      daysLeft: s.ssl_expires_at ? Math.floor((new Date(s.ssl_expires_at).getTime() - Date.now()) / 86_400_000) : null,
    }));
  });

  r.post('/ssl/:id/issue', 'ssl:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ email: z.string().email().nullable().optional() }), req.body ?? {});
    const s = await siteFor(db, req, id);
    await requireFeature(db, s.account_id, 'ssl');
    await audit(db, req, 'ssl.issue', s.domain);
    const taskId = await runTask(db, { type: 'ssl.issue', title: `Certificado Let's Encrypt para ${s.domain}`, createdBy: actor(req) }, async () => {
      const out = await app.agent.call<{ certPath: string; keyPath: string; dryRun: boolean; status: { expiresAt: string | null } | null }>(
        'ssl.issue',
        { slug: s.slug, domains: [s.domain, ...(s.aliases ?? [])], email: b.email ?? null },
        { timeoutMs: 320_000, actor: actor(req) },
      );
      if (out.dryRun) return { dryRun: true, note: 'Modo sandbox: certbot no ejecutado; el sitio no se modifica.' };
      await db.query('UPDATE sites SET ssl_enabled = true, ssl_cert_path = $2, ssl_key_path = $3, ssl_expires_at = $4, ssl_custom = false WHERE id = $1', [
        id,
        out.certPath,
        out.keyPath,
        out.status?.expiresAt ?? null,
      ]);
      await applySite(req, id);
      return out;
    });
    return { taskId };
  });

  /** Certificado propio del cliente. La clave no se guarda en la base de datos del panel. */
  r.post('/ssl/:id/custom', 'ssl:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ certificate: z.string().min(100).max(200_000), privateKey: z.string().min(100).max(20_000) }).strict(), req.body);
    const s = await siteFor(db, req, id);
    await requireFeature(db, s.account_id, 'ssl');
    const out = await app.agent.call<{ certPath: string; keyPath: string; status: { expiresAt: string | null } }>(
      'ssl.custom',
      { slug: s.slug, domain: s.domain, certificate: b.certificate, privateKey: b.privateKey },
      { actor: actor(req) },
    );
    await db.query('UPDATE sites SET ssl_enabled = true, ssl_custom = true, ssl_cert_path = $2, ssl_key_path = $3, ssl_expires_at = $4 WHERE id = $1', [
      id,
      out.certPath,
      out.keyPath,
      out.status.expiresAt,
    ]);
    await audit(db, req, 'ssl.custom', s.domain);
    return applySite(req, id);
  });

  r.post('/ssl/:id/disable', 'ssl:write', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    await db.query('UPDATE sites SET ssl_enabled = false WHERE id = $1', [id]);
    await audit(db, req, 'ssl.disable', s.domain);
    return applySite(req, id);
  });

  r.post('/ssl/:id/refresh', 'ssl:read', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    const st = await app.agent.call<{ exists: boolean; expiresAt?: string | null }>('ssl.status', s.ssl_custom ? { domain: s.domain, slug: s.slug } : { domain: s.domain });
    if (st.exists) await db.query('UPDATE sites SET ssl_expires_at = $2 WHERE id = $1', [id, st.expiresAt ?? null]);
    return st;
  });

  r.post('/ssl/renew', 'ssl:renew', async (req) => {
    await audit(db, req, 'ssl.renew', 'all');
    const taskId = await runTask(db, { type: 'ssl.renew', title: 'Renovar certificados', createdBy: actor(req) }, () =>
      app.agent.call('ssl.renew', {}, { timeoutMs: 620_000, actor: actor(req) }),
    );
    return { taskId };
  });

  // Exponer para otros módulos.
  app.decorate('syncCron', syncCron);
  app.decorate('applySite', applySite);
  app.decorate('createSite', createSite);
}

declare module 'fastify' {
  interface FastifyInstance {
    syncCron(req: FastifyRequest): Promise<void>;
    applySite(req: FastifyRequest, id: string): Promise<SiteDTO>;
    createSite(req: FastifyRequest, input: { domain: string; type: SiteType; forceHttps?: boolean }, accountId: string | null): Promise<SiteDTO>;
  }
}
