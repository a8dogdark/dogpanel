import { promises as fs } from 'node:fs';
import os from 'node:os';
import { hasBinary } from './exec.js';

/** Detección de capacidades del sistema anfitrión. */
export interface Platform {
  osId: string;
  osLike: string[];
  osName: string;
  osVersion: string;
  prettyName: string;
  family: 'debian' | 'rhel' | 'unknown';
  packageManager: 'apt' | 'dnf' | 'unknown';
  systemd: boolean;
  webUser: string;
  sshService: string;
  cronService: string;
  authLog: string;
  phpFpm: {
    /** Directorio de pools para una versión (Debian: por versión; Fedora: único). */
    poolDir(version: string | null): string;
    socket(slug: string): string;
    service(version: string | null): string;
  };
}

async function readOsRelease(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const txt = await fs.readFile('/etc/os-release', 'utf8').catch(() => '');
  for (const line of txt.split('\n')) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim());
    if (m && m[1] && m[2] !== undefined) out[m[1]] = m[2].replace(/^"|"$/g, '');
  }
  return out;
}

export async function detectPlatform(): Promise<Platform> {
  const r = await readOsRelease();
  const id = (r.ID ?? 'unknown').toLowerCase();
  const like = (r.ID_LIKE ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const isDeb = id === 'debian' || id === 'ubuntu' || id === 'raspbian' || like.includes('debian') || like.includes('ubuntu');
  const isRhel = id === 'fedora' || like.includes('fedora') || like.includes('rhel');
  const family = isDeb ? 'debian' : isRhel ? 'rhel' : 'unknown';
  const systemd = await fs
    .stat('/run/systemd/system')
    .then((s) => s.isDirectory())
    .catch(() => false);

  return {
    osId: id,
    osLike: like,
    osName: r.NAME ?? os.type(),
    osVersion: r.VERSION_ID ?? '',
    prettyName: r.PRETTY_NAME ?? `${os.type()} ${os.release()}`,
    family,
    packageManager: hasBinary('apt-get') ? 'apt' : hasBinary('dnf') ? 'dnf' : 'unknown',
    systemd,
    webUser: family === 'rhel' ? 'nginx' : 'www-data',
    sshService: family === 'rhel' ? 'sshd' : 'ssh',
    cronService: family === 'rhel' ? 'crond' : 'cron',
    authLog: family === 'rhel' ? '/var/log/secure' : '/var/log/auth.log',
    phpFpm: {
      poolDir: (v) => (family === 'rhel' ? '/etc/php-fpm.d' : `/etc/php/${v ?? '8.3'}/fpm/pool.d`),
      socket: (slug) => (family === 'rhel' ? `/run/php-fpm/dogpanel-${slug}.sock` : `/run/php/dogpanel-${slug}.sock`),
      service: (v) => (family === 'rhel' ? 'php-fpm' : `php${v ?? '8.3'}-fpm`),
    },
  };
}

/** Versiones de PHP-FPM instaladas (Debian: /etc/php/X.Y/fpm; Fedora: única). */
export async function detectPhpVersions(p: Platform): Promise<string[]> {
  if (p.family === 'rhel') {
    return hasBinary('php-fpm') ? ['system'] : [];
  }
  const entries = await fs.readdir('/etc/php').catch(() => [] as string[]);
  const out: string[] = [];
  for (const v of entries) {
    if (!/^\d\.\d$/.test(v)) continue;
    if (await fs.stat(`/etc/php/${v}/fpm`).then(() => true).catch(() => false)) out.push(v);
  }
  return out.sort();
}
