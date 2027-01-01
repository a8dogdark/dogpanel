import { createReadStream, promises as fs } from 'node:fs';
import { asSite } from '../sitefs-run.js';
import path from 'node:path';
import {
  appUnitName,
  commandFitsType,
  COMMAND_MISMATCH,
  dotnetAssembly,
  renderAppUnit,
  homeDirectives,
  renderNginxVhost,
  phpSocket,
  phpUnitName,
  renderApacheConfig,
  renderApacheUnit,
  webUnitName,
  SITE_TYPE_INFO,
  type AccountLimits,
  type SiteSpec,
} from '@dogpanel/shared';
import { ensureSiteFolder } from '../site-folders.js';
import { domainDir, ensureLayout, isLinked, removeSiteDir, treeSummary } from '../homes.js';
import { AgentError, chown, ensureDir, PATHS, type Ctx } from '../context.js';
import { dotnetVersions, runtimePath } from './versions.js';
import { runTransient } from '../transient.js';
import { atomicWrite, exists, readIfExists } from '../fsutil.js';
import { unitStatus } from './services.js';
import { applyPhpUnit, applySlice, removePhpUnit, syncNetguard } from './runtime.js';
import { hasBinary } from '../exec.js';

const PLACEHOLDER = (domain: string, folder: string) => `<!doctype html>
<html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${domain}</title>
<style>body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0f172a;color:#e2e8f0}
main{text-align:center}h1{font-size:2rem;margin:0 0 .5rem}p{color:#94a3b8}</style></head>
<body><main><h1>${domain}</h1><p>Sitio creado con DOGPANEL. Sube tus archivos a la carpeta <code>${folder}/</code>.</p></main></body></html>
`;

async function userExists(ctx: Ctx, user: string): Promise<boolean> {
  const r = await ctx.exec.run('getent', ['passwd', user], { allowFailure: true });
  return r.code === 0;
}

/** Crea el usuario/grupo del sistema del sitio (sin shell, sin login). */
export async function ensureSiteUser(ctx: Ctx, slug: string): Promise<string> {
  const user = ctx.siteUser(slug);
  if (ctx.config.mode === 'production' && !(await userExists(ctx, user))) {
    // El grupo puede haber quedado de un sitio anterior con el mismo nombre.
    const leftover = (await ctx.exec.run('getent', ['group', user], { allowFailure: true })).code === 0;
    await ctx.exec.run(
      'useradd',
      ['--system', ...(leftover ? ['--gid', user] : ['--user-group']), '--home-dir', ctx.siteDir(slug), '--no-create-home', '--shell', '/usr/sbin/nologin', user],
      { mutating: true },
    );
    // El servidor web necesita leer los archivos del sitio a través del grupo.
    await ctx.exec.run('usermod', ['-a', '-G', user, ctx.platform.webUser], { mutating: true, allowFailure: true });
  }
  return user;
}

/**
 * logs/ pertenece a root: systemd y Nginx escriben ahí como root, y si el usuario del
 * sitio pudiera crear o sustituir entradas podría redirigir esas escrituras con un
 * enlace simbólico. Los archivos que la aplicación o PHP escriben por sí mismos se
 * crean de antemano y son del usuario del sitio.
 */
export async function secureSiteLogs(ctx: Ctx, slug: string, ownFiles: string[] = []): Promise<void> {
  const user = ctx.siteUser(slug);
  const logs = path.join(ctx.siteDir(slug), 'logs');
  await ensureDir(logs, 0o2750);
  // Primero se retira la propiedad al sitio, para que no pueda cambiar nada mientras se revisa.
  await chown(ctx, logs, `root:${user}`);
  await fs.chmod(logs, 0o2750);
  for (const e of await fs.readdir(logs, { withFileTypes: true })) {
    if (!e.isFile()) await fs.rm(path.join(logs, e.name), { recursive: true, force: true });
  }
  for (const name of ownFiles) {
    const file = path.join(logs, name);
    if (!(await exists(file))) await atomicWrite(file, '', 0o640);
    await chown(ctx, file, `${user}:${user}`);
    await fs.chmod(file, 0o640);
  }
}

/** AlmaLinux (SELinux): las carpetas nuevas heredan el contexto del padre; se aplican las reglas del instalador. */
async function applySelinuxLabels(ctx: Ctx, dir: string): Promise<void> {
  if (hasBinary('restorecon')) await ctx.exec.run('restorecon', ['-R', dir], { mutating: true, allowFailure: true });
}

async function ensureSiteDirs(ctx: Ctx, spec: SiteSpec, user: string): Promise<string> {
  const dir = ctx.siteDir(spec.slug);
  // El directorio raíz del sitio pertenece a root (requisito del chroot SFTP).
  await ensureDir(dir, 0o755);
  await fs.chmod(dir, 0o755);
  // Solo las carpetas que este sitio usa; la pública se crea más abajo. Nunca se borra ninguna.
  const runtime = SITE_TYPE_INFO[spec.type].runtime;
  // tmp/: sesiones y temporales de PHP, HOME de las aplicaciones y del Apache propio.
  if (runtime === 'php' || runtime === 'process' || spec.webServer === 'apache') await ensureSiteFolder(ctx, spec.slug, 'tmp', 0o2770);
  // La carpeta de la aplicación o del proyecto la crea el usuario, con el nombre que quiera.
  if (spec.ssl) await ensureDir(path.join(dir, 'acme/.well-known/acme-challenge'), 0o755);
  await secureSiteLogs(ctx, spec.slug, [
    ...(runtime === 'process' ? ['app.log'] : runtime === 'php' ? ['php-error.log'] : []),
    ...(spec.webServer === 'apache' ? ['apache-error.log'] : []),
  ]);

  const docRoot = path.join(dir, spec.docRoot);
  if (!docRoot.startsWith(dir + path.sep)) throw new AgentError('BAD_DOCROOT', 'Document root inválido');
  const [top] = spec.docRoot.split('/') as [string];
  if (['logs', 'acme', 'backups'].includes(top)) throw new AgentError('BAD_DOCROOT', `La carpeta ${top}/ no puede publicarse`);
  // El primer nivel está en la raíz del sitio (de root): solo root puede crearlo.
  const topDir = path.join(dir, top);
  if (!(await exists(topDir))) {
    await ensureDir(topDir, 0o2750);
    await fs.chmod(topDir, 0o2750);
    await chown(ctx, topDir, `${user}:${user}`);
  }
  // A partir de ahí el cliente controla el árbol: se trabaja con su usuario, nunca como root.
  const wantsIndex = SITE_TYPE_INFO[spec.type].runtime !== 'process' && spec.type !== 'proxy';
  await asSite(ctx, spec.slug, { op: 'ensureDocRoot', path: spec.docRoot, placeholder: wantsIndex ? PLACEHOLDER(spec.domain, spec.docRoot) : null });
  if (ctx.platform.osId === 'almalinux') await applySelinuxLabels(ctx, dir);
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

/**
 * Comprueba que la aplicación publicada corresponda a la versión de .NET del sitio. Sin
 * archivos todavía no hay nada que comprobar. Se lee con el usuario del sitio.
 */
async function checkDotnetTarget(ctx: Ctx, slug: string, version: string, dll: string, appDir = 'app'): Promise<void> {
  const file = `${appDir}/${dll.replace(/\.dll$/, '.runtimeconfig.json')}`;
  let target: string | undefined;
  try {
    const r = await asSite<{ contentBase64: string }>(ctx, slug, { op: 'read', path: file, maxBytes: 65_536 });
    const options = (JSON.parse(Buffer.from(r.contentBase64, 'base64').toString('utf8')) as {
      runtimeOptions?: { framework?: { version?: string }; frameworks?: Array<{ version?: string }> };
    }).runtimeOptions;
    target = (options?.framework ?? options?.frameworks?.[0])?.version?.split('.')[0];
  } catch {
    return;
  }
  if (target && target !== version) {
    throw new AgentError('DOTNET_MISMATCH', `La aplicación está publicada para .NET ${target} pero el sitio usa .NET ${version}`);
  }
}

async function applyAppUnit(ctx: Ctx, spec: SiteSpec, user: string, dir: string) {
  if (!spec.appCommand || !spec.appPort) throw new AgentError('APP_CONFIG', 'Las aplicaciones requieren comando y puerto');
  if (!commandFitsType(spec.type, spec.appCommand)) throw new AgentError('APP_CONFIG', COMMAND_MISMATCH);
  const dotnetVersion = spec.type === 'aspnet' ? spec.dotnetVersion : null;
  if (spec.type === 'aspnet') {
    if (!dotnetVersion) throw new AgentError('APP_CONFIG', 'Elija la versión de .NET del sitio');
    if (ctx.config.mode === 'production' && !(await dotnetVersions(ctx)).includes(dotnetVersion)) {
      throw new AgentError('DOTNET_NOT_INSTALLED', `.NET ${dotnetVersion} no está instalado en el servidor`);
    }
    await checkDotnetTarget(ctx, spec.slug, dotnetVersion, dotnetAssembly(spec.appCommand)!, spec.appDir);
  }
  const unit = renderAppUnit({
    path: await runtimePath(spec.nodeVersion),
    slug: spec.slug,
    domain: spec.domain,
    user,
    workDir: path.join(dir, spec.appDir ?? 'app'),
    siteDir: dir,
    command: spec.appCommand,
    port: spec.appPort,
    memoryMaxMb: spec.appMemoryMb ?? ctx.config.appMemoryMb,
    slice: spec.account?.slice ?? null,
    readOnly: spec.readOnly ?? false,
    dotnetVersion,
  });
  const file = path.join(ctx.sys(PATHS.systemdDir), appUnitName(spec.slug));
  await atomicWrite(file, unit, 0o644);
  await ctx.exec.run('systemctl', ['daemon-reload'], { mutating: true });
  // Las reglas de red deben estar puestas antes de que la aplicación escuche.
  await syncNetguard(ctx);
  if (spec.enabled) {
    await ctx.exec.run('systemctl', ['enable', appUnitName(spec.slug)], { mutating: true, allowFailure: true });
    // Sin la carpeta todavía no hay nada que arrancar: se inicia desde el panel cuando exista.
    if (!(await exists(path.join(dir, spec.appDir ?? 'app')))) return { started: false };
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

/**
 * Cuota del sistema de archivos (solo si el administrador las activó en la partición).
 * Sin ellas, el límite de disco lo aplica el panel dejando el sitio en solo lectura.
 */
async function applyQuota(ctx: Ctx, user: string, limitMb: number | null): Promise<boolean> {
  if (!hasBinary('setquota')) return false;
  const kb = String((limitMb ?? 0) * 1024);
  const r = await ctx.exec.run('setquota', ['-u', user, kb, kb, '0', '0', '-a'], { mutating: true, allowFailure: true });
  return r.code === 0 && !r.dryRun;
}

/** Apache propio del sitio: se ejecuta como su usuario y solo escucha en 127.0.0.1. */
async function applyApache(ctx: Ctx, spec: SiteSpec, user: string, dir: string, socket: string | null): Promise<void> {
  if (!spec.apachePort) throw new AgentError('APACHE_CONFIG', 'Falta el puerto interno de Apache');
  const layout = apacheLayout(ctx);
  if (ctx.config.mode === 'production' && !(await exists(layout.binary))) {
    throw new AgentError('APACHE_NOT_INSTALLED', 'Apache no está instalado en el servidor');
  }
  const configFile = path.join(PATHS.apacheDir, `${spec.slug}.conf`);
  await ensureDir(ctx.sys(PATHS.apacheDir), 0o755);
  await atomicWrite(
    ctx.sys(configFile),
    renderApacheConfig({ maxBodyMb: spec.clientMaxBodyMb, slug: spec.slug, domain: spec.domain, port: spec.apachePort, root: `${dir}/${spec.docRoot}`, siteDir: dir, modulesDir: layout.modules, phpSocket: socket, mimeTypes: '/etc/mime.types' }),
    0o644,
  );
  const unit = webUnitName(spec.slug);
  await ensureDir(ctx.sys(PATHS.systemdDir));
  await atomicWrite(
    path.join(ctx.sys(PATHS.systemdDir), unit),
    renderApacheUnit({ slug: spec.slug, user, port: spec.apachePort, siteDir: dir, binary: layout.binary, configFile, account: spec.account ?? null, readOnly: spec.readOnly ?? false }),
    0o644,
  );
  await ctx.exec.run('systemctl', ['daemon-reload'], { mutating: true });
  await syncNetguard(ctx);
  await ctx.exec.run('systemctl', ['enable', unit], { mutating: true, allowFailure: true });
  const r = await ctx.exec.run('systemctl', ['restart', unit], { mutating: true, allowFailure: true, timeoutMs: 60_000 });
  if (r.code !== 0) throw new AgentError('APACHE_START', `No se pudo arrancar Apache del sitio: ${r.stderr.trim()}`);
}

function apacheLayout(ctx: Ctx): { binary: string; modules: string } {
  return ctx.platform.family === 'rhel'
    ? { binary: '/usr/sbin/httpd', modules: '/usr/lib64/httpd/modules' }
    : { binary: '/usr/sbin/apache2', modules: '/usr/lib/apache2/modules' };
}

async function removeApache(ctx: Ctx, slug: string): Promise<void> {
  const unit = webUnitName(slug);
  const file = path.join(ctx.sys(PATHS.systemdDir), unit);
  if (await exists(file)) {
    await ctx.exec.run('systemctl', ['disable', '--now', unit], { mutating: true, allowFailure: true });
    await fs.rm(file, { force: true });
    await ctx.exec.run('systemctl', ['daemon-reload'], { mutating: true, allowFailure: true });
  }
  await fs.rm(path.join(ctx.sys(PATHS.apacheDir), `${slug}.conf`), { force: true });
}

export async function apply(ctx: Ctx, p: { spec: SiteSpec }) {
  const spec = p.spec;
  await ensureLayout(ctx, spec.slug, spec.domain, spec.owner);
  const user = await ensureSiteUser(ctx, spec.slug);
  const dir = await ensureSiteDirs(ctx, spec, user);
  const runtime = SITE_TYPE_INFO[spec.type].runtime;
  const result: Record<string, unknown> = { siteDir: dir, user, inHome: await isLinked(ctx, spec.slug) };
  await applySlice(ctx, spec.account);
  result.diskQuota = await applyQuota(ctx, user, spec.diskQuotaMb ?? null);

  let socket: string | null = null;
  if (runtime === 'php' && spec.enabled) {
    await applyPhpUnit(ctx, spec, user, dir);
    socket = phpSocket(spec.slug);
  } else {
    await removePhpUnit(ctx, spec.slug);
    if (runtime === 'php') socket = phpSocket(spec.slug);
  }
  if (runtime === 'process') {
    result.app = await applyAppUnit(ctx, spec, user, dir);
  } else {
    await removeAppUnit(ctx, spec.slug);
  }
  if (spec.webServer === 'apache' && runtime !== 'process' && spec.type !== 'proxy' && spec.enabled) {
    await applyApache(ctx, spec, user, dir, socket);
  } else {
    await removeApache(ctx, spec.slug);
  }
  await syncNetguard(ctx);

  const vhost = renderNginxVhost(spec, { siteDir: dir, phpFpmSocket: socket, http2Directive: await nginxHasHttp2Directive(ctx) });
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
  await removeApache(ctx, p.slug);
  await removePhpUnit(ctx, p.slug);
  await syncNetguard(ctx);
  const d = ctx.sys(PATHS.nginxSitesDir);
  await fs.rm(path.join(d, `${p.slug}.conf`), { force: true });
  await fs.rm(path.join(d, `${p.slug}.conf.disabled`), { force: true });
  await nginxReload(ctx);
  await fs.rm(path.join(ctx.sys(PATHS.customSslDir), p.slug), { recursive: true, force: true });
  let filesDeleted = false;
  if (p.deleteFiles) {
    await removeSiteDir(ctx, p.slug);
    filesDeleted = true;
    if (ctx.config.mode === 'production' && (await userExists(ctx, ctx.siteUser(p.slug)))) {
      await ctx.exec.run('userdel', [ctx.siteUser(p.slug)], { mutating: true, allowFailure: true });
      // userdel conserva el grupo mientras el usuario web siga siendo miembro.
      await ctx.exec.run('groupdel', [ctx.siteUser(p.slug)], { mutating: true, allowFailure: true });
    }
  }
  return { removed: true, filesDeleted };
}

/**
 * Traslada un dominio existente a /home/<usuario>/dominios/. Se copia, se comprueba la copia y
 * solo entonces se cambia el enlace. La carpeta anterior se conserva en <sitesRoot>/.anterior/.
 * Ante cualquier fallo se vuelve a la carpeta original.
 */
export async function migrate(ctx: Ctx, p: { spec: SiteSpec; sftpUsers: string[] }) {
  const { spec } = p;
  if (!spec.owner) throw new AgentError('NO_OWNER', 'El dominio no tiene un usuario propietario');
  const current = path.join(ctx.config.sitesRoot, spec.slug);
  if (await isLinked(ctx, spec.slug)) return { siteDir: ctx.siteDir(spec.slug), previous: null };
  if (!(await exists(current))) throw new AgentError('SITE_NOT_FOUND', 'La carpeta del sitio no existe');
  const target = await domainDir(ctx, spec.owner, spec.domain);
  if (await exists(target)) throw new AgentError('EXISTS', `Ya existe ${target}`);

  const { bytes } = await usage(ctx, { slug: spec.slug });
  const disk = await fs.statfs(path.dirname(target));
  if (bytes * 1.1 > disk.bavail * disk.bsize) throw new AgentError('NO_SPACE', 'No hay espacio libre suficiente para copiar el dominio');

  const units: string[] = [];
  for (const unit of [appUnitName(spec.slug), webUnitName(spec.slug), phpUnitName(spec.slug)]) {
    if (await exists(path.join(ctx.sys(PATHS.systemdDir), unit))) units.push(unit);
  }
  const running: string[] = [];
  for (const unit of units) {
    if ((await ctx.exec.run('systemctl', ['is-active', unit], { allowFailure: true })).stdout.trim() === 'active') running.push(unit);
  }
  const systemctl = async (action: string) => {
    for (const unit of running) await ctx.exec.run('systemctl', [action, unit], { mutating: true, allowFailure: true, timeoutMs: 60_000 });
  };
  const sftpHome = async (dir: string) => {
    for (const user of p.sftpUsers) await ctx.exec.run('usermod', ['--home', dir, user], { mutating: true });
  };

  const previous = path.join(ctx.config.sitesRoot, '.anterior', `${spec.slug}-${Date.now()}`);
  let swapped = false;
  await systemctl('stop');
  try {
    if (ctx.exec.isSandbox) await fs.cp(current, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    else await ctx.exec.run('cp', ['-a', '--no-target-directory', current, target], { mutating: true, timeoutMs: 6 * 3600_000 });
    const [before, after] = [await treeSummary(current), await treeSummary(target)];
    if (before.join('\n') !== after.join('\n')) throw new AgentError('MIGRATE_VERIFY', 'La copia no coincide con el original');
    await ensureDir(path.dirname(previous), 0o700);
    await fs.rename(current, previous);
    await fs.symlink(target, current);
    swapped = true;
    await sftpHome(target);
    await apply(ctx, { spec });
    if (!ctx.exec.isSandbox) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      for (const unit of running) {
        const state = (await ctx.exec.run('systemctl', ['is-active', unit], { allowFailure: true })).stdout.trim();
        if (state !== 'active') throw new AgentError('MIGRATE_SERVICE', `${unit} no arrancó desde la carpeta nueva`);
      }
    }
  } catch (e) {
    if (swapped) {
      await fs.rm(current, { force: true });
      await fs.rename(previous, current);
      await sftpHome(current).catch(() => {});
    }
    await fs.rm(target, { recursive: true, force: true });
    if (swapped) await apply(ctx, { spec }).catch(() => {});
    await systemctl('restart');
    throw new AgentError('MIGRATE_FAILED', `No se migró ${spec.domain}; sigue en su carpeta anterior. ${e instanceof Error ? e.message : String(e)}`);
  }
  return { siteDir: target, previous };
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
export async function usage(ctx: Ctx, p: { slug: string }, watch?: Map<string, number>) {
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
          const { size } = await fs.lstat(full);
          bytes += size;
          // Tamaño con el que se contó, para quien necesite descontarlo sin volver a medirlo.
          if (watch?.has(full)) watch.set(full, size);
        } catch {
          /* archivo desaparecido durante el recorrido */
        }
      }
    }
  }
  return { bytes, truncated: false };
}

/**
 * Bytes servidos por el sitio en el mes en curso, leídos de su access.log. Se guarda hasta
 * dónde se leyó, así la rotación de registros no hace perder la cuenta.
 */
export async function traffic(ctx: Ctx, p: { slug: string }) {
  const log = path.join(ctx.siteDir(p.slug), 'logs', 'access.log');
  const stateFile = path.join(ctx.config.stateDir, 'traffic', `${p.slug}.json`);
  const month = new Date().toISOString().slice(0, 7);
  const prev = JSON.parse((await readIfExists(stateFile)) ?? '{}') as { month?: string; bytes?: number; ino?: number; offset?: number };
  let bytes = prev.month === month ? (prev.bytes ?? 0) : 0;
  const count = async (file: string, from: number) => {
    let rest = '';
    for await (const chunk of createReadStream(file, { start: from, encoding: 'utf8' })) {
      const lines = (rest + (chunk as string)).split('\n');
      rest = lines.pop() ?? '';
      for (const line of lines) bytes += Number(/" \d{3} (\d+) "/.exec(line)?.[1] ?? 0);
    }
  };
  const st = await fs.stat(log).catch(() => null);
  if (st?.isFile()) {
    let from = prev.ino === st.ino && (prev.offset ?? 0) <= st.size ? (prev.offset ?? 0) : 0;
    if (prev.ino !== undefined && prev.ino !== st.ino) {
      // Rotado: se termina de contar el archivo anterior si sigue sin comprimir.
      const old = await fs.stat(`${log}.1`).catch(() => null);
      if (old?.ino === prev.ino) await count(`${log}.1`, Math.min(prev.offset ?? 0, old.size));
      from = 0;
    }
    await count(log, from);
    await ensureDir(path.dirname(stateFile), 0o700);
    await atomicWrite(stateFile, JSON.stringify({ month, bytes, ino: st.ino, offset: st.size }), 0o600);
  }
  return { month, bytes };
}

export async function appControl(ctx: Ctx, p: { slug: string; action: 'start' | 'stop' | 'restart' | 'status' }) {
  const unit = appUnitName(p.slug);
  const unitFile = path.join(ctx.sys(PATHS.systemdDir), unit);
  if (!(await exists(unitFile))) throw new AgentError('APP_NOT_FOUND', 'El sitio no tiene una aplicación de proceso configurada');
  let dotnet = false;
  if (p.action === 'start' || p.action === 'restart') {
    const text = (await readIfExists(unitFile)) ?? '';
    const appDir = /^# dp-appdir: (\S+)$/m.exec(text)?.[1];
    if (appDir && !(await exists(path.join(ctx.siteDir(p.slug), appDir)))) {
      throw new AgentError('APP_DIR', `La carpeta ${appDir}/ no existe: créela en «Archivos» y suba la aplicación`);
    }
    const m = /^# dp-dotnet: (\d+) (\S+)$/m.exec(text);
    if (m) await checkDotnetTarget(ctx, p.slug, m[1]!, m[2]!, appDir);
    dotnet = Boolean(m);
  }
  if (p.action !== 'status') {
    await ctx.exec.run('systemctl', [p.action, unit], { mutating: true, timeoutMs: 60_000 });
  }
  if (dotnet && !ctx.exec.isSandbox) await ensureStaysUp(ctx, unit);
  return unitStatus(ctx, unit.replace(/\.service$/, ''));
}

/** ASP.NET: "iniciada" no basta; una aplicación que se cae al arrancar se informa como error. */
async function ensureStaysUp(ctx: Ctx, unit: string): Promise<void> {
  const show = async () => (await ctx.exec.run('systemctl', ['show', '-p', 'ActiveState', '-p', 'NRestarts', unit], { allowFailure: true })).stdout;
  const before = /NRestarts=(\d+)/.exec(await show())?.[1] ?? '0';
  await new Promise((r) => setTimeout(r, 4000));
  const after = await show();
  if (!/ActiveState=active/.test(after) || (/NRestarts=(\d+)/.exec(after)?.[1] ?? '0') !== before) {
    throw new AgentError('APP_CRASHED', 'La aplicación se detiene al arrancar. Revise sus registros.');
  }
}

type BuildLimits = { memoryMb: number | null; nodeVersion: string | null; account: AccountLimits | null };

/** npm y pip necesitan bastante más memoria que la aplicación en marcha; es un tope, no una reserva. */
export const BUILD_MIN_MEMORY_MB = 1024;

/** Límite para instalar dependencias y compilar: el del plan y, si no fija ninguno, al menos el mínimo. */
export const buildMemoryMb = (planMb: number | null, appMb: number) => planMb ?? Math.max(appMb, BUILD_MIN_MEMORY_MB);

/**
 * Ejecuta un comando dentro de una carpeta del sitio con su usuario, en una unidad transitoria
 * con los mismos límites y aislamiento que la aplicación.
 */
async function runInSite(ctx: Ctx, slug: string, cwd: string, command: string, o: BuildLimits) {
  const dir = ctx.siteDir(slug);
  const user = ctx.siteUser(slug);
  await ensureSiteFolder(ctx, slug, 'tmp', 0o2770);
  await applySlice(ctx, o.account);
  // systemd-run rechaza las propiedades que su versión no conoce (AlmaLinux 8: 239). En esos
  // equipos cubren /proc con hidepid=2 y los puertos las reglas nftables.
  const systemd = Number(/systemd (\d+)/.exec((await ctx.exec.run('systemctl', ['--version'], { allowFailure: true })).stdout)?.[1] ?? Infinity);
  const props = [
    ...(o.account ? [`Slice=${o.account.slice}`] : []),
    ...(systemd >= 247 ? ['ProtectProc=invisible'] : []),
    ...(systemd >= 249 ? ['SocketBindDeny=tcp:10000-29999'] : []),
    `User=${user}`, `Group=${user}`, `WorkingDirectory=${cwd}`,
    'ProtectSystem=strict', ...homeDirectives(dir, false), 'PrivateTmp=true', 'NoNewPrivileges=true',
    `ReadWritePaths=${dir}`, `MemoryMax=${buildMemoryMb(o.memoryMb, ctx.config.appMemoryMb)}M`, 'TasksMax=256', 'RuntimeMaxSec=900',
  ];
  const r = await runTransient(
    ctx,
    // Sin caché de compilación de Node: en RHEL sus archivos de /tmp no los puede borrar systemd y se acumulaban.
    [...props.flatMap((x) => ['-p', x]), '--setenv=NODE_DISABLE_COMPILE_CACHE=1', `--setenv=HOME=${dir}/tmp`, `--setenv=PATH=${await runtimePath(o.nodeVersion)}`],
    ['/bin/sh', '-c', command],
    960_000,
  );
  const output = (r.stdout + r.stderr).trim().split('\n').slice(-40);
  // Un proceso que el sistema mata por memoria no deja mensaje propio.
  if (r.code !== 0 && (r.code === 137 || !output.join('').trim())) output.push(`El proceso terminó sin mensaje (código ${r.code}): suele deberse a falta de memoria.`);
  return { ...r, output };
}

/** Instala las dependencias de la aplicación (npm o pip). */
export async function appInstall(ctx: Ctx, p: { slug: string; runtime: 'node' | 'python'; appDir?: string } & BuildLimits) {
  const appDir = p.appDir ?? 'app';
  const app = path.join(ctx.siteDir(p.slug), appDir);
  const manifest = p.runtime === 'node' ? 'package.json' : 'requirements.txt';
  if (!(await exists(path.join(app, manifest)))) throw new AgentError('NO_MANIFEST', `No existe ${appDir}/${manifest}`);
  const command =
    p.runtime === 'node'
      ? 'npm install --no-audit --no-fund'
      : '{ [ -x venv/bin/pip ] || python3 -m venv venv; } && venv/bin/pip install -r requirements.txt';
  const r = await runInSite(ctx, p.slug, app, command, p);
  if (r.code !== 0) throw new AgentError('INSTALL_FAILED', `La instalación de dependencias falló:\n${r.output.slice(-12).join('\n')}`);
  return { installed: true, dryRun: r.dryRun, output: r.output };
}

/** Compila un proyecto (React, Vite…) y publica los archivos estáticos generados. */
export async function appBuild(ctx: Ctx, p: { slug: string; dir: string; docRoot: string } & BuildLimits) {
  const from = p.dir;
  let build: unknown;
  try {
    // Se lee con el usuario del sitio: un enlace no permite leer archivos ajenos.
    const file = await asSite<{ contentBase64: string }>(ctx, p.slug, { op: 'read', path: `${from}/package.json`, maxBytes: 1024 * 1024 });
    build = (JSON.parse(Buffer.from(file.contentBase64, 'base64').toString('utf8')) as { scripts?: { build?: unknown } }).scripts?.build;
  } catch {
    throw new AgentError('NO_MANIFEST', `No se puede leer ${from}/package.json`);
  }
  if (typeof build !== 'string') throw new AgentError('NO_BUILD_SCRIPT', 'package.json no define el script «build»');
  // --include=dev: las herramientas de compilación suelen ser dependencias de desarrollo.
  const install = 'if [ -f package-lock.json ]; then npm ci --include=dev --no-audit --no-fund; else npm install --include=dev --no-audit --no-fund; fi';
  const r = await runInSite(ctx, p.slug, path.join(ctx.siteDir(p.slug), from), `{ ${install}; } && npm run build`, p);
  if (r.code !== 0) throw new AgentError('BUILD_FAILED', `La compilación falló:\n${r.output.slice(-12).join('\n')}`);
  const out = await asSite<{ published: number; skipped: string[] }>(ctx, p.slug, { op: 'publish', from, path: p.docRoot });
  return { ...out, dryRun: r.dryRun, output: r.output };
}

async function nginxHasHttp2Directive(ctx: Ctx): Promise<boolean> {
  const r = await ctx.exec.run('nginx', ['-v'], { allowFailure: true });
  const v = /nginx\/(\d+)\.(\d+)\.(\d+)/.exec(`${r.stdout}${r.stderr}`)?.slice(1).map(Number);
  if (!v) return false;
  return v[0]! * 1_000_000 + v[1]! * 1000 + v[2]! >= 1_025_001;
}
