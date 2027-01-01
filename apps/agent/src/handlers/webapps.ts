import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { APPS, type AccountLimits, type AppId, type AppVersion, homeDirectives,
} from '@dogpanel/shared';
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
const PRESTASHOP_API = 'https://api.prestashop-project.org/prestashop';
const DRUPAL_HISTORY = 'https://updates.drupal.org/release-history/drupal/current';
const WOO_INFO = 'https://api.wordpress.org/plugins/info/1.0/woocommerce.json';
const WOO_PLUGIN = 'wp-content/plugins/woocommerce';

/** Aplicaciones publicadas en GitHub: repositorio, rama principal admitida y nombre del paquete. */
const GITHUB: Partial<Record<AppId, { repo: string; major?: number; count: number; asset?: (v: string) => string }>> = {
  joomla: { repo: 'joomla/joomla-cms', count: 2, asset: (v) => path.basename(joomlaUrl(v)) },
  nextcloud: { repo: 'nextcloud-releases/server', count: 3 },
  classicpress: { repo: 'ClassicPress/ClassicPress-release', count: 2 },
  opencart: { repo: 'opencart/opencart', major: 4, count: 1, asset: (v) => `opencart-${v}.zip` },
  grav: { repo: 'getgrav/grav', major: 2, count: 1, asset: (v) => `grav-admin-v${v}.zip` },
  serendipity: { repo: 's9y/Serendipity', major: 2, count: 1, asset: (v) => `serendipity-${v}.zip` },
  backdrop: { repo: 'backdrop/backdrop', major: 1, count: 1, asset: () => 'backdrop.zip' },
};

interface PrestashopRelease {
  version: string;
  distribution: string;
  stability: string;
  zip_download_url: string;
  zip_md5: string;
  php_min_version: string;
  php_max_version: string;
}

async function prestashopReleases(ctx: Ctx): Promise<PrestashopRelease[]> {
  const all = JSON.parse(await fetchText(ctx, PRESTASHOP_API)) as PrestashopRelease[];
  return all.filter((r) => r.distribution === 'classic' && r.stability === 'stable' && r.zip_download_url.startsWith('https://api.prestashop-project.org/assets/'));
}

interface DrupalRelease {
  version: string;
  md5: string;
}

/** Versiones estables y publicadas. Solo la rama 11: la 12 cambia la disposición de las carpetas. */
async function drupalReleases(ctx: Ctx): Promise<DrupalRelease[]> {
  const xml = await fetchText(ctx, DRUPAL_HISTORY);
  const out: DrupalRelease[] = [];
  for (const [, release] of xml.matchAll(/<release>([\s\S]*?)<\/release>/g)) {
    const version = /<version>(11\.\d+\.\d+)<\/version>/.exec(release!)?.[1];
    const md5 = /drupal-11\.\d+\.\d+\.tar\.gz<\/url>[\s\S]*?<md5>([a-f0-9]{32})<\/md5>/.exec(release!)?.[1];
    if (version && md5) out.push({ version, md5 });
  }
  return out;
}

function sourceOf(app: AppId, version: string, extra: { url?: string; belowPhp?: string; minPhp?: string } = {}): AppVersion {
  const major = Number(version.split('.')[0]);
  const branch = app === 'joomla' || app === 'nextcloud' || app === 'classicpress' ? String(major) : version.split('.').slice(0, 2).join('.');
  const make = (url: string, checksum: AppVersion['checksum'], minPhp: string, belowPhp: string | null = null): AppVersion => ({ version, branch, url, checksum, minPhp, belowPhp });
  const sha256 = { algorithm: 'sha256', value: null, url: null } as const;
  switch (app) {
    case 'wordpress': {
      const url = `https://wordpress.org/wordpress-${version}.tar.gz`;
      return make(url, { algorithm: 'sha1', value: null, url: `${url}.sha1` }, '7.4');
    }
    case 'classicpress':
      return make(
        `https://github.com/ClassicPress/ClassicPress-release/archive/refs/tags/${version}.tar.gz`,
        { algorithm: 'md5', value: null, url: `https://api-v1.classicpress.net/v1/checksums/md5/${version}.json`, files: true },
        '7.4',
      );
    case 'woocommerce':
      return make(
        `https://downloads.wordpress.org/plugin/woocommerce.${version}.zip`,
        { algorithm: 'sha256', value: null, url: `https://downloads.wordpress.org/plugin-checksums/woocommerce/${version}.json`, files: true },
        '7.4',
      );
    case 'joomla':
      return make(joomlaUrl(version), sha256, major >= 6 ? '8.3' : '8.1');
    case 'drupal':
      return make(`https://ftp.drupal.org/files/projects/drupal-${version}.tar.gz`, { algorithm: 'md5', value: null, url: DRUPAL_HISTORY }, '8.3');
    case 'prestashop':
      return make(extra.url ?? '', { algorithm: 'md5', value: null, url: PRESTASHOP_API }, extra.minPhp ?? '8.1', extra.belowPhp ?? '8.6');
    case 'opencart':
      return make(`https://github.com/opencart/opencart/releases/download/${version}/opencart-${version}.zip`, sha256, '8.0');
    case 'grav':
      return make(`https://github.com/getgrav/grav/releases/download/${version}/grav-admin-v${version}.zip`, sha256, '8.3');
    case 'serendipity':
      return make(`https://github.com/s9y/Serendipity/releases/download/${version}/serendipity-${version}.zip`, sha256, '8.0');
    case 'backdrop':
      return make(`https://github.com/backdrop/backdrop/releases/download/${version}/backdrop.zip`, sha256, '8.0');
    case 'nextcloud': {
      const url = `https://download.nextcloud.com/server/releases/nextcloud-${version}.tar.bz2`;
      return make(url, { algorithm: 'sha256', value: null, url: `${url}.sha256` }, major >= 35 ? '8.3' : '8.2', '8.6');
    }
  }
}

interface GithubRelease {
  tag_name: string;
  prerelease: boolean;
  draft: boolean;
  assets?: Array<{ name: string; digest?: string | null }>;
}

const newestFirst = (a: string, b: string) => b.localeCompare(a, undefined, { numeric: true });
const VERSION_RE = /^\d{1,3}(\.\d{1,3}){1,3}$/;

/** La versión más nueva de cada rama, de más nueva a más antigua. */
function latestPer(list: string[], parts: number, count: number): string[] {
  const out = new Map<string, string>();
  for (const v of [...list].sort(newestFirst)) {
    const key = v.split('.').slice(0, parts).join('.');
    if (!out.has(key)) out.set(key, v);
  }
  return [...out.values()].slice(0, count);
}

/** Última versión de cada rama vigente, consultada a la fuente oficial. */
export async function versions(ctx: Ctx, p: { app: AppId }): Promise<{ versions: AppVersion[] }> {
  let found: AppVersion[];
  const gh = GITHUB[p.app];
  if (p.app === 'wordpress') {
    const data = JSON.parse(await fetchText(ctx, 'https://api.wordpress.org/core/version-check/1.7/')) as { offers: Array<{ version: string }> };
    found = [...new Set(data.offers.map((o) => o.version))].sort(newestFirst).slice(0, 3).map((v) => sourceOf(p.app, v));
  } else if (p.app === 'woocommerce') {
    const data = JSON.parse(await fetchText(ctx, WOO_INFO)) as { version: string };
    found = [sourceOf(p.app, data.version)];
  } else if (p.app === 'drupal') {
    found = latestPer((await drupalReleases(ctx)).map((r) => r.version), 2, 2).map((v) => sourceOf(p.app, v));
  } else if (p.app === 'prestashop') {
    const all = (await prestashopReleases(ctx)).filter((r) => r.version.startsWith('9.'));
    found = latestPer(all.map((r) => r.version), 2, 2).map((v) => {
      const r = all.find((x) => x.version === v)!;
      // El máximo es inclusivo en la fuente (8.5): se convierte al primer PHP no admitido.
      const [major, minor] = r.php_max_version.split('.').map(Number);
      return sourceOf(p.app, v, { url: r.zip_download_url, minPhp: r.php_min_version, belowPhp: `${major}.${minor! + 1}` });
    });
  } else {
    const all = JSON.parse(await fetchText(ctx, `https://api.github.com/repos/${gh!.repo}/releases?per_page=40`)) as GithubRelease[];
    const tags = all
      .filter((r) => !r.prerelease && !r.draft && (!gh!.asset || r.assets?.some((a) => a.name === gh!.asset!(r.tag_name.replace(/^v/, '')))))
      .map((r) => r.tag_name.replace(/^v/, ''))
      .filter((t) => VERSION_RE.test(t) && (!gh!.major || Number(t.split('.')[0]) === gh!.major));
    found = latestPer(tags, 1, gh!.count).map((v) => sourceOf(p.app, v));
  }
  if (!found.length || !found.every((v) => VERSION_RE.test(v.version))) throw new AgentError('CATALOG', `No se pudieron leer las versiones de ${APPS[p.app].name}`);
  return { versions: found };
}

const noChecksum = () => new AgentError('CHECKSUM', 'La fuente oficial no publica una suma de verificación válida; no se descarga');

/** Dirección y suma del paquete, pedidas de nuevo a la fuente oficial justo antes de descargar. */
async function packageOf(ctx: Ctx, app: AppId, version: string): Promise<{ v: AppVersion; sum: string | null }> {
  let v = sourceOf(app, version);
  let sum: string | undefined;
  const gh = GITHUB[app];
  if (v.checksum.files) return { v, sum: null };
  if (app === 'prestashop') {
    const r = (await prestashopReleases(ctx)).find((x) => x.version === version);
    if (!r) throw noChecksum();
    v = sourceOf(app, version, { url: r.zip_download_url });
    sum = r.zip_md5;
  } else if (app === 'drupal') {
    sum = (await drupalReleases(ctx)).find((r) => r.version === version)?.md5;
  } else if (gh?.asset) {
    const tag = app === 'nextcloud' || app === 'classicpress' ? `v${version}` : version;
    const rel = JSON.parse(await fetchText(ctx, `https://api.github.com/repos/${gh.repo}/releases/tags/${tag}`)) as GithubRelease;
    sum = rel.assets?.find((a) => a.name === gh.asset!(version))?.digest?.replace(/^sha256:/, '');
  } else {
    sum = (await fetchText(ctx, v.checksum.url!)).trim().split(/\s+/)[0];
  }
  const len = { md5: 32, sha1: 40, sha256: 64 }[v.checksum.algorithm];
  if (!sum || !new RegExp(`^[a-f0-9]{${len}}$`).test(sum)) throw noChecksum();
  return { v, sum };
}

async function fileHash(file: string, algorithm: 'md5' | 'sha1' | 'sha256'): Promise<string> {
  const h = createHash(algorithm);
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

/** Ejecuta un descompresor como el usuario del sitio. */
async function extract(ctx: Ctx, slug: string, archive: string, to: string, strip = false): Promise<void> {
  const args = archive.endsWith('.zip') ? ['unzip', '-q', '-n', archive, '-d', to] : ['tar', '-xf', archive, '-C', to, ...(strip ? ['--strip-components=1'] : []), '--no-same-owner', '--no-same-permissions'];
  await ctx.exec.run('runuser', ['-u', ctx.siteUser(slug), '--', ...args], { mutating: true, timeoutMs: 900_000 });
}

/** Descarga un paquete, comprueba su suma (si la fuente la publica) y lo deja legible para el sitio. */
async function download(ctx: Ctx, app: AppId, version: string, work: string): Promise<{ file: string; v: AppVersion }> {
  const { v, sum } = await packageOf(ctx, app, version);
  const file = path.join(work, path.basename(new URL(v.url).pathname));
  ctx.operation?.emit(`Descargando ${v.url}`, { stage: 'downloading' });
  await ctx.exec.run('curl', ['-fsSL', '--proto', '=https', '--proto-redir', '=https', '--max-time', '1800', '-o', file, v.url], { mutating: true, timeoutMs: 1_820_000 });
  if (sum) {
    const actual = await fileHash(file, v.checksum.algorithm);
    if (actual !== sum) throw new AgentError('CHECKSUM', `La suma ${v.checksum.algorithm} no coincide; descarga descartada`);
    ctx.operation?.emit(`Integridad verificada (${v.checksum.algorithm} ${actual.slice(0, 16)}…)`, { stage: 'verifying' });
  }
  await fs.chmod(work, 0o755);
  await fs.chmod(file, 0o644);
  return { file, v };
}

/** Comprueba archivo por archivo contra las sumas que publica la fuente. */
async function verifyFiles(ctx: Ctx, slug: string, app: AppId, dir: string, v: AppVersion): Promise<void> {
  const data = JSON.parse(await fetchText(ctx, v.checksum.url!)) as {
    checksums?: Record<string, string>;
    files?: Record<string, { sha256?: string | string[] }>;
  };
  const algorithm = v.checksum.algorithm === 'md5' ? 'md5' : 'sha256';
  const expected = new Map<string, string[]>(
    app === 'classicpress'
      ? Object.entries(data.checksums ?? {}).map(([f, h]) => [f, [h]])
      : Object.entries(data.files ?? {}).map(([f, h]) => [f, [h.sha256 ?? []].flat()]),
  );
  const { files } = await asSite<{ files: Record<string, string> }>(ctx, slug, { op: 'hashTree', path: dir, skip: [], algorithm });
  let ok = 0;
  for (const [file, hash] of Object.entries(files)) {
    const want = expected.get(file);
    if (want?.includes(hash)) ok++;
    // Un archivo distinto del publicado, o código que la fuente no conoce, descarta el paquete.
    else if (want || (file.endsWith('.php') && !file.startsWith('wp-content/'))) throw new AgentError('CHECKSUM', `El archivo ${file} no coincide con la lista oficial de sumas; descarga descartada`);
  }
  if (!ok) throw noChecksum();
  ctx.operation?.emit(`Integridad verificada: ${ok} archivos coinciden con las sumas oficiales (${algorithm})`, { stage: 'verifying' });
}

/**
 * Descarga, verifica y extrae la aplicación en una carpeta temporal del sitio. Devuelve la carpeta
 * que hay que copiar a la web. Con «pluginOnly» (actualizar WooCommerce) solo trae la extensión.
 */
async function fetchInto(ctx: Ctx, slug: string, app: AppId, version: string, stage: string, pluginOnly = false): Promise<string> {
  // /var/tmp: en disco (los paquetes grandes no caben en un /tmp en memoria).
  const work = await fs.mkdtemp('/var/tmp/dp-app-');
  const abs = (p: string) => path.join(ctx.siteDir(slug), p);
  try {
    await asSite(ctx, slug, { op: 'stage', path: stage });
    if (app === 'woocommerce') {
      // WooCommerce es una extensión: necesita el propio WordPress (su última versión) debajo.
      let base = stage;
      if (!pluginOnly) {
        const wp = (await versions(ctx, { app: 'wordpress' })).versions[0]!;
        const core = await download(ctx, 'wordpress', wp.version, work);
        await extract(ctx, slug, core.file, abs(stage), true);
        base = `${stage}/wp-content/plugins`;
      }
      const plugin = await download(ctx, app, version, work);
      ctx.operation?.emit('Extrayendo los archivos', { stage: 'installing' });
      await extract(ctx, slug, plugin.file, abs(base));
      await verifyFiles(ctx, slug, app, `${base}/woocommerce`, plugin.v);
      return pluginOnly ? `${stage}/woocommerce` : stage;
    }
    const { file, v } = await download(ctx, app, version, work);
    ctx.operation?.emit('Extrayendo los archivos', { stage: 'installing' });
    await extract(ctx, slug, file, abs(stage), app === 'wordpress' || app === 'classicpress' || app === 'drupal' || app === 'nextcloud');
    if (v.checksum.files) await verifyFiles(ctx, slug, app, stage, v);
    if (app === 'grav') return `${stage}/grav-admin`;
    // Sus paquetes traen una carpeta raíz propia.
    if (app === 'serendipity' || app === 'backdrop') return `${stage}/${app}`;
    if (app === 'opencart') return `${stage}/upload`;
    if (app === 'prestashop') {
      // El paquete oficial contiene otro zip con la tienda.
      await asSite(ctx, slug, { op: 'stage', path: `${stage}/shop` });
      await extract(ctx, slug, abs(`${stage}/prestashop.zip`), abs(`${stage}/shop`));
      return `${stage}/shop`;
    }
    return stage;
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
require_once $p['dir'] . '/wp-admin/includes/upgrade.php';
if (is_blog_installed()) { fwrite(STDERR, "La base de datos ya contiene un WordPress\\n"); exit(1); }
$r = wp_install($p['title'], $p['adminUser'], $p['adminEmail'], true, '', wp_slash($p['adminPassword']));
if (is_wp_error($r)) { fwrite(STDERR, $r->get_error_message() . "\\n"); exit(1); }
update_option('siteurl', $p['siteUrl']);
update_option('home', $p['siteUrl']);
echo "WordPress instalado\\n";
`;

const WOO_ACTIVATE = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
chdir($p['dir']);
// Sin la página genérica de WordPress: si algo falla, se ve el error real.
define('WP_DISABLE_FATAL_ERROR_HANDLER', true);
require $p['dir'] . '/wp-load.php';
// require_once: WooCommerce ya carga algunos de estos archivos por su cuenta.
require_once $p['dir'] . '/wp-admin/includes/plugin.php';
require_once $p['dir'] . '/wp-admin/includes/user.php';
wp_set_current_user(1);
$r = activate_plugin('woocommerce/woocommerce.php');
if (is_wp_error($r)) { fwrite(STDERR, $r->get_error_message() . "\\n"); exit(1); }
if (!is_plugin_active('woocommerce/woocommerce.php')) { fwrite(STDERR, "WooCommerce no quedó activado\\n"); exit(1); }
echo "WooCommerce activado\\n";
`;

/** Crea la configuración de Drupal y ejecuta su instalador oficial sin navegador. */
const DRUPAL_INSTALL = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
chdir($p['dir']);
$url = parse_url($p['siteUrl']);
$script = rtrim($url['path'] ?? '', '/') . '/index.php';
$_SERVER['HTTP_HOST'] = $url['host'];
$_SERVER['SERVER_NAME'] = $url['host'];
$_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = $script;
$_SERVER['REQUEST_URI'] = $script;
$_SERVER['SCRIPT_FILENAME'] = $p['dir'] . '/index.php';
$_SERVER['REMOTE_ADDR'] = '127.0.0.1';
$_SERVER['REQUEST_METHOD'] = 'GET';
if (!is_dir('sites/default/files')) mkdir('sites/default/files', 0750, true);
if (!copy('sites/default/default.settings.php', 'sites/default/settings.php')) { fwrite(STDERR, "No se pudo crear settings.php\\n"); exit(1); }
$loader = require_once 'autoload.php';
require_once 'core/includes/install.core.inc';
$driver = 'Drupal\\\\mysql\\\\Driver\\\\Database\\\\mysql';
install_drupal($loader, [
  'interactive' => FALSE,
  'parameters' => ['profile' => 'standard', 'langcode' => 'en'],
  'forms' => [
    'install_settings_form' => [
      'driver' => $driver,
      $driver => ['database' => $p['db']['name'], 'username' => $p['db']['username'], 'password' => $p['db']['password'], 'host' => 'localhost'],
    ],
    'install_configure_form' => [
      'site_name' => $p['title'],
      'site_mail' => $p['adminEmail'],
      'account' => ['name' => $p['adminUser'], 'mail' => $p['adminEmail'], 'pass' => ['pass1' => $p['adminPassword'], 'pass2' => $p['adminPassword']]],
      'enable_update_status_module' => TRUE,
      'enable_update_status_emails' => FALSE,
    ],
  ],
]);
// El perfil oficial deja como portada una página solo para el administrador (403 para visitantes).
\\Drupal::configFactory()->getEditable('system.site')->set('page.front', '/user/login')->save();
drupal_flush_all_caches();
$settings = 'sites/default/settings.php';
chmod('sites/default', 0750);
chmod($settings, 0640);
$host = var_export('^' . preg_quote($url['host']) . '$', true);
if (file_put_contents($settings, "\\n\\$settings['trusted_host_patterns'] = [" . $host . "];\\n", FILE_APPEND) === false) { fwrite(STDERR, "No se pudo completar settings.php\\n"); exit(1); }
chmod($settings, 0600);
echo "Drupal instalado\\n";
`;

/** OpenCart exige que sus dos archivos de configuración existan antes de instalar. */
const OPENCART_PREPARE = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
chdir($p['dir']);
foreach (['config.php', 'admin/config.php'] as $f) {
  if (file_put_contents($f, '') === false) { fwrite(STDERR, "No se pudo crear $f\\n"); exit(1); }
  chmod($f, 0600);
}
`;

/** El instalador de PrestaShop renombra la carpeta de administración a un nombre que no informa. */
const PRESTASHOP_ADMIN = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
chdir($p['dir']);
$found = array_values(array_filter(glob('admin*', GLOB_ONLYDIR) ?: [], fn($d) => $d !== 'admin-api' && is_file("$d/index.php")));
if (count($found) !== 1) { fwrite(STDERR, "No se identifica la carpeta de administración\\n"); exit(1); }
if (!rename($found[0], $p['adminDir'])) { fwrite(STDERR, "No se pudo renombrar la carpeta de administración\\n"); exit(1); }
`;

/** Serendipity solo trae instalador web: se le entrega el mismo formulario, sin navegador. */
const SERENDIPITY_INSTALL = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
chdir($p['dir']);
$url = parse_url($p['siteUrl']);
$base = rtrim($url['path'] ?? '', '/') . '/';
$_SERVER['HTTP_HOST'] = $_SERVER['SERVER_NAME'] = $url['host'];
$_SERVER['SERVER_PORT'] = $url['scheme'] === 'https' ? 443 : 80;
if ($url['scheme'] === 'https') $_SERVER['HTTPS'] = 'on';
$_SERVER['REQUEST_METHOD'] = 'POST';
$_SERVER['REMOTE_ADDR'] = '127.0.0.1';
$_SERVER['DOCUMENT_ROOT'] = $p['dir'];
$_SERVER['SCRIPT_NAME'] = $_SERVER['PHP_SELF'] = $base . 'serendipity_admin.php';
$_SERVER['REQUEST_URI'] = $base . 'serendipity_admin.php?serendipity[step]=3';
$_SERVER['SCRIPT_FILENAME'] = $p['dir'] . '/serendipity_admin.php';
$_GET = ['serendipity' => ['step' => '3']];
$_POST = [
  'dbType' => 'mysqli', 'dbHost' => 'localhost', 'dbUser' => $p['db']['username'], 'dbPass' => $p['db']['password'],
  'dbName' => $p['db']['name'], 'dbPrefix' => 'serendipity_', 'dbPersistent' => 'false', 'dbCharset' => 'utf8mb4',
  'user' => $p['adminUser'], 'pass' => $p['adminPassword'], 'pass2' => $p['adminPassword'], 'realname' => $p['adminUser'], 'email' => $p['adminEmail'],
  'blogTitle' => $p['title'], 'blogDescription' => '', 'lang' => 'en', 'rewrite' => 'none',
  'serendipityPath' => $p['dir'] . '/', 'serendipityHTTPPath' => $base, 'baseURL' => rtrim($p['siteUrl'], '/') . '/', 'indexFile' => 'index.php',
];
$_COOKIE = [];
$_REQUEST = array_merge($_GET, $_POST);
ob_start();
require $p['dir'] . '/serendipity_admin.php';
$out = ob_get_clean();
if (!is_file($p['dir'] . '/serendipity_config_local.inc.php') || filesize($p['dir'] . '/serendipity_config_local.inc.php') === 0) {
  preg_match_all('/<span class="msg_error">(.*?)<\\/span>/s', $out, $found);
  $why = $found[1] ? implode(' · ', array_map('strip_tags', $found[1])) : substr(trim(preg_replace('/\\s+/', ' ', strip_tags($out))), -600);
  fwrite(STDERR, "Serendipity no completó la instalación: $why\\n"); exit(1);
}
chmod($p['dir'] . '/serendipity_config_local.inc.php', 0600);
echo "Serendipity instalado\\n";
`;

const GRAV_TITLE = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
$file = $p['dir'] . '/user/config/site.yaml';
$yaml = is_file($file) ? file_get_contents($file) : '';
$line = 'title: ' . json_encode($p['title'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
$yaml = preg_match('/^title:.*$/m', $yaml) ? preg_replace_callback('/^title:.*$/m', fn() => $line, $yaml, 1) : $line . "\\n" . $yaml;
if (file_put_contents($file, $yaml) === false) { fwrite(STDERR, "No se pudo guardar el nombre del sitio\\n"); exit(1); }
`;

const WP_UPGRADE = `<?php
$p = json_decode(file_get_contents($argv[1]), true); unlink($argv[1]);
chdir($p['dir']);
define('WP_INSTALLING', true);
require $p['dir'] . '/wp-load.php';
require_once $p['dir'] . '/wp-admin/includes/upgrade.php';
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
      'ProtectSystem=strict', ...homeDirectives(ctx.siteDir(run.slug), false), 'PrivateTmp=true', 'NoNewPrivileges=true',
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

const WP_MARKER = { page: '', test: /wp-(content|includes|json)/ };
const MARKERS: Record<AppId, { page: string; test: RegExp }> = {
  wordpress: WP_MARKER,
  classicpress: WP_MARKER,
  woocommerce: WP_MARKER,
  drupal: { page: '', test: /Drupal|sites\/default\/files|core\/themes\// },
  prestashop: { page: '', test: /prestashop/i },
  opencart: { page: '', test: /route=|catalog\/view\// },
  grav: { page: '', test: /Grav|user\/themes\// },
  serendipity: { page: '', test: /Serendipity|serendipity_/i },
  backdrop: { page: '', test: /Backdrop|core\/themes\// },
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
  classicpress: ['wp-content', 'wp-config.php'],
  // De WooCommerce se vigila solo la carpeta de la extensión, entera.
  woocommerce: [],
  drupal: ['sites', 'modules', 'themes', 'profiles'],
  prestashop: ['app/config', 'config', 'download', 'img', 'mails', 'modules', 'themes', 'translations', 'upload', 'var'],
  opencart: ['config.php', 'admin/config.php', 'image', 'system/storage', 'extension'],
  grav: ['user', 'cache', 'logs', 'tmp', 'backup', 'images', 'assets', '.htaccess', 'robots.txt'],
  serendipity: ['serendipity_config_local.inc.php', 'archives', 'uploads', 'templates_c', 'plugins', '.htaccess'],
  backdrop: ['settings.php', 'files', 'modules', 'themes', 'layouts', 'sites'],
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
/** Parte de la instalación que sustituye una actualización. */
const root = (app: AppId, dir: string) => (app === 'woocommerce' ? `${dir}/${WOO_PLUGIN}` : dir);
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
  /** null = la aplicación no usa base de datos. */
  db: { name: string; username: string; password: string } | null;
  /** Nombre de la carpeta de administración de PrestaShop. */
  adminDir: string | null;
  account: AccountLimits | null;
}

async function freeSpaceMb(dir: string): Promise<number> {
  const s = await fs.statfs(dir);
  return Math.floor((s.bavail * s.bsize) / 1048576);
}

/** Ejecuta el instalador propio de cada aplicación, siempre como el usuario del sitio. */
async function runInstaller(ctx: Ctx, run: PhpRun, p: InstallParams, dest: string): Promise<void> {
  const siteDir = ctx.siteDir(p.slug);
  const dir = path.join(siteDir, dest);
  const url = new URL(p.siteUrl);
  const db = p.db!;
  const secrets = [p.adminPassword, ...(p.db ? [p.db.password] : [])];
  const label = `Ejecutando el instalador de ${APPS[p.app].name}`;
  const site = { dir, db: p.db, title: p.title, siteUrl: p.siteUrl, adminUser: p.adminUser, adminPassword: p.adminPassword, adminEmail: p.adminEmail };
  const protect = (file: string) => asSite(ctx, p.slug, { op: 'chmod', path: `${dest}/${file}`, mode: '600' });

  switch (p.app) {
    case 'wordpress':
    case 'classicpress':
    case 'woocommerce':
      await runPhp(ctx, run, WP_INSTALL, site, label, secrets);
      if (p.app === 'woocommerce') await runPhp(ctx, run, WOO_ACTIVATE, { dir }, 'Activando WooCommerce', secrets);
      return;
    case 'joomla':
      await cli(ctx, run, path.join(dir, 'installation'), path.join(dir, 'installation/joomla.php'), [
        'install', `--site-name=${p.title}`, `--admin-user=${p.adminUser}`, `--admin-username=${p.adminUser}`, `--admin-password=${p.adminPassword}`,
        `--admin-email=${p.adminEmail}`, '--db-type=mysqli', '--db-host=localhost', `--db-user=${db.username}`, `--db-pass=${db.password}`,
        `--db-name=${db.name}`, `--db-prefix=j${randomBytes(3).toString('hex')}_`, '--db-encryption=0', '--no-interaction',
      ], label, secrets);
      if (!(await exists(path.join(dir, 'configuration.php')))) throw new AgentError('APP_INSTALL', 'El instalador de Joomla terminó sin crear la configuración');
      await asSite(ctx, p.slug, { op: 'remove', path: `${dest}/installation` }).catch(() => {});
      await protect('configuration.php');
      return;
    case 'drupal':
      await runPhp(ctx, run, DRUPAL_INSTALL, site, label, secrets);
      return;
    case 'serendipity':
      await runPhp(ctx, run, SERENDIPITY_INSTALL, site, label, secrets);
      return;
    case 'backdrop': {
      // Los argumentos van separados del nombre: su guion corta en «=» los de la forma --clave=valor.
      const dbUrl = `mysql://${encodeURIComponent(db.username)}:${encodeURIComponent(db.password)}@localhost/${db.name}`;
      await cli(ctx, run, dir, path.join(dir, 'core/scripts/install.sh'), [
        '--root', dir, '--db-url', dbUrl, '--account-name', p.adminUser, '--account-pass', p.adminPassword,
        '--account-mail', p.adminEmail, '--site-mail', p.adminEmail, '--site-name', p.title, '--url', p.siteUrl,
      ], label, [...secrets, encodeURIComponent(db.password)]);
      await protect('settings.php');
      return;
    }
    case 'prestashop': {
      const base = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
      await cli(ctx, run, path.join(dir, 'install'), path.join(dir, 'install/index_cli.php'), [
        `--domain=${url.host}`, `--base_uri=${base}`, '--db_server=localhost', `--db_name=${db.name}`, `--db_user=${db.username}`, `--db_password=${db.password}`,
        `--prefix=ps${randomBytes(2).toString('hex')}_`, '--db_clear=0', `--name=${p.title}`, `--email=${p.adminEmail}`, `--password=${p.adminPassword}`,
        `--firstname=${p.adminUser.replace(/[^A-Za-z]/g, '') || 'Admin'}`, '--lastname=Admin', `--ssl=${url.protocol === 'https:' ? 1 : 0}`,
        '--language=en', '--country=us', '--newsletter=0',
      ], label, secrets);
      if (!(await exists(path.join(dir, 'app/config/parameters.php')))) throw new AgentError('APP_INSTALL', 'El instalador de PrestaShop terminó sin crear la configuración');
      // PrestaShop exige retirar el instalador y cambiar el nombre de la carpeta de administración.
      await asSite(ctx, p.slug, { op: 'remove', path: `${dest}/install` }).catch(() => {});
      await runPhp(ctx, run, PRESTASHOP_ADMIN, { dir, adminDir: p.adminDir }, 'Protegiendo la carpeta de administración');
      await protect('app/config/parameters.php');
      return;
    }
    case 'opencart':
      await runPhp(ctx, run, OPENCART_PREPARE, { dir }, 'Preparando la configuración de OpenCart');
      await cli(ctx, run, path.join(dir, 'install'), path.join(dir, 'install/cli_install.php'), [
        'install', '--username', p.adminUser, '--password', p.adminPassword, '--email', p.adminEmail, '--http_server', `${p.siteUrl.replace(/\/$/, '')}/`,
        '--db_driver', 'mysqli', '--db_hostname', 'localhost', '--db_username', db.username, '--db_password', db.password, '--db_database', db.name,
        '--db_port', '3306', '--db_prefix', 'oc_',
      ], label, secrets);
      await asSite(ctx, p.slug, { op: 'remove', path: `${dest}/install` });
      return;
    case 'grav':
      await cli(ctx, run, dir, path.join(dir, 'bin/plugin'), [
        'login', 'new-user', `--user=${p.adminUser.toLowerCase()}`, `--password=${p.adminPassword}`, `--email=${p.adminEmail}`,
        '--permissions=b', `--fullname=${p.adminUser}`, '--title=Administrator', '--state=enabled', '--language=en', '--no-interaction',
      ], 'Creando el usuario administrador de Grav', secrets);
      if (!(await exists(path.join(dir, `user/accounts/${p.adminUser.toLowerCase()}.yaml`)))) throw new AgentError('APP_INSTALL', 'Grav no creó el usuario administrador');
      await runPhp(ctx, run, GRAV_TITLE, { dir, title: p.title }, 'Guardando el nombre del sitio');
      return;
    case 'nextcloud': {
      const data = nextcloudData(p.id);
      const occ = path.join(dir, 'occ');
      await cli(ctx, run, dir, occ, [
        'maintenance:install', '--no-interaction', '--database=mysql', `--database-name=${db.name}`, `--database-user=${db.username}`,
        `--database-pass=${db.password}`, `--admin-user=${p.adminUser}`, `--admin-pass=${p.adminPassword}`, `--admin-email=${p.adminEmail}`,
        `--data-dir=${path.join(siteDir, data)}`,
      ], label, secrets);
      await cli(ctx, run, dir, occ, ['config:system:set', 'trusted_domains', '0', `--value=${url.host}`], 'Configurando el dominio de confianza');
      await cli(ctx, run, dir, occ, ['config:system:set', 'overwrite.cli.url', `--value=${p.siteUrl}`], 'Configurando la dirección pública');
      await protect('config/config.php');
    }
  }
}

export async function install(ctx: Ctx, p: InstallParams) {
  const def = APPS[p.app];
  const dest = rel(p.docRoot, p.path);
  const siteDir = ctx.siteDir(p.slug);
  if (ctx.exec.isSandbox) return { installed: p.app, version: p.version, dryRun: true };
  if (def.database && !p.db) throw new AgentError('APP_INSTALL', `${def.name} necesita una base de datos`);
  if (p.app === 'prestashop' && !p.adminDir) throw new AgentError('APP_INSTALL', 'Falta el nombre de la carpeta de administración');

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
    const source = await fetchInto(ctx, p.slug, p.app, p.version, stage);
    const tree = await hashTree(ctx, p.slug, root(p.app, source), p.app);
    if (state.placeholder) await asSite(ctx, p.slug, { op: 'remove', path: `${dest}/index.html` });
    ctx.operation?.emit('Copiando los archivos a la carpeta del sitio', { stage: 'installing' });
    await asSite(ctx, p.slug, { op: 'deploy', from: source, path: dest, overwrite: false, skip: [] });
    deployed = true;
    await saveManifest(ctx, p.id, { app: p.app, version: p.version, files: tree.files });

    await asSite(ctx, p.slug, { op: 'stage', path: work });
    await runInstaller(ctx, { slug: p.slug, phpVersion: p.phpVersion, account: p.account, work }, p, dest);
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

const match = (file: string, re: RegExp) => ({ file, read: (s: string) => re.exec(s)?.[1] ?? null });
const VERSION_FILES: Record<AppId, { file: string; read: (s: string) => string | null }> = {
  wordpress: match('wp-includes/version.php', /\$wp_version\s*=\s*'([\d.]+)'/),
  classicpress: match('wp-includes/version.php', /\$cp_version\s*=\s*'([\d.]+)'/),
  woocommerce: match(`${WOO_PLUGIN}/woocommerce.php`, /\*\s*Version:\s*([\d.]+)/),
  drupal: match('core/lib/Drupal.php', /const VERSION = '([\d.]+)'/),
  prestashop: match('src/Core/Version.php', /const VERSION = '([\d.]+)'/),
  opencart: match('index.php', /define\('VERSION',\s*'([\d.]+)'\)/),
  grav: match('system/defines.php', /define\(['"]GRAV_VERSION['"],\s*['"]([\d.]+)['"]\)/),
  serendipity: match('serendipity_config.inc.php', /\$serendipity\['version'\]\s*=\s*'([\d.]+)'/),
  backdrop: match('core/includes/bootstrap.inc', /define\('BACKDROP_VERSION',\s*'([\d.]+)'\)/),
  joomla: {
    file: 'libraries/src/Version.php',
    read: (s) => {
      const n = ['MAJOR', 'MINOR', 'PATCH'].map((k) => new RegExp(`${k}_VERSION\\s*=\\s*(\\d+)`).exec(s)?.[1]);
      return n.every(Boolean) ? n.join('.') : null;
    },
  },
  nextcloud: match('version.php', /\$OC_VersionString\s*=\s*'([\d.]+)'/),
};

async function modifiedFiles(ctx: Ctx, p: { id: string; slug: string; docRoot: string; path: string; app: AppId }): Promise<{ manifest: Manifest | null; modified: string[] }> {
  const raw = await readIfExists(manifestFile(ctx, p.id));
  if (!raw) return { manifest: null, modified: [] };
  const manifest = JSON.parse(raw) as Manifest;
  const now = (await hashTree(ctx, p.slug, root(p.app, rel(p.docRoot, p.path)), p.app)).files;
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
  p: { id: string; slug: string; docRoot: string; path: string; app: AppId; version: string; phpVersion: string; account: AccountLimits | null; overwriteModified: boolean; siteUrl: string },
) {
  const def = APPS[p.app];
  const dest = rel(p.docRoot, p.path);
  if (ctx.exec.isSandbox) return { updated: p.app, version: p.version, dryRun: true };
  if (!def.updatable) throw new AgentError('APP_UPDATE', `${def.name} se actualiza con su propio método, no desde el panel`);
  if ((await freeSpaceMb(ctx.siteDir(p.slug))) < def.diskMb * 1.5) throw new AgentError('NO_SPACE', `No hay espacio suficiente para actualizar (se necesitan unos ${Math.round(def.diskMb * 1.5)} MB libres)`);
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
    const source = await fetchInto(ctx, p.slug, p.app, p.version, stage, true);
    const fresh = await hashTree(ctx, p.slug, source, p.app);
    await asSite(ctx, p.slug, { op: 'stage', path: work });
    if (p.app === 'nextcloud') await cli(ctx, run, dir, path.join(dir, 'occ'), ['maintenance:mode', '--on'], 'Activando el modo de mantenimiento');
    // Se retiran los archivos de la versión anterior que ya no existen en la nueva.
    const raw = await readIfExists(manifestFile(ctx, p.id));
    const old = raw ? (JSON.parse(raw) as Manifest).files : {};
    ctx.operation?.emit('Sustituyendo los archivos de la aplicación', { stage: 'installing' });
    for (const file of Object.keys(old)) {
      if (!(file in fresh.files)) await asSite(ctx, p.slug, { op: 'remove', path: `${root(p.app, dest)}/${file}` }).catch(() => {});
    }
    await asSite(ctx, p.slug, { op: 'deploy', from: source, path: root(p.app, dest), overwrite: true, skip: MUTABLE[p.app] });
    if (p.app === 'wordpress' || p.app === 'classicpress' || p.app === 'woocommerce') await runPhp(ctx, run, WP_UPGRADE, { dir }, 'Actualizando la base de datos');
    else if (p.app === 'grav') await cli(ctx, run, dir, path.join(dir, 'bin/grav'), ['clear-cache'], 'Limpiando la caché de Grav');
    else if (p.app === 'joomla') {
      await asSite(ctx, p.slug, { op: 'remove', path: `${dest}/installation` }).catch(() => {});
      await cli(ctx, run, path.join(dir, 'cli'), path.join(dir, 'cli/joomla.php'), ['maintenance:database', '--fix', '--no-interaction'], 'Actualizando la base de datos de Joomla');
    } else {
      await cli(ctx, run, dir, path.join(dir, 'occ'), ['upgrade', '--no-interaction'], 'Actualizando Nextcloud');
      await cli(ctx, run, dir, path.join(dir, 'occ'), ['maintenance:mode', '--off'], 'Desactivando el modo de mantenimiento');
    }
    await saveManifest(ctx, p.id, { app: p.app, version: p.version, files: fresh.files });
    await verifyHttp(ctx, p.app, p.siteUrl);
    return { updated: p.app, version: p.version, dryRun: false };
  } finally {
    await asSite(ctx, p.slug, { op: 'remove', path: work }).catch(() => {});
    await asSite(ctx, p.slug, { op: 'remove', path: stage }).catch(() => {});
  }
}
