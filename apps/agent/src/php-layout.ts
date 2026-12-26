import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AgentError, type Ctx } from './context.js';
import { phpBinaries } from './platform.js';

/** Dónde está cada cosa de una versión de PHP instalada, según la distribución. */
export interface PhpLayout {
  version: string;
  fpm: string;
  cli: string;
  /** Carpeta de .ini que cargan las extensiones. */
  scanDir: string;
  /** Prefijo de sus paquetes: "php8.5-", "php-" o "php83-php-". */
  packagePrefix: string;
  remi: boolean;
}

export function layoutFor(family: string, version: string, fpm: string): PhpLayout {
  if (family !== 'rhel') {
    return { version, fpm, cli: `/usr/bin/php${version}`, scanDir: `/etc/php/${version}/fpm/conf.d`, packagePrefix: `php${version}-`, remi: false };
  }
  const tag = `php${version.replace('.', '')}`;
  return fpm.startsWith('/opt/remi/')
    ? { version, fpm, cli: `/opt/remi/${tag}/root/usr/bin/php`, scanDir: `/etc/opt/remi/${tag}/php.d`, packagePrefix: `${tag}-php-`, remi: true }
    : { version, fpm, cli: '/usr/bin/php', scanDir: '/etc/php.d', packagePrefix: 'php-', remi: false };
}

export async function phpLayout(ctx: Ctx, version: string): Promise<PhpLayout> {
  const found = (await phpBinaries(ctx.platform)).find((p) => p.version === version);
  if (!found) throw new AgentError('PHP_NOT_INSTALLED', `PHP ${version} no está instalado en el servidor`);
  return layoutFor(ctx.platform.family, version, found.binary);
}

export interface IniFile {
  file: string;
  modules: Array<{ name: string; zend: boolean }>;
}

const EXTENSION_LINE = /^\s*(zend_)?extension\s*=\s*["']?([^"';\s]+)/gm;

export const moduleName = (raw: string): string => {
  const base = path.basename(raw).replace(/\.so$/, '').replace(/^php_/, '');
  return (base === 'Zend OPcache' ? 'opcache' : base).toLowerCase();
};

export async function readScanDir(dir: string): Promise<IniFile[]> {
  const out: IniFile[] = [];
  for (const name of (await fs.readdir(dir).catch(() => [] as string[])).sort()) {
    if (!name.endsWith('.ini')) continue;
    const file = path.join(dir, name);
    const text = await fs.readFile(file, 'utf8').catch(() => '');
    out.push({ file, modules: [...text.matchAll(EXTENSION_LINE)].map((m) => ({ name: moduleName(m[2]!), zend: Boolean(m[1]) })) });
  }
  return out;
}
