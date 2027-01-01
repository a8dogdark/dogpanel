import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCtx } from '../../apps/agent/src/context';
import { Executor } from '../../apps/agent/src/exec';
import { configure, enforce, processStart, sftpUserOf, type GuardDeps } from '../../apps/agent/src/sftp-guard';

let base: string;
let ctx: ReturnType<typeof createCtx>;
const ID = '11111111-1111-4111-8111-111111111111';

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-sftp-'));
  await fs.mkdir(path.join(base, 'sites/web/public_html'), { recursive: true });
  ctx = createCtx({ mode: 'sandbox', sitesRoot: path.join(base, 'sites'), homesRoot: path.join(base, 'home'), stateDir: path.join(base, 'state'), sandboxDir: base } as never, new Executor(true), {} as never);
  await configure(ctx, { accounts: [{ id: ID, quotaBytes: 1000, slugs: ['web'], users: ['ana_ftp'] }] });
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

function deps(used: number, writing: string[] = []) {
  const log = { limits: [] as number[], killed: [] as number[] };
  const d: GuardDeps = {
    sessions: async () => [
      { pid: 10, user: 'ana_ftp', startedAt: Date.now() - 5000 },
      { pid: 11, user: 'otro', startedAt: Date.now() },
    ],
    usage: async () => used,
    limit: async (_c, _pid, bytes) => void log.limits.push(bytes),
    freeze: () => {},
    resume: () => {},
    kill: (pid) => void log.killed.push(pid),
    writing: async () => writing,
  };
  return { d, log };
}

describe('cuota durante las sesiones SFTP', () => {
  it('reconoce las sesiones de sshd y ninguna otra', () => {
    expect(sftpUserOf('sshd: ana_ftp@internal-sftp\0\0')).toBe('ana_ftp');
    expect(sftpUserOf('sshd-session: ana_ftp@internal-sftp')).toBe('ana_ftp');
    expect(sftpUserOf('sshd: root@pts/0')).toBeNull();
    expect(sftpUserOf('bash -c sshd: x@internal-sftp')).toBeNull();
  });

  it('calcula cuándo arrancó la sesión', () => {
    const stat = '10 (sshd: a) (b)) S ' + Array.from({ length: 18 }, () => '0').join(' ') + ' 12345 0';
    expect(processStart(stat, 'cpu 1\nbtime 1000\n')).toBe(1_000_000 + 123_450);
    expect(processStart('', '')).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('limita el tamaño de archivo al espacio libre, solo en las sesiones de la cuenta', async () => {
    const { d, log } = deps(700);
    expect(await enforce(ctx, d)).toEqual([]);
    expect(log).toEqual({ limits: [300], killed: [] });
  });

  it('no descuenta dos veces el archivo que se está subiendo', async () => {
    const growing = path.join(base, 'sites/web/public_html/subiendo.bin');
    await fs.writeFile(growing, 'x'.repeat(600));
    // 700 ocupados (600 son del archivo en curso): puede llegar hasta 900.
    const { d, log } = deps(700, [growing]);
    d.usage = async (_c, _slug, watch) => (watch?.set(growing, 600), 700);
    await enforce(ctx, d);
    expect(log.limits).toEqual([900]);
  });

  it('deja el tope preparado para el siguiente inicio de sesión, con un mínimo para sshd', async () => {
    const limits = () => fs.readFile(path.join(base, 'etc/security/limits.d/90-dogpanel-sftp.conf'), 'utf8');
    const { d } = deps(0);
    d.sessions = async () => [];
    await configure(ctx, { accounts: [{ id: ID, quotaBytes: 5 * 1024 * 1024, slugs: ['web'], users: ['ana_ftp'] }] });
    await enforce(ctx, d);
    expect(await limits()).toContain('ana_ftp - fsize 5120\n');
    await configure(ctx, { accounts: [{ id: ID, quotaBytes: 0, slugs: ['web'], users: ['ana_ftp'] }] });
    await enforce(ctx, d);
    expect(await limits()).toContain('ana_ftp - fsize 1024\n');
    await configure(ctx, { accounts: [] });
    expect(await limits()).not.toContain('ana_ftp');
  });

  it('al rebasar la cuota corta la sesión y borra solo lo que subía', async () => {
    const old = path.join(base, 'sites/web/public_html/anterior.txt');
    await fs.writeFile(old, 'x');
    await new Promise((r) => setTimeout(r, 30));
    const since = Date.now() + 10_000;
    const { d, log } = deps(1500, [old]);
    d.sessions = async () => [{ pid: 10, user: 'ana_ftp', startedAt: since }];
    expect(await enforce(ctx, d)).toEqual([ID]);
    expect(log.killed).toEqual([10]);
    // Existía antes de la sesión: se conserva.
    await expect(fs.stat(old)).resolves.toBeTruthy();
    const partial = path.join(base, 'sites/web/public_html/a-medias.bin');
    await fs.writeFile(partial, 'x');
    const again = deps(1500, [partial]);
    await enforce(ctx, again.d);
    await expect(fs.stat(partial)).rejects.toThrow();
  });

  it('borra lo subido aunque la sesión termine antes de la revisión', async () => {
    const done = path.join(base, 'sites/web/public_html/terminado.bin');
    await fs.writeFile(done, 'x');
    const first = deps(500, [done]);
    first.d.sessions = async () => [{ pid: 10, user: 'ana_ftp', startedAt: Date.now() - 5000 }];
    // La medición aún cabe y el archivo sigue abierto: queda pendiente.
    await enforce(ctx, first.d);
    const after = deps(1500);
    after.d.sessions = async () => [];
    expect(await enforce(ctx, after.d)).toEqual([ID]);
    await expect(fs.stat(done)).rejects.toThrow();
  });

  it('con la cuenta excedida deja borrar a quien no está escribiendo', async () => {
    const { d, log } = deps(1500);
    expect(await enforce(ctx, d)).toEqual([]);
    expect(log.killed).toEqual([]);
    expect(log.limits).toEqual([0]);
  });
});
