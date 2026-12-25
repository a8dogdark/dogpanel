import { spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ctx } from '../../apps/agent/src/context.js';
import { grant, revoke } from '../../apps/agent/src/handlers/databases.js';
import { siteFsOp } from '../../apps/agent/src/sitefs.js';

let dir: string;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-iso-'));
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const launcher = path.resolve('installer/templates/app-run.sh');

describe('lanzador de aplicaciones (app-run)', () => {
  it('carga .env sin evaluar su contenido', async () => {
    const env = path.join(dir, '.env');
    await fs.writeFile(
      env,
      [
        '# comentario', '; otro', '', 'SIMPLE=uno dos', '  ESPACIOS =mal', 'DOBLE="con = y # dentro"', "SIMPLES='$HOME'",
        `CODIGO=$(touch ${dir}/ejecutado)`, `TILDES=\`touch ${dir}/ejecutado\``, 'VARIAS="línea 1', 'línea 2"', 'CRLF=fin\r',
        '1MAL=x', 'PPID=1', 'IFS=:', 'DESPUES=ok',
      ].join('\n'),
    );
    const r = spawnSync('sh', [launcher, env, 'env', '-0'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    expect(r.status).toBe(0);
    const vars = Object.fromEntries(r.stdout.split('\0').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
    expect(vars).toMatchObject({
      SIMPLE: 'uno dos', DOBLE: 'con = y # dentro', SIMPLES: '$HOME', VARIAS: 'línea 1\nlínea 2', CRLF: 'fin', DESPUES: 'ok',
      CODIGO: `$(touch ${dir}/ejecutado)`,
    });
    expect(vars['1MAL']).toBeUndefined();
    await expect(fs.access(path.join(dir, 'ejecutado'))).rejects.toThrow();
  });

  it('arranca aunque no exista .env y conserva los argumentos', () => {
    const r = spawnSync('sh', [launcher, path.join(dir, 'no-existe'), 'printf', '%s|', 'a b', '--c=d'], { encoding: 'utf8' });
    expect(r.stdout).toBe('a b|--c=d|');
  });
});

describe('operaciones de archivos', () => {
  it('extrae sin sobrescribir y rechaza salir de la carpeta del sitio', async () => {
    const site = path.join(dir, 'sitio');
    await fs.mkdir(path.join(site, 'public/origen'), { recursive: true });
    await fs.writeFile(path.join(site, 'public/origen/a.txt'), 'del-zip');
    expect(spawnSync('tar', ['-czf', path.join(site, 'public/p.tar.gz'), '-C', path.join(site, 'public/origen'), 'a.txt']).status).toBe(0);
    await fs.writeFile(path.join(site, 'public/a.txt'), 'original');
    await siteFsOp(site, { op: 'extract', path: 'public/p.tar.gz' });
    expect(await fs.readFile(path.join(site, 'public/a.txt'), 'utf8')).toBe('original');
    await fs.symlink('/etc', path.join(site, 'public/fuera'));
    await expect(siteFsOp(site, { op: 'read', path: 'public/fuera/hostname', maxBytes: 100 })).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' });
    await expect(siteFsOp(site, { op: 'copy', path: 'public/a.txt', dest: 'public/fuera/x' })).rejects.toMatchObject({ code: 'PATH_FORBIDDEN' });
  });
});

describe('permisos de MariaDB', () => {
  it('escapa los comodines "_" para no alcanzar bases de otra cuenta', async () => {
    const sql: string[] = [];
    const ctx = {
      exec: {
        isSandbox: true,
        run: async (_b: string, _a: string[], o: { stdin?: string }) => (sql.push(o.stdin ?? ''), { code: 0, stdout: '', stderr: '', dryRun: true }),
      },
    } as unknown as Ctx;
    await grant(ctx, { engine: 'mariadb', database: 'ana_a_b', username: 'ana_u', privileges: 'all' });
    const granted = sql.find((s) => s.startsWith('GRANT'))!;
    expect(granted).toContain('ON `ana\\_a\\_b`.*');
    sql.length = 0;
    await revoke(ctx, { engine: 'mariadb', database: 'ana_a_b', username: 'ana_u' });
    expect(sql.some((s) => s.includes('`ana\\_a\\_b`'))).toBe(true);
  });
});
