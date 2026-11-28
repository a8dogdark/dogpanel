import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  appUnitName,
  renderAppUnit,
  renderNginxVhost,
  renderPhpFpmPool,
  SITE_TYPE_INFO,
  type SiteSpec,
} from '@dogpanel/shared';
import { AgentError, chown, ensureDir, PATHS, type Ctx } from '../context.js';
import { atomicWrite, exists, readIfExists } from '../fsutil.js';
import { unitStatus } from './services.js';
import { detectPhpVersions } from '../platform.js';

const PLACEHOLDER = (domain: string) => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${domain}</title>
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f172a;color:#e2e8f0}
main{text-align:center}h1{font-size:2rem;margin:0 0 .5rem}p{color:#94a3b8}</style></head>
<body><main><h1>${domain}</h1><p>Sitio creado con DOGPANEL. Sube tus archivos a la carpeta <code>public/</code>.</p></main></body></html>
`;

async function userExists(ctx: Ctx, user: string): Promise<boolean> {
  const r = await ctx.exec.run('getent', ['passwd', user], { allowFailure: true });
  return r.code === 0;
}

/** Crea el usuario/grupo del sistema del sitio (sin shell, sin login). */
export async function ensureSiteUser(ctx: Ctx, slug: string): Promise<string> {
  const user = ctx.siteUser(slug);
  if (ctx.config.mode === 'production' && !(await userExists(ctx, user))) {
    await ctx.exec.run(
      'useradd',
      ['--system', '--user-group', '--home-dir', ctx.siteDir(slug), '--no-create-home', '--shell', '/usr/sbin/nologin', user],
      { mutating: true },
    );
    // El servidor web necesita leer los archivos del sitio a través del grupo.
    await ctx.exec.run('usermod', ['-a', '-G', user, ctx.platform.webUser], { mutating: true, allowFailure: true });
  }
  return user;
}

async function ensureSiteDirs(ctx: Ctx, spec: SiteSpec, user: string): Promise<string> {
  const dir = ctx.siteDir(spec.slug);
  // El directorio raíz del sitio pertenece a root (requisito del chroot SFTP).
  await ensureDir(dir, 0o755);
  await fs.chmod(dir, 0o755);
  for (const [sub, mode] of [
    ['public', 0o2770],
    ['app', 0o2770],
    ['logs', 0o2750],
    ['tmp', 0o2770],
    ['backups', 0o2750],
  ] as const) {
    const p = path.join(dir, sub);
    if (!(await exists(p))) {
      await ensureDir(p, mode);
      await fs.chmod(p, mode);
      await chown(ctx, p, `${user}:${user}`);
    }
  }
  await ensureDir(path.join(dir, 'acme/.well-known/acme-challenge'), 0o755);

  const docRoot = path.join(dir, spec.docRoot);
  if (!docRoot.startsWith(dir + path.sep)) throw new AgentError('BAD_DOCROOT', 'Document root inválido');
  if (!(await exists(docRoot))) {
    await ensureDir(docRoot, 0o2770);
    await chown(ctx, docRoot, `${user}:${user}`);
  }
  const entries = await fs.readdir(docRoot).catch(() => []);
  if (entries.length === 0 && SITE_TYPE_INFO[spec.type].runtime !== 'process' && spec.type !== 'proxy') {
    const idx = path.join(docRoot, 'index.html');
    await atomicWrite(idx, PLACEHOLDER(spec.domain), 0o640);
    await chown(ctx, idx, `${user}:${user}`);
  }
  return dir;
}

export async function nginxTest(ctx: Ctx): Promise<{ ok: boolean; output: string; dryRun: boolean }> {
  if (ctx.config.mode === 'sandbox') {
    return { ok: true, output: 'sandbox: nginx -t no ejecutado', dryRun: true };
  }
  const r = await ctx.exec.run('nginx', ['-t'], { allowFailure: true, timeoutMs: 30_000 });
  return { ok: r.code === 0, output: (r.stderr || r.stdout).trim(), dryRun: false };
}

export async function nginxReload(ctx: Ctx) {
  const t = await nginxTest(ctx);
  if (!t.ok) throw new AgentError('NGINX_INVALID', `nginx -t falló; no se recarga:\n${t.output}`);
  const r = await ctx.exec.run('systemctl', ['reload', 'nginx.service'], { mutating: true, timeoutMs: 30_000 });
  return { reloaded: true, dryRun: r.dryRun };
}

export async function nginxStatus(ctx: Ctx) {
  const v = await ctx.exec.run('nginx', ['-v'], { allowFailure: true });
  const status = await unitStatus(ctx, 'nginx');
  const dir = ctx.sys(PATHS.nginxSitesDir);
  const files = await fs.readdir(dir).catch(() => [] as string[]);
  return {
    version: (v.stderr || v.stdout).trim().replace(/^nginx version:\s*/, '') || null,
    status,
    vhosts: files.filter((f) => f.endsWith('.conf') || f.endsWith('.conf.disabled')).sort(),
    test: await nginxTest(ctx),
  };
}

/** Escribe el vhost, valida con nginx -t y revierte si falla. */
async function writeVhostSafely(ctx: Ctx, slug: string, content: string | null): Promise<void> {
  const dir = ctx.sys(PATHS.nginxSitesDir);
  await ensureDir(dir, 0o755);
  const active = path.join(dir, `${slug}.conf`);
  const disabled = path.join(dir, `${slug}.conf.disabled`);
  const prevActive = await readIfExists(active);
  const prevDisabled = await readIfExists(disabled);

  if (content === null) {
    await fs.rm(active, { force: true });
  } else {
    await atomicWrite(active, content, 0o644);
    await fs.rm(disabled, { force: true });
  }
  const t = await nginxTest(ctx);
  if (!t.ok) {
    // Restaurar estado anterior.
    if (prevActive !== null) await atomicWrite(active, prevActive, 0o644);
    else await fs.rm(active, { force: true });
    if (prevDisabled !== null) await atomicWrite(disabled, prevDisabled, 0o644);
    throw new AgentError('NGINX_INVALID', `La configuración generada no superó nginx -t; se revirtió:\n${t.output}`);
  }
}

/** Versión de PHP a usar: la indicada o, si no se indicó, la más reciente instalada. */
async function resolvePhpVersion(ctx: Ctx, requested: string | null): Promise<string | null> {
  if (requested || ctx.platform.family === 'rhel') return requested;
  const installed = await detectPhpVersions(ctx.platform);
  return installed.at(-1) ?? (ctx.config.mode === 'sandbox' ? '8.3' : null);
}

async function applyPhpPool(ctx: Ctx, spec: SiteSpec, user: string, dir: string): Promise<string> {
  const version = await resolvePhpVersion(ctx, spec.phpVersion);
  if (!version && ctx.platform.family !== 'rhel') {
    throw new AgentError('PHP_NOT_INSTALLED', 'No hay ninguna versión de PHP-FPM instalada. Instálela desde Software.');
  }
  spec = { ...spec, phpVersion: version };
  const poolDir = ctx.sys(ctx.platform.phpFpm.poolDir(spec.phpVersion));
  if (ctx.config.mode === 'production' && !(await exists(poolDir))) {
    throw new AgentError('PHP_NOT_INSTALLED', `PHP-FPM ${spec.phpVersion ?? ''} no está instalado (falta ${poolDir})`);
  }
  await ensureDir(poolDir);
  const socket = ctx.platform.phpFpm.socket(spec.slug);
  const pool = renderPhpFpmPool({
    slug: spec.slug,
    user,
    listenSocket: socket,
    listenOwner: ctx.platform.webUser,
    siteDir: dir,
    maxChildren: ctx.config.phpMaxChildren,
  });
  await atomicWrite(path.join(poolDir, `dogpanel-${spec.slug}.conf`), pool, 0o644);
  const svc = ctx.platform.phpFpm.service(spec.phpVersion);
  await ctx.exec.run('systemctl', ['reload-or-restart', `${svc}.service`], { mutating: true, timeoutMs: 60_000 });
  return socket;
}

async function removePhpPools(ctx: Ctx, slug: string): Promise<void> {
  const dirs = ctx.platform.family === 'rhel' ? ['/etc/php-fpm.d'] : (await fs.readdir('/etc/php').catch(() => [])).map((v) => `/etc/php/${v}/fpm/pool.d`);
  for (const d of dirs) {
    const f = path.join(ctx.sys(d), `dogpanel-${slug}.conf`);
    if (await exists(f)) {
      await fs.rm(f, { force: true });
      const v = /\/etc\/php\/(\d\.\d)\//.exec(d)?.[1] ?? null;
      await ctx.exec.run('systemctl', ['reload-or-restart', `${ctx.platform.phpFpm.service(v)}.service`], { mutating: true, allowFailure: true });
    }
  }
}

async function applyAppUnit(ctx: Ctx, spec: SiteSpec, user: string, dir: string) {
  if (!spec.appCommand || !spec.appPort) throw new AgentError('APP_CONFIG', 'Las aplicaciones Node/Python requieren comando y puerto');
  const unit = renderAppUnit({
    slug: spec.slug,
    domain: spec.domain,
    user,
    workDir: path.join(dir, 'app'),
    command: spec.appCommand,
    port: spec.appPort,
    memoryMaxMb: ctx.config.appMemoryMb,
  });
  const file = path.join(ctx.sys(PATHS.systemdDir), appUnitName(spec.slug));
  await atomicWrite(file, unit, 0o644);
  await ctx.exec.run('systemctl', ['daemon-reload'], { mutating: true });
  if (spec.enabled) {
    await ctx.exec.run('systemctl', ['enable', appUnitName(spec.slug)], { mutating: true, allowFailure: true });
    // Puede fallar si aún no se subió el código: no es un error fatal.
    const r = await ctx.exec.run('systemctl', ['restart', appUnitName(spec.slug)], { mutating: true, allowFailure: true });
    return { started: r.code === 0, dryRun: r.dryRun };
  }
  await ctx.exec.run('systemctl', ['disable', '--now', appUnitName(spec.slug)], { mutating: true, allowFailure: true });
  return { started: false };
}

async function removeAppUnit(ctx: Ctx, slug: string) {
  const file = path.join(ctx.sys(PATHS.systemdDir), appUnitName(slug));
  if (await exists(file)) {
    await ctx.exec.run('systemctl', ['disable', '--now', appUnitName(slug)], { mutating: true, allowFailure: true });
    await fs.rm(file, { force: true });
    await ctx.exec.run('systemctl', ['daemon-reload'], { mutating: true, allowFailure: true });
  }
}

export async function apply(ctx: Ctx, p: { spec: SiteSpec }) {
  const spec = p.spec;
  const user = await ensureSiteUser(ctx, spec.slug);
  const dir = await ensureSiteDirs(ctx, spec, user);
  const runtime = SITE_TYPE_INFO[spec.type].runtime;
  const result: Record<string, unknown> = { siteDir: dir, user };

  let phpSocket: string | null = null;
  if (runtime === 'php') {
    phpSocket = await applyPhpPool(ctx, spec, user, dir);
  } else {
    await removePhpPools(ctx, spec.slug);
  }
  if (runtime === 'process') {
    result.app = await applyAppUnit(ctx, spec, user, dir);
  } else {
    await removeAppUnit(ctx, spec.slug);
  }

  const vhost = renderNginxVhost(spec, { siteDir: dir, phpFpmSocket: phpSocket });
  if (spec.enabled) {
    await writeVhostSafely(ctx, spec.slug, vhost);
  } else {
    const d = ctx.sys(PATHS.nginxSitesDir);
    await ensureDir(d);
    await atomicWrite(path.join(d, `${spec.slug}.conf.disabled`), vhost, 0o644);
    await writeVhostSafely(ctx, spec.slug, null);
  }
  result.reload = await nginxReload(ctx);
  result.vhost = vhost;
  return result;
}

export async function remove(ctx: Ctx, p: { slug: string; deleteFiles: boolean }) {
  await removeAppUnit(ctx, p.slug);
  await removePhpPools(ctx, p.slug);
  const d = ctx.sys(PATHS.nginxSitesDir);
  await fs.rm(path.join(d, `${p.slug}.conf`), { force: true });
  await fs.rm(path.join(d, `${p.slug}.conf.disabled`), { force: true });
  await nginxReload(ctx);
  let filesDeleted = false;
  if (p.deleteFiles) {
    const dir = ctx.siteDir(p.slug);
    if (!dir.startsWith(ctx.config.sitesRoot + path.sep)) throw new AgentError('BAD_PATH', 'Ruta del sitio inválida');
    await fs.rm(dir, { recursive: true, force: true });
    filesDeleted = true;
    if (ctx.config.mode === 'production' && (await userExists(ctx, ctx.siteUser(p.slug)))) {
      await ctx.exec.run('userdel', [ctx.siteUser(p.slug)], { mutating: true, allowFailure: true });
    }
  }
  return { removed: true, filesDeleted };
}

export async function status(ctx: Ctx, p: { slug: string }) {
  const dir = ctx.siteDir(p.slug);
  const d = ctx.sys(PATHS.nginxSitesDir);
  const unitFile = path.join(ctx.sys(PATHS.systemdDir), appUnitName(p.slug));
  return {
    dirExists: await exists(dir),
    vhostActive: await exists(path.join(d, `${p.slug}.conf`)),
    vhostDisabled: await exists(path.join(d, `${p.slug}.conf.disabled`)),
    app: (await exists(unitFile)) ? await unitStatus(ctx, appUnitName(p.slug).replace(/\.service$/, '')) : null,
  };
}

/** Bytes que ocupa el directorio de un sitio (recorrido sin seguir enlaces simbólicos). */
export async function usage(ctx: Ctx, p: { slug: string }) {
  const root = ctx.siteDir(p.slug);
  let bytes = 0;
  let entries = 0;
  const pending = [root];
  while (pending.length) {
    const dir = pending.pop()!;
    let items: import('node:fs').Dirent[];
    try {
      items = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const it of items) {
      if (++entries > 3_000_000) return { bytes, truncated: true };
      const full = path.join(dir, it.name);
      if (it.isDirectory()) pending.push(full);
      else if (it.isFile()) {
        try {
          bytes += (await fs.lstat(full)).size;
        } catch {
          /* archivo desaparecido durante el recorrido */
        }
      }
    }
  }
  return { bytes, truncated: false };
}

export async function appControl(ctx: Ctx, p: { slug: string; action: 'start' | 'stop' | 'restart' | 'status' }) {
  const unit = appUnitName(p.slug);
  const unitFile = path.join(ctx.sys(PATHS.systemdDir), unit);
  if (!(await exists(unitFile))) throw new AgentError('APP_NOT_FOUND', 'El sitio no tiene una aplicación de proceso configurada');
  if (p.action !== 'status') {
    await ctx.exec.run('systemctl', [p.action, unit], { mutating: true, timeoutMs: 60_000 });
  }
  return unitStatus(ctx, unit.replace(/\.service$/, ''));
}

/**
 * Descarga WordPress desde wordpress.org verificando su checksum SHA-1 oficial
 * y lo extrae en el document root del sitio (solo si está vacío o con el placeholder).
 */
export async function wordpressInstall(ctx: Ctx, p: { slug: string }) {
  const dir = ctx.siteDir(p.slug);
  const pub = path.join(dir, 'public');
  const entries = (await fs.readdir(pub).catch(() => [])).filter((e) => e !== 'index.html');
  if (entries.length > 0) throw new AgentError('NOT_EMPTY', 'El directorio public/ no está vacío');
  const tmp = path.join(dir, 'tmp');
  const tarball = path.join(tmp, 'wordpress-latest.tar.gz');
  const url = 'https://wordpress.org/latest.tar.gz';
  const d1 = await ctx.exec.run('curl', ['-fsSL', '--proto', '=https', '--max-time', '300', '-o', tarball, url], { mutating: true, timeoutMs: 320_000 });
  if (d1.dryRun) return { dryRun: true };
  const sum = await ctx.exec.run('curl', ['-fsSL', '--proto', '=https', '--max-time', '30', `${url}.sha1`], { timeoutMs: 40_000 });
  const expected = sum.stdout.trim().split(/\s+/)[0] ?? '';
  const { createHash } = await import('node:crypto');
  const actual = createHash('sha1').update(await fs.readFile(tarball)).digest('hex');
  if (!/^[a-f0-9]{40}$/.test(expected) || expected !== actual) {
    await fs.rm(tarball, { force: true });
    throw new AgentError('CHECKSUM', 'La suma de verificación de WordPress no coincide; descarga descartada');
  }
  await fs.rm(path.join(pub, 'index.html'), { force: true });
  await ctx.exec.run('tar', ['-xzf', tarball, '-C', pub, '--strip-components=1', '--no-same-owner'], { mutating: true, timeoutMs: 120_000 });
  await fs.rm(tarball, { force: true });
  const user = ctx.siteUser(p.slug);
  await chown(ctx, pub, `${user}:${user}`, true);
  return { installed: true, sha1: actual };
}
