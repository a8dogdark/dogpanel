import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  disabledClosure,
  EXTENSION_CATALOG,
  extensionLabel,
  extensionNameSchema,
  INSTALLABLE_EXTENSIONS,
  MAX_UPLOAD_MB,
  PHP_VERSION_RE,
  POST_OVERHEAD_MB,
  SITE_TYPE_INFO,
  UPLOAD_SIZES_MB,
  type PhpAdminDTO,
  type PhpExtensionsResult,
  type PhpProbe,
  type PhpSettings,
  type PhpSiteDTO,
  type SiteExtensionDTO,
  type VersionsDTO,
} from '@dogpanel/shared';
import { badRequest, HttpError, parse } from '../lib/errors.js';
import { applySiteById } from '../lib/hosting.js';
import { audit, runTask } from '../lib/services.js';
import { actor, appliedPhpSettings, router, siteFor, uploadCeilingMb, uuidParam, type PhpServerSettings, type SiteRow } from './helpers.js';

/** Extensiones sin las que PHP o el panel no funcionan: no se ofrecen para desactivar. */
const ESSENTIAL = new Set(['json', 'date', 'core', 'standard', 'spl', 'pcre', 'reflection', 'filter', 'hash', 'session', 'random']);

export async function serverPhpSettings(app: FastifyInstance): Promise<PhpServerSettings> {
  const r = await app.db.query<{ value: PhpServerSettings }>("SELECT value FROM settings WHERE key = 'php_limits'");
  return r.rows[0]?.value ?? {};
}

async function saveServerPhpSettings(app: FastifyInstance, value: PhpServerSettings): Promise<void> {
  await app.db.query(
    "INSERT INTO settings (key, value) VALUES ('php_limits', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    [JSON.stringify(value)],
  );
}

export async function probeSite(app: FastifyInstance, slug: string): Promise<PhpProbe> {
  // Tras aplicar un sitio su PHP tarda un instante en volver a escuchar: se reintenta un poco.
  for (let attempt = 1; ; attempt++) {
    const probe = await app.agent.call<PhpProbe>('php.probe', { slug }, { timeoutMs: 30_000 });
    if (probe.running || attempt === 4) return probe;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

/** Rechaza valores por encima del límite del plan o del servidor, y zonas horarias que PHP no conoce. */
export async function checkPhpSettings(app: FastifyInstance, s: SiteRow, next: PhpSettings): Promise<void> {
  const max = uploadCeilingMb(s);
  for (const [key, label] of [['uploadMaxMb', 'El tamaño máximo de subida'], ['postMaxMb', 'El tamaño máximo del formulario']] as const) {
    const v = next[key];
    if (v !== undefined && v > max) {
      throw new HttpError(403, 'NOT_IN_PLAN', `${label} no puede superar ${max} MB${s.max_upload_mb === max ? ' (límite de su plan)' : ' (límite del servidor)'}`);
    }
  }
  if (next.timezone && next.timezone !== s.php_settings?.timezone) {
    const probe = await probeSite(app, s.slug).catch(() => null);
    const known = probe?.timezones.length ? probe.timezones : [...Intl.supportedValuesOf('timeZone'), 'UTC'];
    if (!known.includes(next.timezone)) throw badRequest(`Zona horaria no reconocida por PHP: ${next.timezone}`);
  }
}

const parseIniMb = (v: string | undefined): number | null => {
  const m = /^(\d+)\s*([KMG]?)/i.exec(v ?? '');
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toUpperCase();
  return unit === 'G' ? n * 1024 : unit === 'M' ? n : unit === 'K' ? Math.floor(n / 1024) : Math.floor(n / 1048576);
};

/** Compara lo configurado con lo que de verdad aplican PHP, Nginx y el disco. */
export function uploadReport(s: SiteRow, probe: PhpProbe): { uploadMb: number | null; warnings: string[] } {
  const warnings: string[] = [];
  const max = uploadCeilingMb(s);
  const wanted = s.php_settings?.uploadMaxMb;
  if (wanted !== undefined && wanted > max) warnings.push(`Se configuraron ${wanted} MB, pero el límite vigente es ${max} MB: se aplica ${max} MB.`);
  if (!probe.running) {
    warnings.push(`No se pudo comprobar el límite efectivo: ${probe.error ?? 'PHP no responde'}.`);
    return { uploadMb: null, warnings };
  }
  const upload = parseIniMb(probe.ini.upload_max_filesize);
  const post = parseIniMb(probe.ini.post_max_size);
  // Un post_max_size de 0 significa sin límite; la holgura del formulario no cuenta como subida.
  const byPost = post === null || post === 0 ? null : post > POST_OVERHEAD_MB ? post - POST_OVERHEAD_MB : post;
  const nginx = probe.nginxMaxBodyMb;
  const byNginx = nginx === null || nginx === 0 ? null : Math.max(0, nginx - POST_OVERHEAD_MB - 1);
  const candidates = [upload, byPost, byNginx].filter((v): v is number => v !== null);
  const uploadMb = candidates.length ? Math.min(...candidates) : null;
  const applied = appliedPhpSettings(s).uploadMaxMb;
  if (applied !== undefined && uploadMb !== null && uploadMb < applied) {
    const who = uploadMb === upload ? 'PHP' : uploadMb === byPost ? 'PHP (post_max_size)' : 'Nginx';
    warnings.push(`Se pidieron ${applied} MB, pero ${who} solo admite ${uploadMb} MB. Guarde de nuevo la configuración o avise al administrador.`);
  }
  if (probe.diskFreeMb !== null && uploadMb !== null && probe.diskFreeMb < uploadMb * 2) {
    warnings.push(`El servidor solo tiene ${probe.diskFreeMb} MB libres en disco: una subida grande puede fallar.`);
  }
  if (s.disk_mb !== null && uploadMb !== null && s.disk_mb < uploadMb) {
    warnings.push(`La cuota de disco del plan (${s.disk_mb} MB) es menor que el tamaño de subida.`);
  }
  return { uploadMb, warnings };
}

async function systemExtensions(app: FastifyInstance, version: string): Promise<PhpExtensionsResult> {
  return app.agent.call<PhpExtensionsResult>('php.extensions', { version }, { timeoutMs: 60_000 });
}

/** Lista de extensiones tal como afectan a un sitio. */
export function siteExtensions(s: SiteRow, sys: PhpExtensionsResult, probe: PhpProbe): SiteExtensionDTO[] {
  const present = sys.modules.map((m) => m.name);
  const planOff = new Set(disabledClosure(s.plan_extensions_off ?? [], present));
  const adminOff = new Set(disabledClosure(s.php_limits?.disabledExtensions?.[sys.version] ?? [], present));
  const siteOff = new Set(disabledClosure(s.php_extensions_off ?? [], present));
  const names = new Set([...present, ...sys.builtin, ...INSTALLABLE_EXTENSIONS]);
  return [...names]
    .filter((n) => !ESSENTIAL.has(n))
    .sort()
    .map((name) => {
      const installed = present.includes(name) || sys.builtin.includes(name);
      const builtin = sys.builtin.includes(name);
      const reason: SiteExtensionDTO['reason'] = !installed ? 'missing' : builtin ? 'builtin' : planOff.has(name) ? 'plan' : adminOff.has(name) ? 'admin' : null;
      const enabled = builtin || (installed && reason === null && !siteOff.has(name));
      return {
        name,
        label: extensionLabel(name),
        loaded: probe.running ? probe.extensions[name] !== undefined : enabled,
        version: probe.extensions[name] || sys.modules.find((m) => m.name === name)?.packageVersion || null,
        installed,
        toggleable: installed && reason === null,
        reason,
      };
    });
}

export async function phpRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  const phpSite = async (req: FastifyRequest) => {
    const s = await siteFor(db, req, uuidParam(req));
    if (SITE_TYPE_INFO[s.type].runtime !== 'php') throw badRequest('Este sitio no ejecuta PHP');
    return s;
  };

  r.get('/sites/:id/php', 'sites:read', async (req): Promise<PhpSiteDTO> => {
    const s = await phpSite(req);
    const probe = await probeSite(app, s.slug);
    // La versión que corre de verdad: la que respondió PHP, o la configurada.
    const version = probe.version?.split('.').slice(0, 2).join('.') ?? s.php_version;
    const sys = version ? await systemExtensions(app, version).catch(() => null) : null;
    const { uploadMb, warnings } = uploadReport(s, probe);
    return {
      siteId: s.id,
      version,
      running: probe.running,
      error: probe.error,
      // Lo que rige: los predeterminados más lo que haya cambiado, ya recortado por plan y servidor.
      settings: appliedPhpSettings(s),
      limits: {
        planMaxUploadMb: s.max_upload_mb,
        serverMaxUploadMb: s.php_limits?.serverMaxUploadMb ?? MAX_UPLOAD_MB,
        maxUploadMb: uploadCeilingMb(s),
      },
      effective: { ini: probe.ini, nginxMaxBodyMb: probe.nginxMaxBodyMb, uploadMb, diskFreeMb: probe.diskFreeMb },
      warnings,
      timezones: probe.timezones,
      extensions: sys ? siteExtensions(s, sys, probe) : [],
    };
  });

  r.put('/sites/:id/php/extensions', 'sites:write', async (req) => {
    const s = await phpSite(req);
    const b = parse(z.object({ disabled: z.array(extensionNameSchema).max(100) }), req.body);
    const off = [...new Set(b.disabled.map((x) => x.toLowerCase()))].sort();
    if (off.some((x) => ESSENTIAL.has(x))) throw badRequest('Esa extensión es parte de PHP y no se puede desactivar');
    await db.query('UPDATE sites SET php_extensions_off = $2, updated_at = now() WHERE id = $1', [s.id, off]);
    await audit(db, req, 'php.extensions', s.domain, true, { disabled: off });
    try {
      await applySiteById(app, s.id, actor(req));
    } catch (e) {
      await db.query('UPDATE sites SET php_extensions_off = $2 WHERE id = $1', [s.id, s.php_extensions_off]);
      await applySiteById(app, s.id, actor(req)).catch(() => {});
      throw e;
    }
    return { ok: true };
  });

  // ───────────── Administración ─────────────

  const installedVersions = async () => (await app.agent.call<VersionsDTO>('versions.status', {})).php;

  r.get('/php/admin', 'software:read', async (): Promise<PhpAdminDTO> => {
    const settings = await serverPhpSettings(app);
    const counts = await db.query<{ v: string | null; n: number }>(
      "SELECT php_version AS v, count(*)::int AS n FROM sites WHERE type IN ('php','wordpress','laravel') GROUP BY php_version",
    );
    const versions = await Promise.all(
      (await installedVersions()).map(async (version) => {
        const sites = counts.rows.filter((c) => c.v === version).reduce((a, c) => a + c.n, 0);
        try {
          const sys = await systemExtensions(app, version);
          const off = new Set(settings.disabledExtensions?.[version] ?? []);
          const have = new Set([...sys.modules.map((m) => m.name), ...sys.builtin]);
          return {
            version,
            error: null,
            sites,
            modules: sys.modules.map((m) => ({ name: m.name, label: extensionLabel(m.name), packageVersion: m.packageVersion, disabled: off.has(m.name) })),
            builtin: sys.builtin,
            installable: INSTALLABLE_EXTENSIONS.filter((n) => !have.has(n)).map((name) => ({ name, label: extensionLabel(name) })),
          };
        } catch (e) {
          return { version, error: e instanceof Error ? e.message : String(e), sites, modules: [], builtin: [], installable: [] };
        }
      }),
    );
    return { serverMaxUploadMb: settings.serverMaxUploadMb ?? MAX_UPLOAD_MB, versions };
  });

  /** Vuelve a aplicar los sitios PHP (todos, o los de una versión) y devuelve los que fallaron. */
  async function reapplyPhpSites(who: string, version?: string): Promise<string[]> {
    const rows = await db.query<{ id: string; domain: string }>(
      "SELECT id, domain FROM sites WHERE type IN ('php','wordpress','laravel') AND ($1::text IS NULL OR php_version = $1 OR php_version IS NULL)",
      [version ?? null],
    );
    const failed: string[] = [];
    for (const s of rows.rows) await applySiteById(app, s.id, who).catch(() => failed.push(s.domain));
    return failed;
  }

  r.put('/php/limits', 'software:write', async (req) => {
    const b = parse(
      z.object({ serverMaxUploadMb: z.number().int().refine((n) => (UPLOAD_SIZES_MB as readonly number[]).includes(n), 'Use 128, 256, 512 o 1024 MB') }),
      req.body,
    );
    await saveServerPhpSettings(app, { ...(await serverPhpSettings(app)), serverMaxUploadMb: b.serverMaxUploadMb });
    await audit(db, req, 'php.limits', 'servidor', true, b);
    return { ok: true, failed: await reapplyPhpSites(actor(req)) };
  });

  const versionParam = (req: FastifyRequest) => parse(z.string().regex(PHP_VERSION_RE), (req.params as { version: string }).version);

  r.put('/php/versions/:version/extensions', 'software:write', async (req) => {
    const version = versionParam(req);
    const b = parse(z.object({ disabled: z.array(extensionNameSchema).max(100) }), req.body);
    if (b.disabled.some((x) => ESSENTIAL.has(x))) throw badRequest('Esa extensión es parte de PHP y no se puede desactivar');
    const settings = await serverPhpSettings(app);
    await saveServerPhpSettings(app, { ...settings, disabledExtensions: { ...settings.disabledExtensions, [version]: b.disabled } });
    await audit(db, req, 'php.extensions_admin', version, true, b);
    return { ok: true, failed: await reapplyPhpSites(actor(req), version) };
  });

  r.post('/php/versions/:version/install', 'software:write', async (req) => {
    const version = versionParam(req);
    const b = parse(z.object({ extension: extensionNameSchema }), req.body);
    if (!EXTENSION_CATALOG[b.extension] || !INSTALLABLE_EXTENSIONS.includes(b.extension)) throw badRequest('DOGPANEL no instala esa extensión');
    await audit(db, req, 'php.extension_install', `${b.extension} (PHP ${version})`);
    const who = actor(req);
    const taskId = await runTask(
      db,
      { type: 'software.install', title: `Instalar ${b.extension} para PHP ${version}`, createdBy: who },
      async (operationId) => {
        const result = await app.agent.call('php.extensionInstall', { operationId, version, extension: b.extension }, { timeoutMs: 3_600_000, actor: who });
        // Los PHP en marcha cargan los módulos al arrancar.
        await reapplyPhpSites(who, version);
        return result;
      },
    );
    return { taskId };
  });
}
