/** Seguimiento de instalaciones: lectura de la salida real, registro, errores y turnos. */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCtx, type AgentConfig, type Ctx } from '../../apps/agent/src/context.js';
import type { ExecOptions, Executor } from '../../apps/agent/src/exec.js';
import { closeInterrupted, Operation, readEvents, sanitize, withPackageLock } from '../../apps/agent/src/operations.js';
import { failedPackage, parseLine } from '../../apps/agent/src/output.js';
import { detectPlatform, type Platform } from '../../apps/agent/src/platform.js';
import { tracked } from '../../apps/agent/src/tracking.js';

const ID = () => crypto.randomUUID();
let dir: string;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-ops-'));
});
afterAll(() => fs.rm(dir, { recursive: true, force: true }));

describe('lectura de la salida de APT, DNF e instalador', () => {
  it('APT da etapa y porcentaje reales', () => {
    expect(parseLine('dlstatus:1:23.4567:Retrieving file 1 of 4')).toMatchObject({ stage: 'downloading', percent: 23, message: 'Retrieving file 1 of 4' });
    expect(parseLine('pmstatus:mariadb-server:61.5:Unpacking mariadb-server (amd64)')).toMatchObject({ stage: 'installing', percent: 61 });
    expect(parseLine('pmstatus:mariadb-server:80:Configuring mariadb-server')).toMatchObject({ stage: 'configuring' });
    expect(parseLine('pmerror:libfoo:50:dpkg falló')).toMatchObject({ level: 'error' });
  });

  it('DNF e instalador: etapas sin porcentajes inventados', () => {
    for (const [line, stage] of [
      ['(1/3): mariadb-server.rpm        5.1 MB/s | 9 MB', 'downloading'],
      ['  Installing       : mariadb-server-3:10.11   2/3', 'installing'],
      ['  Running scriptlet: mariadb-server-3:10.11   2/3', 'configuring'],
      ['  Verifying        : mariadb-server-3:10.11   3/3', 'verifying'],
      ['Setting up mariadb-server (1:11.4) ...', 'configuring'],
      ['+ systemctl enable --now mariadb', 'starting'],
      ['Waiting for process with pid 123 to finish.', 'waiting'],
    ] as const) {
      const p = parseLine(line)!;
      expect(p.stage, line).toBe(stage);
      expect(p.percent).toBeUndefined();
    }
    expect(parseLine('Error: Unable to find a match: rspamd')!.level).toBe('error');
    expect(parseLine('   ')).toBeNull();
  });

  it('identifica el paquete que falló', () => {
    expect(failedPackage('dpkg: error processing package mariadb-server (--configure):')).toBe('mariadb-server');
    expect(failedPackage('warning: %post(php84-runtime-1.0.x86_64) scriptlet failed, exit status 127')).toBe('php84-runtime-1.0.x86_64');
    expect(failedPackage('E: Unable to locate package nodejz')).toBe('nodejz');
  });

  it('oculta credenciales y códigos de terminal', () => {
    const out = sanitize("\x1b[31mpassword=abc123 https://u:s3cr3t@host/x IDENTIFIED BY 'clave'\x1b[0m");
    for (const secret of ['abc123', 's3cr3t', 'clave', '\x1b']) expect(out).not.toContain(secret);
  });
});

describe('registro de operaciones', () => {
  it('persiste, permite leer desde un punto y cierra las interrumpidas', async () => {
    const id = ID();
    const op = await Operation.create(dir, id);
    op.emit('uno');
    op.emit('dos', { stage: 'downloading' });
    await op.flush();
    expect((await readEvents(dir, id, 1)).events.map((e) => e.message)).toEqual(['dos']);
    await closeInterrupted(dir);
    const all = (await readEvents(dir, id, 0)).events;
    expect(all.at(-1)).toMatchObject({ seq: 3, stage: 'failed', level: 'error' });
    await closeInterrupted(dir);
    expect((await readEvents(dir, id, 0)).events).toHaveLength(3);
    expect((await readEvents(dir, ID(), 0)).exists).toBe(false);
  });

  it('dos instalaciones de paquetes van por turnos y la segunda avisa', async () => {
    const order: string[] = [];
    const id = ID();
    const second = await Operation.create(dir, id);
    let release!: () => void;
    const first = withPackageLock(undefined, 'MariaDB', async () => {
      await new Promise<void>((r) => (release = r));
      order.push('MariaDB');
    });
    const other = withPackageLock(second, 'Certbot', async () => void order.push('Certbot'));
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual([]);
    release();
    await Promise.all([first, other]);
    await second.flush();
    expect(order).toEqual(['MariaDB', 'Certbot']);
    expect((await readEvents(dir, id, 0)).events[0]).toMatchObject({ stage: 'waiting', message: 'En espera: se está instalando MariaDB' });
  });
});

/**
 * Contexto con un sistema simulado: apt-get corre "en una unidad" que termina con `code` y escribe
 * `journal`; systemctl falla con `serviceError` si se indica.
 */
async function fake(journal: string[], code: number, serviceError?: string) {
  const platform: Platform = { ...(await detectPlatform()), osId: 'debian', family: 'debian', packageManager: 'apt' };
  let installed = 'ii \tbash\t5\n';
  let delivered = false;
  const run = async (bin: string, args: string[], _o: ExecOptions = {}) => {
    const ok = (stdout = '', c = 0, stderr = '') => ({ code: c, stdout, stderr, dryRun: false });
    if (bin === 'dpkg-query') return ok(installed);
    if (bin === 'systemd-run') {
      installed += 'ii \tlibnuevo\t1.0\n';
      return ok('', code);
    }
    if (bin === 'journalctl' && args.includes('--show-cursor')) {
      const out = delivered ? '' : `${journal.join('\n')}\n-- cursor: s=1`;
      delivered = true;
      return ok(out);
    }
    if (bin === 'systemctl' && serviceError) return ok('', 1, serviceError);
    if (bin === 'journalctl') return ok(args.includes('-u') ? 'motivo en el registro del servicio' : '');
    return ok();
  };
  const ctx: Ctx = createCtx({ mode: 'sandbox', sandboxDir: dir } as AgentConfig, { run, isSandbox: false } as unknown as Executor, platform);
  return ctx;
}

async function install(ctx: Ctx, fn: (c: Ctx) => Promise<unknown>) {
  const id = ID();
  const op = await Operation.create(dir, id);
  const result = await tracked(ctx, op, 'software.install', { component: 'mariadb' }, () => fn(ctx)).then(
    () => 'ok',
    (e: Error) => e.message,
  );
  return { result, events: (await readEvents(dir, id, 0)).events };
}

const apt = (c: Ctx) => c.exec.run('apt-get', ['install', '-y', 'mariadb-server'], { mutating: true });

describe('resultado de una instalación', () => {
  it('correcta: salida real, paquetes instalados y etapa final', async () => {
    const { result, events } = await install(await fake(['dlstatus:1:10:Retrieving file 1 of 1', 'Setting up libnuevo (1.0) ...'], 0), apt);
    expect(result).toBe('ok');
    const text = events.map((e) => e.message).join('\n');
    expect(text).toContain('Ejecutando: apt-get install -y mariadb-server');
    expect(text).toContain('Setting up libnuevo');
    expect(text).toContain('Paquetes instalados o actualizados (1): libnuevo 1.0');
    expect(events.at(-1)!.stage).toBe('completed');
  });

  it.each([
    ['descarga', ['E: Failed to fetch http://deb.debian.org/x  Could not resolve'], 'Failed to fetch'],
    ['configuración', ['dpkg: error processing package mariadb-server (--configure):', 'E: Sub-process /usr/bin/dpkg returned an error code (1)'], 'Falló en el paquete: mariadb-server'],
  ])('fallo de %s: mensaje real, código de salida e instalación parcial', async (_name, journal, expected) => {
    const { result, events } = await install(await fake(journal, 100), apt);
    expect(result).toContain('apt-get falló');
    const text = events.map((e) => e.message).join('\n');
    expect(text).toContain(expected);
    expect(text).toContain('Instalación parcial: 1 paquete(s)');
    expect(events.at(-1)).toMatchObject({ stage: 'failed', level: 'error', exitCode: 100 });
    expect(events.some((e) => e.stage === 'completed')).toBe(false);
  });

  it('un servicio que no arranca deja a la vista el motivo', async () => {
    const ctx = await fake([], 0, 'Job for mariadb.service failed');
    const { result, events } = await install(ctx, async (c) => {
      await c.exec.run('systemctl', ['enable', '--now', 'mariadb.service'], { mutating: true, allowFailure: true });
      throw new Error('MariaDB no quedó operativo');
    });
    expect(result).toBe('MariaDB no quedó operativo');
    const text = events.map((e) => e.message).join('\n');
    expect(text).toContain('Job for mariadb.service failed');
    expect(text).toContain('mariadb.service: motivo en el registro del servicio');
    expect(events.at(-1)).toMatchObject({ stage: 'failed', exitCode: 1 });
  });
});

describe('secretos de una operación', () => {
  it('no quedan en el registro aunque un instalador los repita', async () => {
    const id = ID();
    const op = await Operation.create(dir, id);
    op.hide('Secreta-123456!');
    op.emit('Error: argumentos --admin-pass Secreta-123456! no válidos');
    await op.flush();
    const { events } = await readEvents(dir, id, 0);
    expect(events[0]!.message).toContain('[oculto]');
    expect(events[0]!.message).not.toContain('Secreta-123456!');
  });
});
