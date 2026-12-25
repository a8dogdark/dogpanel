import { execFile } from 'node:child_process';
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
  };
}

/** PHP-FPM instalados (8.0 o superior), de menor a mayor versión. */
export async function phpBinaries(p: Platform): Promise<Array<{ version: string; binary: string }>> {
  const out: Array<{ version: string; binary: string }> = [];
  const add = async (version: string, binary: string) => {
    if (Number(version) < 8 || out.some((x) => x.version === version)) return;
    if (await fs.stat(binary).then(() => true).catch(() => false)) out.push({ version, binary });
  };
  if (p.family === 'rhel') {
    // Remi: versiones en paralelo bajo /opt/remi.
    for (const d of await fs.readdir('/opt/remi').catch(() => [] as string[])) {
      const m = /^php(\d)(\d)$/.exec(d);
      if (m) await add(`${m[1]}.${m[2]}`, `/opt/remi/${d}/root/usr/sbin/php-fpm`);
    }
    if (hasBinary('php')) {
      const r = await execVersion('/usr/bin/php');
      if (r) await add(r, '/usr/sbin/php-fpm');
    }
  } else {
    for (const v of await fs.readdir('/etc/php').catch(() => [] as string[])) {
      if (/^\d\.\d$/.test(v)) await add(v, `/usr/sbin/php-fpm${v}`);
    }
  }
  return out.sort((a, b) => a.version.localeCompare(b.version));
}

function execVersion(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, ['-n', '-r', 'echo PHP_MAJOR_VERSION.".".PHP_MINOR_VERSION;'], { timeout: 10_000 }, (err, stdout) =>
      resolve(!err && /^\d\.\d$/.test(stdout) ? stdout : null),
    );
  });
}

export async function detectPhpVersions(p: Platform): Promise<string[]> {
  return (await phpBinaries(p)).map((x) => x.version);
}
