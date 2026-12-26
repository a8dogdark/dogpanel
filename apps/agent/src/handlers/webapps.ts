import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { APPS, type AccountLimits, type AppId, type AppVersion } from '@dogpanel/shared';
import { AgentError, ensureDir, type Ctx } from '../context.js';
import { exists, readIfExists } from '../fsutil.js';
import { phpLayout } from '../php-layout.js';
import { asSite } from '../sitefs-run.js';
import { runTransient } from '../transient.js';
import { applySlice } from './runtime.js';

/**
 * Instalador de aplicaciones web. El agente descarga como root (de direcciones oficiales que él
 * mismo construye a partir de la versión), verifica la suma y entrega el paquete al usuario del
 * sitio: la extracción y el instalador de la aplicación nunca se ejecutan como root.
 */

// ───────────────────────────── Fuentes oficiales ─────────────────────────────

async function fetchText(ctx: Ctx, url: string): Promise<string> {
  const r = await ctx.exec.run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '--max-time', '60', '-A', 'DOGPANEL', url], {
    timeoutMs: 70_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  return r.stdout;
}

const joomlaUrl = (v: string) => `https://github.com/joomla/joomla-cms/releases/download/${v}/Joomla_${v}-Stable-Full_Package.tar.gz`;

function sourceOf(app: AppId, version: string): AppVersion {
  const branch = app === 'wordpress' ? version.split('.').slice(0, 2).join('.') : version.split('.')[0]!;
  const major = Number(version.split('.')[0]);
  if (app === 'wordpress') {
    const url = `https://wordpress.org/wordpress-${version}.tar.gz`;
    return { version, branch, url, checksum: { algorithm: 'sha1', value: null, url: `${url}.sha1` }, minPhp: '7.4', belowPhp: null };
  }
  if (app === 'joomla') {
    return { version, branch, url: joomlaUrl(version), checksum: { algorithm: 'sha256', value: null, url: null }, minPhp: major >= 6 ? '8.3' : '8.1', belowPhp: null };
  }
  const url = `https://download.nextcloud.com/server/releases/nextcloud-${version}.tar.bz2`;
  return { version, branch, url, checksum: { algorithm: 'sha256', value: null, url: `${url}.sha256` }, minPhp: major >= 35 ? '8.3' : '8.2', belowPhp: '8.6' };
}

interface GithubRelease {
  tag_name: string;
  prerelease: boolean;
  draft: boolean;
  assets?: Array<{ name: string; digest?: string | null }>;
}

const newestFirst = (a: string, b: string) => b.localeCompare(a, undefined, { numeric: true });

/** Última versión de cada rama vigente, consultada a la fuente oficial. */
export async function versions(ctx: Ctx, p: { app: AppId }): Promise<{ versions: AppVersion[] }> {
  let found: string[];
  if (p.app === 'wordpress') {
    const data = JSON.parse(await fetchText(ctx, 'https://api.wordpress.org/core/version-check/1.7/')) as { offers: Array<{ version: string; php_version: string | false }> };
    found = [...new Set(data.offers.map((o) => o.version))].sort(newestFirst).slice(0, 3);
  } else {
    const repo = p.app === 'joomla' ? 'joomla/joomla-cms' : 'nextcloud-releases/server';
    const all = JSON.parse(await fetchText(ctx, `https://api.github.com/repos/${repo}/releases?per_page=40`)) as GithubRelease[];
    const tags = all
      .filter((r) => !r.prerelease && !r.draft)
      .map((r) => r.tag_name.replace(/^v/, ''))
      .filter((t) => /^\d+\.\d+\.\d+$/.test(t))
      .sort(newestFirst);
    const perMajor = new Map<string, string>();
    for (const t of tags) if (!perMajor.has(t.split('.')[0]!)) perMajor.set(t.split('.')[0]!, t);
    found = [...perMajor.values()].slice(0, p.app === 'joomla' ? 2 : 3);
  }
  if (!found.every((v) => /^\d{1,3}(\.\d{1,3}){1,3}$/.test(v)) || !found.length) throw new AgentError('CATALOG', `No se pudieron leer las versiones de ${APPS[p.app].name}`);
  return { versions: found.map((v) => sourceOf(p.app, v)) };
}

async function expectedChecksum(ctx: Ctx, app: AppId, v: AppVersion): Promise<string> {
  let value: string;
  if (app === 'joomla') {
    const rel = JSON.parse(await fetchText(ctx, `https://api.github.com/repos/joomla/joomla-cms/releases/tags/${v.version}`)) as GithubRelease;
    const asset = rel.assets?.find((a) => a.name === path.basename(v.url));
    value = asset?.digest?.replace(/^sha256:/, '') ?? '';
  } else {
    value = (await fetchText(ctx, v.checksum.url!)).trim().split(/\s+/)[0] ?? '';
  }
  const len = v.checksum.algorithm === 'sha1' ? 40 : 64;
  if (!new RegExp(`^[a-f0-9]{${len}}$`).test(value)) throw new AgentError('CHECKSUM', 'La fuente oficial no publica una suma de verificación válida; no se descarga');
  return value;
}

async function fileHash(file: string, algorithm: 'sha1' | 'sha256'): Promise<string> {
  const h = createHash(algorithm);
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

/** Descarga, verifica y extrae la aplicación en una carpeta temporal del sitio. */
async function fetchInto(ctx: Ctx, slug: string, app: AppId, version: string, stage: string): Promise<void> {
  const v = sourceOf(app, version);
  const expected = await expectedChecksum(ctx, app, v);
  // /var/tmp: en disco (los paquetes grandes no caben en un /tmp en memoria).
  const work = await fs.mkdtemp('/var/tmp/dp-app-');
  try {
    const file = path.join(work, path.basename(v.url));
    ctx.operation?.emit(`Descargando ${v.url}`, { stage: 'downloading' });
    await ctx.exec.run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '--max-time', '1800', '-o', file, v.url], { mutating: true, timeoutMs: 1_820_000 });
    const actual = await fileHash(file, v.checksum.algorithm);
    if (actual !== expected) throw new AgentError('CHECKSUM', `La suma ${v.checksum.algorithm} no coincide; descarga descartada`);
    ctx.operation?.emit(`Integridad verificada (${v.checksum.algorithm} ${actual.slice(0, 16)}…)`, { stage: 'verifying' });
    await fs.chmod(work, 0o755);
    await fs.chmod(file, 0o644);
    await asSite(ctx, slug, { op: 'stage', path: stage });
    ctx.operation?.emit('Extrayendo los archivos', { stage: 'installing' });
    const strip = app === 'joomla' ? [] : ['--strip-components=1'];
    await ctx.exec.run(
      'runuser',
      ['-u', ctx.siteUser(slug), '--', 'tar', '-xf', file, '-C', path.join(ctx.siteDir(slug), stage), ...strip, '--no-same-owner', '--no-same-permissions'],
      { mutating: true, timeoutMs: 900_000 },
    );
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

// ───────────────────────────── Ejecución de PHP ─────────────────────────────

/** Ejecuta un guion de línea de órdenes de la aplicación con los argumentos leídos de un archivo. */
const RUN_CLI = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
chdir($p['cwd']);
$_SERVER['argv'] = $argv = array_merge([$p['script']], $p['args']);
$_SERVER['argc'] = $argc = count($argv);
$_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = $p['script'];
require $p['script'];
`;

const WP_INSTALL = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
chdir($p['dir']);
$q = fn($v) => var_export($v, true);
$config = "<?php\\n// Generado por DOGPANEL\\n"
  . "define('DB_NAME', " . $q($p['db']['name']) . ");\\ndefine('DB_USER', " . $q($p['db']['username']) . ");\\n"
  . "define('DB_PASSWORD', " . $q($p['db']['password']) . ");\\ndefine('DB_HOST', 'localhost');\\n"
  . "define('DB_CHARSET', 'utf8mb4');\\ndefine('DB_COLLATE', '');\\n";
foreach (['AUTH_KEY','SECURE_AUTH_KEY','LOGGED_IN_KEY','NONCE_KEY','AUTH_SALT','SECURE_AUTH_SALT','LOGGED_IN_SALT','NONCE_SALT'] as $k) {
  $config .= "define('$k', " . $q(base64_encode(random_bytes(48))) . ");\\n";
}
$config .= "define('FS_METHOD', 'direct');\\n\\$table_prefix = 'wp_';\\ndefine('WP_DEBUG', false);\\n"
  . "if (!defined('ABSPATH')) define('ABSPATH', __DIR__ . '/');\\nrequire_once ABSPATH . 'wp-settings.php';\\n";
if (file_put_contents('wp-config.php', $config, LOCK_EX) === false) { fwrite(STDERR, "No se pudo escribir wp-config.php\\n"); exit(1); }
chmod('wp-config.php', 0600);
$url = parse_url($p['siteUrl']);
$_SERVER['HTTP_HOST'] = $url['host']; $_SERVER['REQUEST_URI'] = ($url['path'] ?? '') . '/'; $_SERVER['SERVER_PROTOCOL'] = 'HTTP/1.1';
define('WP_INSTALLING', true);
define('WP_SITEURL', $p['siteUrl']);
require $p['dir'] . '/wp-load.php';
require $p['dir'] . '/wp-admin/includes/upgrade.php';
if (is_blog_installed()) { fwrite(STDERR, "La base de datos ya contiene un WordPress\\n"); exit(1); }
$r = wp_install($p['title'], $p['adminUser'], $p['adminEmail'], true, '', wp_slash($p['adminPassword']));
if (is_wp_error($r)) { fwrite(STDERR, $r->get_error_message() . "\\n"); exit(1); }
update_option('siteurl', $p['siteUrl']);
update_option('home', $p['siteUrl']);
echo "WordPress instalado\\n";
`;

const WP_UPGRADE = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
chdir($p['dir']);
define('WP_INSTALLING', true);
require $p['dir'] . '/wp-load.php';
require $p['dir'] . '/wp-admin/includes/upgrade.php';
wp_upgrade();
echo "Base de datos de WordPress actualizada\\n";
`;

interface PhpRun {
  slug: string;
  phpVersion: string;
  account: AccountLimits | null;
  work: string;
}

/** Ejecuta un guion como el usuario del sitio, aislado y dentro de los límites de su cuenta. */
async function runPhp(ctx: Ctx, run: PhpRun, script: string, params: unknown, label: string, secrets: string[] = []): Promise<void> {
  ctx.operation?.hide(...secrets);
  const layout = await phpLayout(ctx, run.phpVersion);
  if (!(await exists(layout.cli))) throw new AgentError('PHP_CLI', `Falta el PHP de línea de órdenes de la versión ${run.phpVersion} (${layout.cli})`);
  const dir = ctx.siteDir(run.slug);
  const id = randomBytes(8).toString('hex');
  const scriptName = `${run.work}/run-${id}.php`;
  const paramsName = `${run.work}/params-${id}.json`;
  const write = (p: string, content: string) => asSite(ctx, run.slug, { op: 'write', path: p, contentBase64: Buffer.from(content).toString('base64'), overwrite: false });
  await write(scriptName, script);
  await write(paramsName, '');
  await asSite(ctx, run.slug, { op: 'chmod', path: paramsName, mode: '600' });
  await asSite(ctx, run.slug, { op: 'write', path: paramsName, contentBase64: Buffer.from(JSON.stringify(params)).toString('base64'), overwrite: true });
  const user = ctx.siteUser(run.slug);
  ctx.operation?.emit(label, { stage: 'configuring' });
  try {
    const props = [
      ...(run.account ? [`Slice=${run.account.slice}`] : []),
      `User=${user}`, `Group=${user}`, `WorkingDirectory=${dir}`, 'UMask=0027',
      'ProtectSystem=strict', 'ProtectHome=true', 'PrivateTmp=true', 'NoNewPrivileges=true',
      `ReadWritePaths=${dir}`, 'MemoryMax=1024M', 'TasksMax=128', 'RuntimeMaxSec=1800',
    ];
    const r = await runTransient(
      ctx,
      [...props.flatMap((x) => ['-p', x]), `--setenv=HOME=${dir}/tmp`],
      [layout.cli, '-d', 'memory_limit=512M', '-d', 'display_errors=stderr', path.join(dir, scriptName), path.join(dir, paramsName)],
      1_820_000,
    );
    if (r.code !== 0) {
      const out = `${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-12).join('\n');
      const safe = secrets.reduce((text, s) => (s ? text.split(s).join('[oculto]') : text), out);
      throw new AgentError('APP_INSTALL', `${label}: falló.\n${safe}`);
    }
  } finally {
    await asSite(ctx, run.slug, { op: 'remove', path: paramsName }).catch(() => {});
    await asSite(ctx, run.slug, { op: 'remove', path: scriptName }).catch(() => {});
  }
}

const cli = (ctx: Ctx, run: PhpRun, cwd: string, script: string, args: string[], label: string, secrets: string[] = []) =>
  runPhp(ctx, run, RUN_CLI, { cwd, script, args }, label, secrets);

// ───────────────────────────── Comprobación por HTTP ─────────────────────────────

function get(url: URL): Promise<{ status: number; location: string | null; body: string }> {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    // Siempre contra este servidor, sea cual sea el DNS del dominio.
    const req = (secure ? https : http).request(
      { host: '127.0.0.1', port: secure ? 443 : 80, path: url.pathname + url.search, headers: { host: url.host, 'user-agent': 'DOGPANEL' }, servername: url.hostname, rejectUnauthorized: false, timeout: 90_000 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (body = body.length < 500_000 ? body + d : body));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, location: res.headers.location ?? null, body }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('sin respuesta')));
    req.on('error', reject);
    req.end();
  });
}

const MARKERS: Record<AppId, { page: string; test: RegExp }> = {
  wordpress: { page: '', test: /wp-(content|includes|json)/ },
  joomla: { page: '', test: /Joomla|com_content|media\/(system|vendor|templates)\//i },
  nextcloud: { page: 'status.php', test: /"installed":true/ },
};

async function verifyHttp(ctx: Ctx, app: AppId, siteUrl: string): Promise<void> {
  ctx.operation?.emit('Comprobando que la aplicación responde', { stage: 'verifying' });
  let url = new URL(MARKERS[app].page, `${siteUrl.replace(/\/$/, '')}/`);
  let last = '';
  for (let i = 0; i < 6; i++) {
    const r = await get(url).catch((e: Error) => ({ status: 0, location: null, body: e.message }));
    if (r.status >= 300 && r.status < 400 && r.location) {
      const next = new URL(r.location, url);
      if (next.hostname !== url.hostname) break;
      url = next;
      continue;
    }
    if (r.status === 200 && MARKERS[app].test.test(r.body)) {
      ctx.operation?.emit(`${url.href} responde correctamente (HTTP 200)`);
      return;
    }
    last = `HTTP ${r.status}: ${r.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)}`;
    await new Promise((res) => setTimeout(res, 2000));
  }
  throw new AgentError('APP_VERIFY', `La aplicación se instaló pero no responde correctamente. ${last}`);
}

// ───────────────────────────── Instalación ─────────────────────────────

/** Carpetas y archivos que cambian con el uso: no forman parte de la instalación original. */
const MUTABLE: Record<AppId, string[]> = {
  wordpress: ['wp-content', 'wp-config.php'],
  joomla: ['configuration.php', 'images', 'installation', 'tmp', 'cache', 'logs', 'administrator/logs', 'administrator/cache', 'robots.txt', 'htaccess.txt'],
  nextcloud: ['config', 'data', '.htaccess', '.user.ini'],
};

interface Manifest {
  app: AppId;
  version: string;
  files: Record<string, string>;
}

const manifestFile = (ctx: Ctx, id: string) => path.join(ctx.config.stateDir, 'apps', `${id}.json`);
const rel = (docRoot: string, sub: string) => (sub ? `${docRoot}/${sub}` : docRoot);
const hashTree = (ctx: Ctx, slug: string, dir: string, app: AppId) =>
  asSite<{ files: Record<string, string> }>(ctx, slug, { op: 'hashTree', path: dir, skip: MUTABLE[app] });

async function saveManifest(ctx: Ctx, id: string, m: Manifest): Promise<void> {
  await ensureDir(path.dirname(manifestFile(ctx, id)), 0o700);
  await fs.writeFile(manifestFile(ctx, id), JSON.stringify(m), { mode: 0o600 });
}

const nextcloudData = (id: string) => `app/nextcloud-${id.slice(0, 8)}`;

interface InstallParams {
  id: string;
  slug: string;
  docRoot: string;
  path: string;
  app: AppId;
  version: string;
  phpVersion: string;
  title: string;
  siteUrl: string;
  adminUser: string;
  adminPassword: string;
  adminEmail: string;
  db: { name: string; username: string; password: string };
  account: AccountLimits | null;
}

async function freeSpaceMb(dir: string): Promise<number> {
  const s = await fs.statfs(dir);
  return Math.floor((s.bavail * s.bsize) / 1048576);
}

export async function install(ctx: Ctx, p: InstallParams) {
  const def = APPS[p.app];
  const dest = rel(p.docRoot, p.path);
  const siteDir = ctx.siteDir(p.slug);
  if (ctx.exec.isSandbox) return { installed: p.app, version: p.version, dryRun: true };

  ctx.operation?.emit(`Preparando ${def.name} ${p.version} en /${dest}`, { stage: 'preparing' });
  const state = await asSite<{ empty: boolean; placeholder: boolean; entries: string[] }>(ctx, p.slug, { op: 'emptiness', path: dest });
  if (!state.empty) {
    throw new AgentError('NOT_EMPTY', `La carpeta /${dest} no está vacía (${state.entries.join(', ')}…). No se sobrescribe nada: elija otra carpeta.`);
  }
  if ((await freeSpaceMb(siteDir)) < def.diskMb * 1.5) throw new AgentError('NO_SPACE', `No hay espacio suficiente en el servidor (se necesitan unos ${Math.round(def.diskMb * 1.5)} MB libres)`);

  await applySlice(ctx, p.account);
  const work = `tmp/.dp-app-${p.id.slice(0, 8)}`;
  const stage = `${work}-files`;
  let deployed = false;
  try {
    await fetchInto(ctx, p.slug, p.app, p.version, stage);
    const tree = await hashTree(ctx, p.slug, stage, p.app);
    if (state.placeholder) await asSite(ctx, p.slug, { op: 'remove', path: `${dest}/index.html` });
    ctx.operation?.emit('Copiando los archivos a la carpeta del sitio', { stage: 'installing' });
    await asSite(ctx, p.slug, { op: 'deploy', from: stage, path: dest, overwrite: false, skip: [] });
    deployed = true;
    await saveManifest(ctx, p.id, { app: p.app, version: p.version, files: tree.files });

    await asSite(ctx, p.slug, { op: 'stage', path: work });
    const run: PhpRun = { slug: p.slug, phpVersion: p.phpVersion, account: p.account, work };
    const dir = path.join(siteDir, dest);
    if (p.app === 'wordpress') {
      await runPhp(ctx, run, WP_INSTALL, { dir, db: p.db, title: p.title, siteUrl: p.siteUrl, adminUser: p.adminUser, adminPassword: p.adminPassword, adminEmail: p.adminEmail }, 'Ejecutando el instalador de WordPress', [p.adminPassword, p.db.password]);
    } else if (p.app === 'joomla') {
      await cli(ctx, run, path.join(dir, 'installation'), path.join(dir, 'installation/joomla.php'), [
        'install', `--site-name=${p.title}`, `--admin-user=${p.adminUser}`, `--admin-username=${p.adminUser}`, `--admin-password=${p.adminPassword}`,
        `--admin-email=${p.adminEmail}`, '--db-type=mysqli', '--db-host=localhost', `--db-user=${p.db.username}`, `--db-pass=${p.db.password}`,
        `--db-name=${p.db.name}`, `--db-prefix=j${randomBytes(3).toString('hex')}_`, '--db-encryption=0', '--no-interaction',
      ], 'Ejecutando el instalador de Joomla', [p.adminPassword, p.db.password]);
      if (!(await exists(path.join(dir, 'configuration.php')))) throw new AgentError('APP_INSTALL', 'El instalador de Joomla terminó sin crear la configuración');
      await asSite(ctx, p.slug, { op: 'remove', path: `${dest}/installation` }).catch(() => {});
      await asSite(ctx, p.slug, { op: 'chmod', path: `${dest}/configuration.php`, mode: '600' });
    } else {
      const data = nextcloudData(p.id);
      const occ = path.join(dir, 'occ');
      await cli(ctx, run, dir, occ, [
        'maintenance:install', '--no-interaction', '--database=mysql', `--database-name=${p.db.name}`, `--database-user=${p.db.username}`,
        `--database-pass=${p.db.password}`, `--admin-user=${p.adminUser}`, `--admin-pass=${p.adminPassword}`, `--admin-email=${p.adminEmail}`,
        `--data-dir=${path.join(siteDir, data)}`,
      ], 'Ejecutando el instalador de Nextcloud', [p.adminPassword, p.db.password]);
      const url = new URL(p.siteUrl);
      await cli(ctx, run, dir, occ, ['config:system:set', 'trusted_domains', '0', `--value=${url.host}`], 'Configurando el dominio de confianza');
      await cli(ctx, run, dir, occ, ['config:system:set', 'overwrite.cli.url', `--value=${p.siteUrl}`], 'Configurando la dirección pública');
      await asSite(ctx, p.slug, { op: 'chmod', path: `${dest}/config/config.php`, mode: '600' });
    }
    await verifyHttp(ctx, p.app, p.siteUrl);
    return { installed: p.app, version: p.version, dryRun: false };
  } catch (e) {
    // La carpeta estaba vacía: lo que hay ahora es de esta instalación fallida.
    if (deployed) {
      ctx.operation?.emit('Retirando los archivos de la instalación fallida', { level: 'warn' });
      await removeFiles(ctx, p).catch(() => {});
    }
    throw e;
  } finally {
    await asSite(ctx, p.slug, { op: 'remove', path: work }).catch(() => {});
    await asSite(ctx, p.slug, { op: 'remove', path: stage }).catch(() => {});
  }
}

async function removeFiles(ctx: Ctx, p: { id: string; slug: string; docRoot: string; path: string; app: AppId }): Promise<void> {
  if (p.path) await asSite(ctx, p.slug, { op: 'remove', path: rel(p.docRoot, p.path) }).catch((e: AgentError) => {
    if (e.code !== 'NOT_FOUND') throw e;
  });
  else await asSite(ctx, p.slug, { op: 'purge', path: p.docRoot, keep: [] });
  if (p.app === 'nextcloud') await asSite(ctx, p.slug, { op: 'remove', path: nextcloudData(p.id) }).catch(() => {});
}

export async function remove(ctx: Ctx, p: { id: string; slug: string; docRoot: string; path: string; app: AppId; deleteFiles: boolean }) {
  if (p.deleteFiles && !ctx.exec.isSandbox) await removeFiles(ctx, p);
  await fs.rm(manifestFile(ctx, p.id), { force: true });
  return { removed: true, filesDeleted: p.deleteFiles };
}

const VERSION_FILES: Record<AppId, { file: string; read: (s: string) => string | null }> = {
  wordpress: { file: 'wp-includes/version.php', read: (s) => /\$wp_version\s*=\s*'([\d.]+)'/.exec(s)?.[1] ?? null },
  joomla: {
    file: 'libraries/src/Version.php',
    read: (s) => {
      const n = ['MAJOR', 'MINOR', 'PATCH'].map((k) => new RegExp(`${k}_VERSION\\s*=\\s*(\\d+)`).exec(s)?.[1]);
      return n.every(Boolean) ? n.join('.') : null;
    },
  },
  nextcloud: { file: 'version.php', read: (s) => /\$OC_VersionString\s*=\s*'([\d.]+)'/.exec(s)?.[1] ?? null },
};

async function modifiedFiles(ctx: Ctx, p: { id: string; slug: string; docRoot: string; path: string; app: AppId }): Promise<{ manifest: Manifest | null; modified: string[] }> {
  const raw = await readIfExists(manifestFile(ctx, p.id));
  if (!raw) return { manifest: null, modified: [] };
  const manifest = JSON.parse(raw) as Manifest;
  const now = (await hashTree(ctx, p.slug, rel(p.docRoot, p.path), p.app)).files;
  const modified = Object.entries(manifest.files)
    .filter(([file, hash]) => now[file] !== undefined && now[file] !== hash)
    .map(([file]) => file);
  return { manifest, modified };
}

/** Versión que hay realmente en disco (la aplicación puede haberse actualizado sola) y archivos tocados. */
export async function status(ctx: Ctx, p: { id: string; slug: string; docRoot: string; path: string; app: AppId }) {
  const info = VERSION_FILES[p.app];
  const file = `${rel(p.docRoot, p.path)}/${info.file}`;
  const content = await asSite<{ contentBase64: string }>(ctx, p.slug, { op: 'read', path: file, maxBytes: 1_000_000 }).catch(() => null);
  const version = content ? info.read(Buffer.from(content.contentBase64, 'base64').toString('utf8')) : null;
  const { modified, manifest } = version ? await modifiedFiles(ctx, p) : { modified: [], manifest: null };
  // Si la aplicación se actualizó sola, todo "cambia" y la comparación ya no dice nada.
  const comparable = manifest !== null && manifest.version === version;
  return { present: version !== null, version, modified: comparable ? modified.slice(0, 50) : [], modifiedCount: comparable ? modified.length : 0, comparable };
}

export async function update(
  ctx: Ctx,
  p: { id: string; slug: string; docRoot: string; path: string; app: AppId; version: string; phpVersion: string; account: AccountLimits | null; overwriteModified: boolean },
) {
  const def = APPS[p.app];
  const dest = rel(p.docRoot, p.path);
  if (ctx.exec.isSandbox) return { updated: p.app, version: p.version, dryRun: true };
  const current = await status(ctx, p);
  if (!current.present) throw new AgentError('APP_MISSING', `No se encuentra ${def.name} en /${dest}`);
  if (current.modifiedCount && !p.overwriteModified) {
    throw new AgentError('APP_MODIFIED', `Hay ${current.modifiedCount} archivo(s) de ${def.name} modificados que la actualización sobrescribiría: ${current.modified.slice(0, 10).join(', ')}`);
  }
  if (p.app === 'nextcloud' && Number(p.version.split('.')[0]) > Number(current.version!.split('.')[0]) + 1) {
    throw new AgentError('APP_UPDATE', 'Nextcloud solo admite subir una versión principal cada vez');
  }
  if (p.app === 'joomla' && p.version.split('.')[0] !== current.version!.split('.')[0]) {
    throw new AgentError('APP_UPDATE', 'El cambio de versión principal de Joomla debe hacerse desde el propio Joomla');
  }
  await applySlice(ctx, p.account);
  const work = `tmp/.dp-app-${p.id.slice(0, 8)}`;
  const stage = `${work}-files`;
  const siteDir = ctx.siteDir(p.slug);
  const dir = path.join(siteDir, dest);
  const run: PhpRun = { slug: p.slug, phpVersion: p.phpVersion, account: p.account, work };
  try {
    await fetchInto(ctx, p.slug, p.app, p.version, stage);
    const fresh = await hashTree(ctx, p.slug, stage, p.app);
    await asSite(ctx, p.slug, { op: 'stage', path: work });
    if (p.app === 'nextcloud') await cli(ctx, run, dir, path.join(dir, 'occ'), ['maintenance:mode', '--on'], 'Activando el modo de mantenimiento');
    // Se retiran los archivos de la versión anterior que ya no existen en la nueva.
    const raw = await readIfExists(manifestFile(ctx, p.id));
    const old = raw ? (JSON.parse(raw) as Manifest).files : {};
    ctx.operation?.emit('Sustituyendo los archivos de la aplicación', { stage: 'installing' });
    for (const file of Object.keys(old)) {
      if (!(file in fresh.files)) await asSite(ctx, p.slug, { op: 'remove', path: `${dest}/${file}` }).catch(() => {});
    }
    await asSite(ctx, p.slug, { op: 'deploy', from: stage, path: dest, overwrite: true, skip: MUTABLE[p.app] });
    if (p.app === 'wordpress') await runPhp(ctx, run, WP_UPGRADE, { dir }, 'Actualizando la base de datos de WordPress');
    else if (p.app === 'joomla') {
      await asSite(ctx, p.slug, { op: 'remove', path: `${dest}/installation` }).catch(() => {});
      await cli(ctx, run, path.join(dir, 'cli'), path.join(dir, 'cli/joomla.php'), ['maintenance:database', '--fix', '--no-interaction'], 'Actualizando la base de datos de Joomla');
    } else {
      await cli(ctx, run, dir, path.join(dir, 'occ'), ['upgrade', '--no-interaction'], 'Actualizando Nextcloud');
      await cli(ctx, run, dir, path.join(dir, 'occ'), ['maintenance:mode', '--off'], 'Desactivando el modo de mantenimiento');
    }
    await saveManifest(ctx, p.id, { app: p.app, version: p.version, files: fresh.files });
    return { updated: p.app, version: p.version, dryRun: false };
  } finally {
    await asSite(ctx, p.slug, { op: 'remove', path: work }).catch(() => {});
    await asSite(ctx, p.slug, { op: 'remove', path: stage }).catch(() => {});
  }
}
