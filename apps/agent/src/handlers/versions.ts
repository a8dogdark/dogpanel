import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DOTNET_VERSIONS, NODE_VERSIONS, type DotnetVersion } from '@dogpanel/shared';
import { AgentError, RUNTIME_PATH, type Ctx } from '../context.js';
import { hasBinary } from '../exec.js';
import { exists } from '../fsutil.js';
import { detectPhpVersions } from '../platform.js';
import { runDnf } from '../transient.js';
import { components } from './dnsmail.js';

/** Versiones de Node.js y PHP instaladas en paralelo. Solo se anuncian las que existen de verdad. */

const NODE_ROOT = process.env.DOGPANEL_NODE_ROOT ?? '/opt/dogpanel/runtimes';
const PHP_DEFAULT_EXT = ['cli', 'fpm', 'curl', 'mbstring', 'xml', 'zip', 'gd', 'intl', 'mysql', 'pgsql', 'sqlite3', 'bcmath', 'opcache'];

export async function nodeVersions(): Promise<string[]> {
  const out: string[] = [];
  for (const v of NODE_VERSIONS) if (await exists(path.join(NODE_ROOT, `node-${v}`, 'bin', 'node'))) out.push(v);
  return out;
}

export interface DotnetInstall {
  sdk: string | null;
  runtime: string | null;
  aspnet: string | null;
}

/**
 * Lo que informa el propio .NET ("--list-sdks" y "--list-runtimes"), por versión administrada.
 * Las responde el lanzador nativo: no arrancan el entorno gestionado ni escriben en HOME.
 */
export function parseDotnetList(sdks: string, runtimes: string): Record<DotnetVersion, DotnetInstall> {
  const last = (text: string, prefix: string, major: string) =>
    [...text.matchAll(new RegExp(`^${prefix}(${major}\\.\\d+\\.\\S+) \\[`, 'gm'))].map((m) => m[1]!).at(-1) ?? null;
  return Object.fromEntries(
    DOTNET_VERSIONS.map((v) => [v, {
      sdk: last(sdks, '', v),
      runtime: last(runtimes, 'Microsoft\\.NETCore\\.App ', v),
      aspnet: last(runtimes, 'Microsoft\\.AspNetCore\\.App ', v),
    }]),
  ) as Record<DotnetVersion, DotnetInstall>;
}

/** Versiones que pueden ejecutar una aplicación ASP.NET. */
export async function dotnetVersions(ctx: Ctx): Promise<string[]> {
  if (!hasBinary('dotnet')) return [];
  const r = await ctx.exec.run('dotnet', ['--list-runtimes'], { allowFailure: true, timeoutMs: 10_000 });
  const found = parseDotnetList('', r.stdout);
  return DOTNET_VERSIONS.filter((v) => found[v].aspnet);
}

/** PATH de una aplicación: primero la versión de Node.js elegida para ella. */
export async function runtimePath(nodeVersion: string | null | undefined): Promise<string> {
  if (!nodeVersion) return RUNTIME_PATH;
  if (!(await nodeVersions()).includes(nodeVersion)) {
    throw new AgentError('NODE_NOT_INSTALLED', `Node.js ${nodeVersion} no está instalado en el servidor`);
  }
  return `${path.join(NODE_ROOT, `node-${nodeVersion}`, 'bin')}:${RUNTIME_PATH}`;
}

export async function status(ctx: Ctx) {
  const python = hasBinary('python3') ? (await ctx.exec.run('python3', ['--version'], { allowFailure: true })).stdout.trim().replace('Python ', '') : null;
  const apache = await exists(ctx.platform.family === 'rhel' ? '/usr/sbin/httpd' : '/usr/sbin/apache2');
  return {
    node: { system: process.versions.node, installed: await nodeVersions() },
    php: await detectPhpVersions(ctx.platform),
    dotnet: await dotnetVersions(ctx),
    python: python || null,
    apache,
    components: await components(ctx),
    memoryMb: Math.round(os.totalmem() / 1024 / 1024),
    arch: os.arch(),
  };
}

/** Descarga Node.js oficial de nodejs.org y verifica su SHA-256 antes de instalarlo. */
export async function nodeInstall(ctx: Ctx, p: { version: string }) {
  const arch = ({ x64: 'x64', arm64: 'arm64', arm: 'armv7l' } as Record<string, string>)[os.arch()];
  if (!arch || (arch === 'armv7l' && p.version === '24')) throw new AgentError('UNSUPPORTED', `Node.js ${p.version} no se publica para esta arquitectura`);
  const base = `https://nodejs.org/dist/latest-v${p.version}.x`;
  const curl = (args: string[], timeoutMs: number) => ctx.exec.run('curl', ['-fsSL', '--proto', '=https', ...args], { mutating: true, timeoutMs });
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-node-'));
  try {
    const sums = await curl(['--max-time', '60', `${base}/SHASUMS256.txt`], 70_000);
    if (sums.dryRun) return { installed: p.version, dryRun: true };
    const line = sums.stdout.split('\n').find((l) => new RegExp(`  node-v${p.version}\\.[0-9.]+-linux-${arch}\\.tar\\.gz$`).test(l));
    if (!line) throw new AgentError('DOWNLOAD', 'nodejs.org no publica esa versión para esta arquitectura');
    const [sum, name] = line.split(/\s+/) as [string, string];
    const tarball = path.join(work, name);
    await curl(['--max-time', '600', '-o', tarball, `${base}/${name}`], 620_000);
    if (createHash('sha256').update(await fs.readFile(tarball)).digest('hex') !== sum) {
      throw new AgentError('CHECKSUM', 'La suma de verificación de Node.js no coincide; descarga descartada');
    }
    const dest = path.join(NODE_ROOT, `node-${p.version}`);
    await fs.mkdir(dest, { recursive: true, mode: 0o755 });
    await ctx.exec.run('tar', ['-xzf', tarball, '-C', dest, '--strip-components=1', '--no-same-owner'], { mutating: true, timeoutMs: 300_000 });
    await fs.chmod(NODE_ROOT, 0o755);
    await fs.chmod(dest, 0o755);
    if (hasBinary('restorecon')) await ctx.exec.run('restorecon', ['-R', NODE_ROOT], { mutating: true, allowFailure: true });
    return { installed: p.version, dryRun: false };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

/**
 * Añade otra versión de PHP (o extensiones) desde el repositorio habitual de cada familia:
 * Remi en AlmaLinux, Ondřej Surý en Debian/Raspberry Pi OS y su PPA en Ubuntu.
 */
export async function phpInstall(ctx: Ctx, p: { version: string; extensions: string[] }) {
  const { osId, osVersion, family } = ctx.platform;
  const exts = [...new Set([...PHP_DEFAULT_EXT, ...p.extensions])];
  const env = { DEBIAN_FRONTEND: 'noninteractive' };
  const run = (bin: string, args: string[], timeoutMs = 1_800_000) => ctx.exec.run(bin, args, { mutating: true, env, timeoutMs });

  if (family === 'rhel') {
    if (osId !== 'almalinux') throw new AgentError('UNSUPPORTED', 'La instalación de versiones adicionales solo está preparada para AlmaLinux');
    const major = osVersion.split('.')[0]!;
    const tag = `php${p.version.replace('.', '')}`;
    const map: Record<string, string> = { mysql: 'mysqlnd', sqlite3: 'pdo', curl: 'common', zip: 'pecl-zip', imagick: 'pecl-imagick-im7', redis: 'pecl-redis6', apcu: 'pecl-apcu' };
    const pkgs = [...new Set(exts.map((e) => `${tag}-php-${map[e] ?? e}`))];
    const dnf = (args: string[]) => runDnf(ctx, args, { timeoutMs: 1_800_000 });
    const broken = await brokenPhpPackages(ctx, tag);
    if (!(await exists('/etc/yum.repos.d/remi.repo'))) {
      await dnf(['install', '-y', '-q', `https://rpms.remirepo.net/enterprise/remi-release-${major}.rpm`]);
    }
    // --setopt=strict=0: una extensión no publicada para esta versión no impide instalar el resto.
    await dnf(['install', '-y', '-q', '--setopt=strict=0', ...pkgs, `${tag}-php-fpm`, `${tag}-php-cli`]);
    // Reinstalar repite los scripts que fallaron y arrastra las dependencias que quedaron sin instalar.
    if (broken.length) await dnf(['reinstall', '-y', '-q', ...broken]);
  } else {
    if (osId === 'ubuntu') {
      if (!hasBinary('add-apt-repository')) await run('apt-get', ['install', '-y', '-q', 'software-properties-common']);
      // El agente tiene /root en solo lectura (ProtectHome) y add-apt-repository escribe su caché
      // en HOME: se le da uno temporal, dentro del /tmp privado del agente.
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-ppa-'));
      try {
        await ctx.exec.run('add-apt-repository', ['-y', 'ppa:ondrej/php'], { mutating: true, env: { ...env, HOME: home }, timeoutMs: 600_000 });
      } finally {
        await fs.rm(home, { recursive: true, force: true });
      }
    } else {
      await addSuryRepo(ctx);
    }
    await run('apt-get', ['update', '-q']);
    const pkgs = exts
      .filter((e) => !(e === 'opcache' && Number(p.version) >= 8.5))
      .map((e) => `php${p.version}-${e}`);
    await run('apt-get', ['install', '-y', '-q', '--no-install-recommends', ...pkgs]);
  }
  // El PHP-FPM general del paquete no se usa (cada sitio arranca el suyo): se apaga para ahorrar memoria.
  const service = family === 'rhel' ? `php${p.version.replace('.', '')}-php-fpm` : `php${p.version}-fpm`;
  await ctx.exec.run('systemctl', ['disable', '--now', `${service}.service`], { mutating: true, allowFailure: true });
  return { installed: p.version, versions: await detectPhpVersions(ctx.platform), dryRun: ctx.exec.isSandbox };
}

/**
 * Paquetes de una instalación anterior cuyos scripts no llegaron a ejecutarse (versiones de
 * DOGPANEL que lanzaban dnf dentro del agente): se reconoce porque falta el usuario "apache",
 * que crea httpd-filesystem. No es Apache: es una dependencia obligatoria de php-fpm.
 */
async function brokenPhpPackages(ctx: Ctx, tag: string): Promise<string[]> {
  if (ctx.exec.isSandbox) return [];
  const installed = await ctx.exec.run('rpm', ['-qa', '--qf', '%{NAME}\\n', `${tag}-*`, 'environment-modules', 'fontconfig'], { allowFailure: true });
  const names = installed.stdout.split('\n').filter(Boolean);
  if (!names.includes(`${tag}-php-fpm`)) return [];
  const apache = await ctx.exec.run('getent', ['passwd', 'apache'], { allowFailure: true });
  return apache.code === 0 ? [] : names;
}

async function addSuryRepo(ctx: Ctx): Promise<void> {
  const release = /^VERSION_CODENAME=(\S+)/m.exec(await fs.readFile('/etc/os-release', 'utf8').catch(() => ''))?.[1];
  if (!release || !/^[a-z]+$/.test(release)) throw new AgentError('UNSUPPORTED', 'No se reconoce la versión de Debian');
  const key = '/usr/share/keyrings/deb.sury.org-php.gpg';
  if (!(await exists(key))) {
    await ctx.exec.run('curl', ['-fsSL', '--proto', '=https', '--max-time', '60', '-o', ctx.sys(key), 'https://packages.sury.org/php/apt.gpg'], { mutating: true });
  }
  if (!ctx.exec.isSandbox) {
    await fs.writeFile('/etc/apt/sources.list.d/dogpanel-php.list', `deb [signed-by=${key}] https://packages.sury.org/php/ ${release} main\n`, { mode: 0o644 });
  }
}
