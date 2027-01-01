import { execFile, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';

/**
 * Ejecutor seguro de procesos.
 *
 * - Nunca usa una shell: siempre execFile/spawn con argv explícito.
 * - Solo puede ejecutar binarios de BINARY_ALLOWLIST, resueltos a ruta absoluta
 *   dentro de directorios del sistema (no se usa el PATH del entorno).
 * - Entorno mínimo y controlado (PATH fijo, LANG=C).
 * - En modo sandbox, los comandos marcados como `mutating` NO se ejecutan:
 *   se registran y se devuelve un resultado simulado identificado como dryRun.
 */

export const BINARY_ALLOWLIST = [
  'systemctl', 'journalctl', 'nginx', 'certbot', 'openssl',
  'useradd', 'userdel', 'usermod', 'groupadd', 'groupdel', 'chpasswd', 'id', 'getent', 'gpasswd',
  'chown', 'cp', 'semanage', 'tar', 'sha256sum', 'ss', 'df',
  'ufw', 'firewall-cmd', 'nft', 'iptables', 'fail2ban-client',
  'mariadb', 'mysql', 'mysqldump', 'mariadb-dump', 'psql', 'pg_dump', 'runuser',
  'php', 'php-fpm', 'node', 'dotnet', 'python3', 'sshd', 'apt-get', 'dpkg-query', 'dnf', 'rpm',
  'curl', 'postgresql-setup', 'named-checkconf', 'postfix', 'postconf', 'doveconf', 'apache2ctl', 'httpd', 'apache2', 'named', 'restorecon', 'systemd-run', 'setquota', 'prlimit', 'add-apt-repository', 'named-checkzone',
] as const;
export type Binary = (typeof BINARY_ALLOWLIST)[number];

const SYSTEM_DIRS = ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
const SAFE_PATH = SYSTEM_DIRS.join(':');

/** Resuelve un binario permitido (o una variante como php8.3 / php-fpm8.3) a ruta absoluta. */
export function resolveBinary(name: string): string | null {
  const base = name.replace(/\d+(\.\d+)?$/, '');
  if (!(BINARY_ALLOWLIST as readonly string[]).includes(name) && !(BINARY_ALLOWLIST as readonly string[]).includes(base)) {
    throw new Error(`Binario no permitido: ${name}`);
  }
  if (!/^[a-z0-9._-]+$/.test(name)) throw new Error(`Nombre de binario inválido: ${name}`);
  // Sin caché, ni siquiera de los negativos: el panel instala y desinstala programas en marcha
  // y un "no existe" memorizado seguía mostrando "No instalado" hasta reiniciar el agente.
  return findOnPath(name);
}

/** Ruta de un programa del sistema (solo comprueba que exista; no autoriza ejecutarlo). */
export function findOnPath(name: string): string | null {
  for (const dir of SYSTEM_DIRS) {
    const p = path.join(dir, name);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      /* siguiente */
    }
  }
  return null;
}

export function hasBinary(name: string): boolean {
  try {
    return resolveBinary(name) !== null;
  } catch {
    return false;
  }
}

export interface ExecOptions {
  /** Modifica el sistema (en sandbox no se ejecuta). */
  mutating?: boolean;
  stdin?: string | Buffer;
  timeoutMs?: number;
  cwd?: string;
  env?: Record<string, string>;
  /** No lanzar excepción si el código de salida != 0. */
  allowFailure?: boolean;
  maxBuffer?: number;
  /** Solo runToStream: tamaño máximo de la salida. */
  maxBytes?: number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  dryRun: boolean;
}

export class ExecError extends Error {
  constructor(
    message: string,
    public readonly result: ExecResult,
  ) {
    super(message);
  }
}

export type DryRunLogger = (cmd: string, args: readonly string[]) => void;

export class Executor {
  public readonly log: Array<{ ts: string; cmd: string; args: string[] }> = [];

  constructor(
    private readonly sandbox: boolean,
    private readonly onDryRun?: DryRunLogger,
  ) {}

  get isSandbox(): boolean {
    return this.sandbox;
  }

  async run(bin: string, args: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
    for (const a of args) {
      if (typeof a !== 'string' || a.includes('\0')) throw new Error('Argumento inválido');
    }
    if (this.sandbox && opts.mutating) {
      this.log.push({ ts: new Date().toISOString(), cmd: bin, args: [...args] });
      if (this.log.length > 500) this.log.shift();
      this.onDryRun?.(bin, args);
      return { code: 0, stdout: '', stderr: '', dryRun: true };
    }
    const abs = resolveBinary(bin);
    if (!abs) {
      const r = { code: 127, stdout: '', stderr: `${bin}: no instalado`, dryRun: false };
      if (opts.allowFailure) return r;
      throw new ExecError(`${bin} no está instalado`, r);
    }
    return new Promise((resolve, reject) => {
      const child = execFile(
        abs,
        args as string[],
        {
          cwd: opts.cwd ?? '/',
          env: { PATH: SAFE_PATH, LANG: 'C', LC_ALL: 'C', HOME: '/root', ...opts.env },
          timeout: opts.timeoutMs ?? 60_000,
          maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
          shell: false,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          const code = err ? (typeof (err as NodeJS.ErrnoException).code === 'number' ? Number((err as NodeJS.ErrnoException).code) : 1) : 0;
          const result: ExecResult = { code, stdout: String(stdout), stderr: String(stderr), dryRun: false };
          if (err && !opts.allowFailure) {
            const msg = (String(stderr).trim() || err.message).split('\n').slice(-5).join('\n');
            reject(new ExecError(`${bin} falló: ${msg}`, result));
            return;
          }
          resolve(result);
        },
      );
      if (opts.stdin !== undefined) {
        child.stdin?.end(opts.stdin);
      } else {
        child.stdin?.end();
      }
    });
  }

  /** Ejecuta un comando y vuelca su salida estándar a un stream (para dumps grandes). */
  async runToStream(bin: string, args: readonly string[], out: NodeJS.WritableStream, opts: ExecOptions = {}): Promise<ExecResult> {
    if (this.sandbox && opts.mutating) {
      this.log.push({ ts: new Date().toISOString(), cmd: bin, args: [...args] });
      out.end?.();
      return { code: 0, stdout: '', stderr: '', dryRun: true };
    }
    const abs = resolveBinary(bin);
    if (!abs) throw new ExecError(`${bin} no está instalado`, { code: 127, stdout: '', stderr: '', dryRun: false });
    return new Promise((resolve, reject) => {
      const child = spawn(abs, args as string[], {
        cwd: opts.cwd ?? '/',
        env: { PATH: SAFE_PATH, LANG: 'C', LC_ALL: 'C', HOME: '/root', ...opts.env },
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: opts.timeoutMs ?? 3_600_000,
      });
      let stderr = '';
      child.stderr.on('data', (d: Buffer) => {
        if (stderr.length < 64 * 1024) stderr += d.toString();
      });
      let written = 0;
      child.stdout.on('data', (d: Buffer) => {
        written += d.length;
        if (opts.maxBytes && written > opts.maxBytes) {
          stderr = 'la salida supera el tamaño máximo permitido';
          child.kill('SIGKILL');
        }
      });
      child.stdout.pipe(out);
      if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
      else child.stdin.end();
      child.on('error', reject);
      child.on('close', (code) => {
        const r = { code: code ?? 1, stdout: '', stderr, dryRun: false };
        if (code !== 0 && !opts.allowFailure) reject(new ExecError(`${bin} falló: ${stderr.trim().slice(-500)}`, r));
        else resolve(r);
      });
    });
  }
}
