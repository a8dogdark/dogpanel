import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  appAdminPasswordSchema,
  appAdminUserSchema,
  APP_IDS,
  appPathSchema,
  APPS,
  dbIdentSchema,
  disabledClosure,
  phpSupported,
  SITE_TYPE_INFO,
  type AppCardDTO,
  type AppId,
  type AppInstallDTO,
  type AppVersion,
  type ServiceStatus,
  type VersionsDTO,
} from '@dogpanel/shared';
import { accountPrefix, enforceLimit, ensureDiskAvailable, withAccountLock } from '../lib/accounts.js';
import { performBackup } from '../lib/backup-runner.js';
import { badRequest, conflict, HttpError, notFound, parse } from '../lib/errors.js';
import { applySiteById, requireFeature } from '../lib/hosting.js';
import { randomServicePassword } from '../lib/password.js';
import { getSystemInfo } from '../lib/sysinfo.js';
import { audit, iso, runTask } from '../lib/services.js';
import { actor, buildSpec, getSite, router, scopeOf, siteFor, uuidParam, type SiteRow } from './helpers.js';
import { probeSite } from './php.js';

interface CatalogRow {
  id: string;
  enabled: boolean;
  recommended: boolean;
  min_memory_mb: number | null;
  versions: AppVersion[];
  checked_at: Date | null;
}

interface InstallRow {
  id: string;
  site_id: string;
  app: AppId;
  path: string;
  version: string;
  title: string;
  database_id: string | null;
  created_database: boolean;
  db_user_id: string | null;
  admin_path: string;
  status: AppInstallDTO['status'];
  error: string | null;
  created_at: Date;
}

const newer = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true }) > 0;
const major = (v: string) => Number(v.split('.')[0]);

/** Versión a la que se puede actualizar sin saltos que la aplicación no admita. */
export function updateTarget(app: AppId, current: string, versions: AppVersion[], php: string | null): AppVersion | null {
  return (
    versions
      .filter((v) => newer(v.version, current) && (!php || phpSupported(php, v)))
      .filter((v) => (app === 'nextcloud' ? major(v.version) <= major(current) + 1 : app === 'joomla' ? major(v.version) === major(current) : true))
      .sort((a, b) => (newer(a.version, b.version) ? -1 : 1))[0] ?? null
  );
}

export interface ServerFacts {
  php: string[];
  mariadb: boolean;
}

/** Por qué este servidor no puede instalar la aplicación; null = puede. */
export function unavailableReason(id: AppId, versions: AppVersion[], facts: ServerFacts | null): string | null {
  if (!facts) return null;
  if (!facts.php.length) return 'No hay PHP instalado en el servidor';
  if (APPS[id].database && !facts.mariadb) return 'Necesita MariaDB, que no está instalado en el servidor';
  if (!versions.length) return 'No se pudieron consultar las versiones en su fuente oficial';
  if (!versions.some((v) => facts.php.some((p) => phpSupported(p, v)))) return `Necesita PHP ${versions.map((v) => v.minPhp).sort()[0]} o superior`;
  return null;
}

export async function appRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  // Operaciones cortadas por un reinicio del panel: no pueden quedar "en curso" para siempre.
  await db.query("UPDATE app_installs SET status = 'failed', error = 'La instalación se interrumpió al reiniciarse el panel' WHERE status = 'installing'");
  await db.query("UPDATE app_installs SET status = 'installed', error = 'La actualización se interrumpió al reiniciarse el panel: compruebe la aplicación' WHERE status = 'updating'");

  const catalogRows = async () => new Map((await db.query<CatalogRow>('SELECT * FROM app_catalog')).rows.map((x) => [x.id, x]));

  async function refreshCatalog(id: AppId, who: string): Promise<AppVersion[]> {
    const { versions } = await app.agent.call<{ versions: AppVersion[] }>('webapps.versions', { app: id }, { timeoutMs: 90_000, actor: who });
    await db.query(
      `INSERT INTO app_catalog (id, versions, checked_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (id) DO UPDATE SET versions = EXCLUDED.versions, checked_at = now()`,
      [id, JSON.stringify(versions)],
    );
    return versions;
  }

  /** Versiones conocidas; se consultan a la fuente oficial si faltan o tienen más de un día. */
  async function versionsOf(id: AppId, row: CatalogRow | undefined, who: string): Promise<{ versions: AppVersion[]; checkedAt: Date | null }> {
    if (row?.checked_at && row.versions.length && Date.now() - new Date(row.checked_at).getTime() < 86_400_000) {
      return { versions: row.versions, checkedAt: row.checked_at };
    }
    try {
      return { versions: await refreshCatalog(id, who), checkedAt: new Date() };
    } catch {
      // Sin conexión con la fuente: se muestra lo último conocido (la descarga se verifica igual).
      return { versions: row?.versions ?? [], checkedAt: row?.checked_at ?? null };
    }
  }

  async function planDisabledApps(accountId: string | null): Promise<string[]> {
    if (!accountId) return [];
    const q = await db.query<{ disabled_apps: string[] }>('SELECT p.disabled_apps FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = $1', [accountId]);
    return q.rows[0]?.disabled_apps ?? [];
  }

  const minMemory = (id: AppId, row: CatalogRow | undefined) => row?.min_memory_mb ?? APPS[id].minMemoryMb;

  let server: { at: number; php: string[]; mariadb: boolean } | null = null;
  /** Qué PHP y qué motor de base de datos hay de verdad (como mucho cada minuto). */
  async function serverFacts() {
    // El agente de pruebas simula el sistema: no tiene servicios que consultar.
    if ((await getSystemInfo(app))?.agentMode === 'sandbox') return null;
    if (server && Date.now() - server.at < 60_000) return server;
    try {
      const [v, services] = await Promise.all([
        app.agent.call<VersionsDTO>('versions.status', {}, { timeoutMs: 10_000 }),
        app.agent.call<ServiceStatus[]>('services.list', {}, { timeoutMs: 10_000 }),
      ]);
      server = { at: Date.now(), php: v.php, mariadb: services.some((s) => /^(mariadb|mysqld?)(\.service)?$/.test(s.name) && s.installed) };
    } catch {
      // Sin respuesta del agente no se oculta nada: la instalación vuelve a comprobarlo todo.
      return server;
    }
    return server;
  }

  r.get('/apps', 'sites:read', async (req): Promise<AppCardDTO[]> => {
    const scope = scopeOf(req);
    const rows = await catalogRows();
    const off = await planDisabledApps(scope);
    const sites = await db.query<{ id: string; domain: string; type: SiteRow['type']; php_version: string | null; ssl_enabled: boolean }>(
      'SELECT id, domain, type, php_version, ssl_enabled FROM sites WHERE ($1::uuid IS NULL OR account_id = $1) AND enabled AND NOT suspended ORDER BY domain',
      [scope],
    );
    const php = sites.rows.filter((s) => SITE_TYPE_INFO[s.type].runtime === 'php');
    const facts = await serverFacts();
    const out: AppCardDTO[] = [];
    for (const id of APP_IDS) {
      const row = rows.get(id);
      const enabled = row?.enabled ?? true;
      if (scope && (!enabled || off.includes(id))) continue;
      const def = APPS[id];
      const { versions, checkedAt } = await versionsOf(id, row, actor(req));
      const unavailable = unavailableReason(id, versions, facts);
      // Al cliente no se le ofrece lo que el servidor no puede instalar.
      if (scope && unavailable) continue;
      out.push({
        unavailable,
        id,
        name: def.name,
        mark: def.mark,
        color: def.color,
        description: def.description,
        homepage: def.homepage,
        extensions: def.extensions,
        recommendedExtensions: def.recommendedExtensions,
        minMemoryMb: minMemory(id, row),
        diskMb: def.diskMb,
        database: def.database,
        updatable: def.updatable,
        enabled,
        recommended: row?.recommended ?? false,
        versions: versions.map((v) => ({ version: v.version, minPhp: v.minPhp, belowPhp: v.belowPhp })),
        checkedAt: iso(checkedAt),
        sites: php.map((s) => ({ id: s.id, domain: s.domain, phpVersion: s.php_version, sslEnabled: s.ssl_enabled })),
      });
    }
    return out.sort((a, b) => Number(b.recommended) - Number(a.recommended));
  });

  r.post('/apps/catalog/refresh', 'software:write', async (req) => {
    const failed: string[] = [];
    for (const id of APP_IDS) await refreshCatalog(id, actor(req)).catch((e: Error) => failed.push(`${APPS[id].name}: ${e.message}`));
    await audit(db, req, 'apps.catalog_refresh', 'catálogo', !failed.length, { failed });
    return { ok: !failed.length, failed };
  });

  r.patch('/apps/catalog/:app', 'software:write', async (req) => {
    const id = parse(z.enum(APP_IDS), (req.params as { app: string }).app);
    const b = parse(z.object({ enabled: z.boolean().optional(), recommended: z.boolean().optional(), minMemoryMb: z.number().int().min(32).max(1024).nullable().optional() }), req.body);
    await db.query('INSERT INTO app_catalog (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [id]);
    await db.query(
      `UPDATE app_catalog SET enabled = COALESCE($2, enabled), recommended = COALESCE($3, recommended),
         min_memory_mb = CASE WHEN $4::boolean THEN $5::int ELSE min_memory_mb END WHERE id = $1`,
      [id, b.enabled ?? null, b.recommended ?? null, b.minMemoryMb !== undefined, b.minMemoryMb ?? null],
    );
    await audit(db, req, 'apps.catalog', id, true, b);
    return { ok: true };
  });

  // ───────────── Instalaciones ─────────────

  const installUrl = (domain: string, ssl: boolean, path: string) => `${ssl ? 'https' : 'http'}://${domain}${path ? `/${path}` : ''}`;

  r.get('/apps/installs', 'sites:read', async (req): Promise<AppInstallDTO[]> => {
    const rows = await db.query<InstallRow & { domain: string; ssl_enabled: boolean; php_version: string | null; database_name: string | null }>(
      `SELECT i.*, s.domain, s.ssl_enabled, s.php_version, d.name AS database_name FROM app_installs i
         JOIN sites s ON s.id = i.site_id LEFT JOIN databases d ON d.id = i.database_id
        WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY s.domain, i.path`,
      [scopeOf(req)],
    );
    const catalog = await catalogRows();
    return rows.rows.map((i) => ({
      id: i.id,
      siteId: i.site_id,
      siteDomain: i.domain,
      app: i.app,
      appName: APPS[i.app].name,
      path: i.path,
      url: installUrl(i.domain, i.ssl_enabled, i.path),
      adminUrl: `${installUrl(i.domain, i.ssl_enabled, i.path)}/${i.admin_path}`,
      version: i.version,
      title: i.title,
      databaseName: i.database_name,
      createdDatabase: i.created_database,
      status: i.status,
      error: i.error,
      updateAvailable: i.status === 'installed' && APPS[i.app].updatable ? (updateTarget(i.app, i.version, catalog.get(i.app)?.versions ?? [], i.php_version)?.version ?? null) : null,
      createdAt: iso(i.created_at)!,
    }));
  });

  /** La instalación y su sitio, solo si quien pregunta puede verlos. */
  async function installFor(req: FastifyRequest): Promise<{ i: InstallRow; s: SiteRow }> {
    const i = (await db.query<InstallRow>('SELECT * FROM app_installs WHERE id = $1', [uuidParam(req)])).rows[0];
    if (!i) throw notFound('Instalación');
    return { i, s: await siteFor(db, req, i.site_id) };
  }

  const target = (i: InstallRow, s: SiteRow) => ({ id: i.id, slug: s.slug, docRoot: s.doc_root, path: i.path, app: i.app });

  r.get('/apps/installs/:id/status', 'sites:read', async (req) => {
    const { i, s } = await installFor(req);
    const out = await app.agent.call<{ present: boolean; version: string | null; modified: string[]; modifiedCount: number; comparable: boolean }>(
      'webapps.status',
      target(i, s),
      { timeoutMs: 120_000 },
    );
    // La aplicación puede haberse actualizado sola.
    if (out.version && out.version !== i.version) await db.query('UPDATE app_installs SET version = $2, updated_at = now() WHERE id = $1', [i.id, out.version]);
    const catalog = await catalogRows();
    return { ...out, updateAvailable: out.version && APPS[i.app].updatable ? (updateTarget(i.app, out.version, catalog.get(i.app)?.versions ?? [], s.php_version)?.version ?? null) : null };
  });

  const installSchema = z.object({
    siteId: z.string().uuid(),
    app: z.enum(APP_IDS),
    version: z.string().max(20),
    path: appPathSchema.default(''),
    title: z.string().trim().min(1).max(100).regex(/^[^\x00-\x1f]+$/, 'El nombre contiene caracteres no permitidos'),
    adminUser: appAdminUserSchema,
    adminPassword: appAdminPasswordSchema,
    adminEmail: z.string().email().max(200),
    /** Base existente y vacía; sin indicar, se crea una nueva. */
    databaseId: z.string().uuid().nullable().optional(),
  });

  r.post('/apps/installs', 'sites:write', async (req, reply) => {
    const b = parse(installSchema, req.body);
    const s = await siteFor(db, req, b.siteId);
    const who = actor(req);
    const scope = scopeOf(req);
    const def = APPS[b.app];
    if (SITE_TYPE_INFO[s.type].runtime !== 'php') throw badRequest('Solo se pueden instalar aplicaciones en dominios con PHP');
    // Grav aplica su propia política de contraseñas: se avisa antes de descargar nada.
    if (b.app === 'grav' && !(/[a-z]/.test(b.adminPassword) && /[A-Z]/.test(b.adminPassword) && /\d/.test(b.adminPassword))) {
      throw badRequest('Grav exige una contraseña con mayúsculas, minúsculas y números');
    }
    if (b.app === 'grav' && b.adminUser.length > 16) throw badRequest('Grav admite usuarios de 3 a 16 caracteres');
    // Su instalador corta los valores en «=», «|» y «`»: se avisa en vez de guardar otra contraseña.
    if (b.app === 'prestashop' && /[=|`]/.test(`${b.adminPassword}${b.title}`)) throw badRequest('PrestaShop no admite los caracteres = | ` en la contraseña ni en el nombre');
    if (!s.enabled || s.suspended) throw new HttpError(403, 'SITE_DISABLED', 'El sitio está desactivado');
    if (s.over_quota) throw new HttpError(403, 'QUOTA_EXCEEDED', 'La cuenta superó su cuota de disco');
    const row = (await catalogRows()).get(b.app);
    if (row && !row.enabled) throw new HttpError(403, 'NOT_ALLOWED', `${def.name} está deshabilitada por el administrador`);
    if (scope) {
      if ((await planDisabledApps(scope)).includes(b.app)) throw new HttpError(403, 'NOT_IN_PLAN', `Su plan no incluye ${def.name}`);
      await ensureDiskAvailable(app, scope);
    }
    const { versions } = await versionsOf(b.app, row, who);
    const version = versions.find((v) => v.version === b.version);
    if (!version) throw badRequest('Esa versión no está en el catálogo');

    // Requisitos, comprobados contra el PHP que de verdad atiende el sitio.
    const probe = await probeSite(app, s.slug);
    if (!probe.running || !probe.version) throw new HttpError(409, 'PHP_NOT_RUNNING', `No se puede comprobar el PHP del sitio: ${probe.error ?? 'no responde'}`);
    const php = probe.version.split('.').slice(0, 2).join('.');
    if (!phpSupported(php, version)) {
      throw new HttpError(409, 'PHP_VERSION', `${def.name} ${version.version} necesita PHP ${version.minPhp} o superior${version.belowPhp ? ` y anterior a ${version.belowPhp}` : ''}; este sitio usa PHP ${php}`);
    }
    const loaded = new Set(Object.keys(probe.extensions));
    const missing = def.extensions.filter((x) => !loaded.has(x));
    if (missing.length) {
      throw new HttpError(409, 'PHP_EXTENSIONS', `Faltan extensiones de PHP: ${missing.join(', ')}. Actívelas en PHP o pida al administrador que las instale.`);
    }
    const blocked = disabledClosure(s.php_extensions_off, def.extensions).filter((x) => def.extensions.includes(x));
    if (blocked.length) throw new HttpError(409, 'PHP_EXTENSIONS', `Active primero estas extensiones en PHP: ${blocked.join(', ')}`);

    const prepared = await withAccountLock(scope, async () => {
      if ((await db.query('SELECT 1 FROM app_installs WHERE site_id = $1 AND path = $2', [s.id, b.path])).rows.length) {
        throw conflict('Ya hay una aplicación instalada en esa carpeta');
      }
      // PrestaShop exige que la carpeta de administración tenga un nombre propio.
      const adminDir = b.app === 'prestashop' ? `admin-${randomBytes(4).toString('hex')}` : null;
      const adminPath = adminDir ? `${adminDir}/` : def.adminPath;
      const record = async (databaseId: string | null, created: boolean, userId: string | null) =>
        (
          await db.query<{ id: string }>(
            'INSERT INTO app_installs (site_id, app, path, version, title, database_id, created_database, db_user_id, admin_path) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
            [s.id, b.app, b.path, b.version, b.title, databaseId, created, userId, adminPath],
          )
        ).rows[0]!.id;
      if (!def.database) return { id: await record(null, false, null), databaseId: null, userId: null, created: false, db: null, adminDir };

      // Base de datos: nueva (cuenta para el plan) o una existente y vacía.
      const suffix = randomBytes(3).toString('hex');
      const prefix = s.account_id ? await accountPrefix(db, s.account_id) : 'dp';
      const username = parse(dbIdentSchema, `${prefix}_${b.app.slice(0, 2)}${suffix}`);
      let name = username;
      let databaseId = b.databaseId ?? null;
      if (databaseId) {
        const d = (await db.query<{ engine: string; name: string; account_id: string | null }>('SELECT engine, name, account_id FROM databases WHERE id = $1', [databaseId])).rows[0];
        if (!d || d.account_id !== s.account_id) throw notFound('Base de datos');
        if (d.engine !== 'mariadb') throw badRequest('La aplicación necesita una base de datos MariaDB');
        if ((await db.query('SELECT 1 FROM app_installs WHERE database_id = $1', [databaseId])).rows.length) throw conflict('Otra aplicación ya usa esa base de datos');
        const { tables } = await app.agent.call<{ tables: number }>('db.tableCount', { name: d.name });
        if (tables > 0) throw conflict(`La base ${d.name} no está vacía (${tables} tablas); no se instala encima de datos existentes`);
        name = d.name;
      } else {
        await requireFeature(db, s.account_id, 'databases');
        if (s.account_id) await enforceLimit(db, s.account_id, 'databases');
      }
      // Sin «=», que el instalador de PrestaShop toma como separador.
      const password = randomServicePassword().replaceAll('=', '-');
      const created = !databaseId;
      let userId: string | null = null;
      try {
        if (created) {
          await app.agent.call('db.create', { engine: 'mariadb', name }, { actor: who });
          databaseId = (await db.query<{ id: string }>("INSERT INTO databases (engine, name, site_id, account_id) VALUES ('mariadb',$1,$2,$3) RETURNING id", [name, s.id, s.account_id])).rows[0]!.id;
        }
        await app.agent.call('db.userCreate', { engine: 'mariadb', username, password }, { actor: who });
        userId = (await db.query<{ id: string }>("INSERT INTO database_users (engine, username, account_id) VALUES ('mariadb',$1,$2) RETURNING id", [username, s.account_id])).rows[0]!.id;
        await app.agent.call('db.grant', { engine: 'mariadb', database: name, username, privileges: 'all' }, { actor: who });
        await db.query("INSERT INTO database_grants (database_id, user_id, privileges) VALUES ($1,$2,'all')", [databaseId, userId]);
        const id = await record(databaseId, created, userId);
        return { id, databaseId: databaseId!, userId, created, db: { name, username, password }, adminDir };
      } catch (e) {
        await dropDatabase(who, created ? databaseId : null, userId);
        throw e;
      }
    });

    const cleanup = async () => {
      await db.query('DELETE FROM app_installs WHERE id = $1', [prepared.id]);
      await dropDatabase(who, prepared.created ? prepared.databaseId : null, prepared.userId);
      await applySiteById(app, s.id, who).catch(() => {});
    };

    try {
      // Parámetros de PHP que la aplicación necesita, y sus reglas de Nginx.
      const need = minMemory(b.app, row);
      const current = Number.parseInt(probe.ini.memory_limit ?? '0', 10);
      if (current > 0 && current < need) {
        await db.query('UPDATE sites SET php_settings = php_settings || $2::jsonb WHERE id = $1', [s.id, JSON.stringify({ memoryLimitMb: need })]);
      }
      await applySiteById(app, s.id, who);
    } catch (e) {
      await cleanup();
      throw e;
    }

    await audit(db, req, 'apps.install', `${b.app} en ${s.domain}/${b.path}`, true, { version: b.version });
    const fresh = await getSite(db, s.id);
    const taskId = await runTask(
      db,
      { type: 'webapps.install', title: `Instalar ${def.name} en ${s.domain}${b.path ? `/${b.path}` : ''}`, createdBy: who },
      (operationId) =>
        app.agent.call(
          'webapps.install',
          {
            operationId,
            id: prepared.id,
            slug: s.slug,
            docRoot: s.doc_root,
            path: b.path,
            app: b.app,
            version: b.version,
            phpVersion: php,
            title: b.title,
            siteUrl: installUrl(s.domain, s.ssl_enabled, b.path),
            adminUser: b.adminUser,
            adminPassword: b.adminPassword,
            adminEmail: b.adminEmail,
            db: prepared.db,
            adminDir: prepared.adminDir,
            account: buildSpec(fresh).account,
            memoryMb: minMemory(b.app, row),
          },
          { timeoutMs: 3_600_000, actor: who },
        ),
      async (ok) => {
        if (ok) await db.query("UPDATE app_installs SET status = 'installed', updated_at = now() WHERE id = $1", [prepared.id]);
        else await cleanup();
      },
    );
    return reply.status(202).send({ taskId, id: prepared.id });
  });

  async function dropDatabase(who: string, databaseId: string | null, userId: string | null): Promise<void> {
    if (userId) {
      const u = (await db.query<{ username: string }>('SELECT username FROM database_users WHERE id = $1', [userId])).rows[0];
      if (u) await app.agent.call('db.userDrop', { engine: 'mariadb', username: u.username }, { actor: who }).catch(() => {});
      await db.query('DELETE FROM database_users WHERE id = $1', [userId]);
    }
    if (databaseId) {
      const d = (await db.query<{ name: string }>('SELECT name FROM databases WHERE id = $1', [databaseId])).rows[0];
      if (d) await app.agent.call('db.drop', { engine: 'mariadb', name: d.name }, { actor: who, timeoutMs: 120_000 }).catch(() => {});
      await db.query('DELETE FROM databases WHERE id = $1', [databaseId]);
    }
  }

  r.post('/apps/installs/:id/update', 'sites:write', async (req, reply) => {
    const { i, s } = await installFor(req);
    const b = parse(z.object({ version: z.string().max(20), backup: z.boolean().default(true), overwriteModified: z.boolean().default(false) }), req.body);
    const who = actor(req);
    const scope = scopeOf(req);
    if (i.status !== 'installed') throw conflict('Hay otra operación en curso sobre esta aplicación');
    if (!APPS[i.app].updatable) throw conflict(`${APPS[i.app].name} se actualiza con su propio método, no desde el panel`);
    if (!s.enabled || s.suspended || s.over_quota) throw new HttpError(403, 'SITE_DISABLED', 'El sitio está desactivado o sin espacio');
    const row = (await catalogRows()).get(i.app);
    const { versions } = await versionsOf(i.app, row, who);
    const version = versions.find((v) => v.version === b.version);
    if (!version) throw badRequest('Esa versión no está en el catálogo');
    const status = await app.agent.call<{ version: string | null; modified: string[]; modifiedCount: number }>('webapps.status', target(i, s), { timeoutMs: 120_000 });
    if (!status.version) throw conflict('La aplicación ya no está en su carpeta');
    if (!newer(version.version, status.version)) throw conflict(`Ya tiene la versión ${status.version}`);
    if (status.modifiedCount && !b.overwriteModified) {
      throw new HttpError(409, 'APP_MODIFIED', `Hay ${status.modifiedCount} archivo(s) originales modificados (${status.modified.slice(0, 5).join(', ')}…). La actualización los sobrescribiría: confirme si quiere continuar.`);
    }
    const probe = await probeSite(app, s.slug);
    const php = probe.version?.split('.').slice(0, 2).join('.');
    if (!php || !phpSupported(php, version)) throw new HttpError(409, 'PHP_VERSION', `La versión ${version.version} necesita PHP ${version.minPhp} o superior`);
    if (b.backup && scope) {
      await requireFeature(db, scope, 'backups');
      await enforceLimit(db, scope, 'backups');
    }
    const claimed = await db.query("UPDATE app_installs SET status = 'updating', error = NULL WHERE id = $1 AND status = 'installed' RETURNING id", [i.id]);
    if (!claimed.rows.length) throw conflict('Hay otra operación en curso sobre esta aplicación');
    await audit(db, req, 'apps.update', `${i.app} en ${s.domain}/${i.path}`, true, { from: status.version, to: b.version, backup: b.backup });
    const taskId = await runTask(
      db,
      { type: 'webapps.update', title: `Actualizar ${APPS[i.app].name} en ${s.domain} a ${b.version}`, createdBy: who },
      async (operationId) => {
        if (b.backup) {
          await performBackup(db, app.agent, { siteId: s.id, includeFiles: true, databaseIds: i.database_id ? [i.database_id] : [], kind: 'manual', accountId: s.account_id, actor: who });
        }
        return app.agent.call(
          'webapps.update',
          { operationId, ...target(i, s), version: b.version, phpVersion: php, account: buildSpec(s).account, overwriteModified: b.overwriteModified, siteUrl: installUrl(s.domain, s.ssl_enabled, i.path) },
          { timeoutMs: 3_600_000, actor: who },
        );
      },
      async (ok, result) => {
        if (ok) await db.query("UPDATE app_installs SET status = 'installed', version = $2, updated_at = now() WHERE id = $1", [i.id, b.version]);
        else await db.query("UPDATE app_installs SET status = 'installed', error = $2, updated_at = now() WHERE id = $1", [i.id, `La actualización a ${b.version} falló: ${String(result).slice(0, 1500)}`]);
      },
    );
    return reply.status(202).send({ taskId });
  });

  r.del('/apps/installs/:id', 'sites:write', async (req) => {
    const { i, s } = await installFor(req);
    const b = parse(z.object({ confirm: z.string(), deleteFiles: z.boolean(), deleteDatabase: z.boolean() }), req.body ?? {});
    if (b.confirm !== s.domain) throw badRequest('Escriba el dominio exacto para confirmar la desinstalación');
    if (i.status !== 'installed' && i.status !== 'failed') {
      const busy = await db.query("SELECT 1 FROM tasks WHERE status = 'running' AND type IN ('webapps.install','webapps.update') LIMIT 1");
      if (busy.rows.length) throw conflict('Hay una operación en curso sobre esta aplicación');
    }
    const who = actor(req);
    await app.agent.call('webapps.remove', { ...target(i, s), deleteFiles: b.deleteFiles }, { timeoutMs: 600_000, actor: who });
    await db.query('DELETE FROM app_installs WHERE id = $1', [i.id]);
    if (b.deleteDatabase) await dropDatabase(who, i.database_id, i.db_user_id);
    await applySiteById(app, s.id, who);
    await audit(db, req, 'apps.uninstall', `${i.app} en ${s.domain}/${i.path}`, true, { deleteFiles: b.deleteFiles, deleteDatabase: b.deleteDatabase });
    return { ok: true };
  });
}
