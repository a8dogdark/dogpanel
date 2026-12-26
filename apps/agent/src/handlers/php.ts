import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { disabledClosure, EXTENSION_CATALOG, extensionLabel, phpSocket, type PhpExtensionsResult, type PhpProbe } from '@dogpanel/shared';
import { AgentError, PATHS, type Ctx } from '../context.js';
import { fastcgiGet } from '../fastcgi.js';
import { exists, readIfExists } from '../fsutil.js';
import { layoutFor, moduleName, phpLayout, readScanDir, type PhpLayout } from '../php-layout.js';
import { phpBinaries } from '../platform.js';
import { asSite } from '../sitefs-run.js';
import { runDnf } from '../transient.js';

/** Módulos compilados dentro del binario: PHP sin ningún .ini. */
function builtinModules(binary: string): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(binary, ['-n', '-m'], { timeout: 15_000 }, (_e, stdout) =>
      resolve([...new Set(String(stdout).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('[')).map(moduleName))].sort()),
    );
  });
}

async function packageVersion(ctx: Ctx, layout: PhpLayout, name: string): Promise<string | null> {
  const info = EXTENSION_CATALOG[name];
  const suffix = ctx.platform.family === 'rhel' ? ((layout.remi ? info?.remi : undefined) ?? info?.rhel) : info?.deb;
  if (!suffix) return null;
  const pkg = `${layout.packagePrefix}${suffix}`;
  const r =
    ctx.platform.family === 'rhel'
      ? await ctx.exec.run('rpm', ['-q', '--qf', '%{VERSION}', pkg], { allowFailure: true })
      : await ctx.exec.run('dpkg-query', ['-W', '-f=${Version}', pkg], { allowFailure: true });
  return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

export async function extensions(ctx: Ctx, p: { version: string }): Promise<PhpExtensionsResult> {
  const layout = await phpLayout(ctx, p.version);
  const modules = (await readScanDir(layout.scanDir)).flatMap((f) => f.modules);
  const unique = [...new Map(modules.map((m) => [m.name, m])).values()].sort((a, b) => a.name.localeCompare(b.name));
  const builtin = (await builtinModules(layout.fpm)).filter((n) => !unique.some((m) => m.name === n));
  return {
    version: p.version,
    modules: await Promise.all(unique.map(async (m) => ({ ...m, packageVersion: await packageVersion(ctx, layout, m.name) }))),
    builtin,
  };
}

export async function extensionInstall(ctx: Ctx, p: { version: string; extension: string }) {
  const info = EXTENSION_CATALOG[p.extension];
  if (!info?.deb || !info.rhel) throw new AgentError('NOT_ALLOWED', `DOGPANEL no instala la extensión ${p.extension}`);
  const rhel = ctx.platform.family === 'rhel';
  const found = (await phpBinaries(ctx.platform)).find((x) => x.version === p.version);
  if (!found && !ctx.exec.isSandbox) throw new AgentError('PHP_NOT_INSTALLED', `PHP ${p.version} no está instalado en el servidor`);
  const layout = layoutFor(ctx.platform.family, p.version, found?.binary ?? `/usr/sbin/php-fpm${p.version}`);
  const pkg = `${layout.packagePrefix}${rhel ? ((layout.remi ? info.remi : undefined) ?? info.rhel) : info.deb}`;
  const label = extensionLabel(p.extension);
  ctx.operation?.emit(`Instalando ${label} para PHP ${p.version} (paquete ${pkg})`, { stage: 'preparing' });
  if (rhel) {
    // Varias extensiones PECL se publican en EPEL.
    if (pkg.includes('pecl') && ctx.platform.osId === 'almalinux') await runDnf(ctx, ['install', '-y', '-q', 'epel-release'], { timeoutMs: 600_000 });
    await runDnf(ctx, ['install', '-y', '-q', pkg], { timeoutMs: 1_800_000 });
  } else {
    const env = { DEBIAN_FRONTEND: 'noninteractive' };
    await ctx.exec.run('apt-get', ['update', '-q'], { mutating: true, env, timeoutMs: 600_000 });
    await ctx.exec.run('apt-get', ['install', '-y', '-q', '--no-install-recommends', pkg], { mutating: true, env, timeoutMs: 1_800_000 });
  }
  if (ctx.exec.isSandbox) return { installed: p.extension, package: pkg, dryRun: true };
  ctx.operation?.emit('Comprobando que PHP carga la extensión', { stage: 'verifying' });
  const after = await extensions(ctx, { version: p.version });
  if (!after.modules.some((m) => m.name === p.extension) && !after.builtin.includes(p.extension)) {
    throw new AgentError('VERIFY_FAILED', `El paquete ${pkg} se instaló pero PHP ${p.version} no carga ${p.extension}`);
  }
  return { installed: p.extension, package: pkg, dryRun: false };
}

/**
 * Carpeta de .ini propia de un sitio: enlaces a los del sistema menos los de las extensiones
 * desactivadas. Devuelve null (PHP usa la carpeta normal) cuando no hay nada que quitar.
 */
export async function buildScanDir(ctx: Ctx, slug: string, version: string, binary: string, off: string[]): Promise<string | null> {
  const dir = path.join(PATHS.phpDir, `${slug}.d`);
  await fs.rm(ctx.sys(dir), { recursive: true, force: true });
  if (!off.length) return null;
  const layout = layoutFor(ctx.platform.family, version, binary);
  const files = await readScanDir(layout.scanDir);
  const disabled = new Set(disabledClosure(off, files.flatMap((f) => f.modules.map((m) => m.name))));
  await fs.mkdir(ctx.sys(dir), { recursive: true, mode: 0o755 });
  await fs.chmod(ctx.sys(dir), 0o755);
  for (const f of files) {
    if (f.modules.some((m) => disabled.has(m.name))) continue;
    await fs.symlink(f.file, path.join(ctx.sys(dir), path.basename(f.file)));
  }
  return dir;
}

const PROBE = `<?php
$ini = [];
foreach (['memory_limit','upload_max_filesize','post_max_size','max_execution_time','max_input_time','max_input_vars','max_file_uploads','session.gc_maxlifetime','display_errors','allow_url_fopen','short_open_tag','date.timezone','open_basedir'] as $k) $ini[$k] = (string) ini_get($k);
$ext = [];
foreach (get_loaded_extensions() as $e) $ext[$e] = (string) phpversion($e);
echo json_encode(['version' => PHP_VERSION, 'ini' => $ini, 'extensions' => (object) $ext, 'timezones' => DateTimeZone::listIdentifiers()]);
`;

async function diskFreeMb(dir: string): Promise<number | null> {
  const s = await fs.statfs(dir).catch(() => null);
  return s ? Math.floor((s.bavail * s.bsize) / 1048576) : null;
}

/** Pregunta al propio PHP del sitio qué valores, extensiones y zonas horarias tiene. */
export async function probe(ctx: Ctx, p: { slug: string }): Promise<PhpProbe> {
  const vhost = await readIfExists(path.join(ctx.sys(PATHS.nginxSitesDir), `${p.slug}.conf`));
  const body = /client_max_body_size\s+(\d+)m;/.exec(vhost ?? '')?.[1];
  const base: PhpProbe = {
    running: false,
    error: null,
    version: null,
    ini: {},
    extensions: {},
    timezones: [],
    nginxMaxBodyMb: body ? Number(body) : null,
    diskFreeMb: await diskFreeMb(ctx.siteDir(p.slug)),
  };
  const socket = phpSocket(p.slug);
  if (ctx.config.mode === 'sandbox' || !(await exists(socket))) {
    return { ...base, error: ctx.config.mode === 'sandbox' ? 'Modo de pruebas: no hay PHP en ejecución' : 'El PHP del sitio no está en ejecución' };
  }
  const name = `tmp/.dp-probe-${randomBytes(8).toString('hex')}.php`;
  await asSite(ctx, p.slug, { op: 'write', path: name, contentBase64: Buffer.from(PROBE).toString('base64'), overwrite: false });
  try {
    const r = await fastcgiGet(socket, path.join(ctx.siteDir(p.slug), name));
    const data = JSON.parse(r.body) as Pick<PhpProbe, 'ini' | 'extensions' | 'timezones'> & { version: string };
    const loaded = Object.fromEntries(Object.entries(data.extensions).map(([k, v]) => [moduleName(k), v]));
    return { ...base, running: true, version: data.version, ini: data.ini, extensions: loaded, timezones: data.timezones };
  } catch (e) {
    return { ...base, error: `No se pudo consultar PHP: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    await asSite(ctx, p.slug, { op: 'remove', path: name }).catch(() => {});
  }
}

