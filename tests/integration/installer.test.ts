import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '../..');

describe('instalador', () => {
  it('funciones del instalador (tests/installer/lib.test.sh)', () => {
    const r = spawnSync('bash', [path.join(root, 'tests/installer/lib.test.sh')], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    expect(r.stdout + r.stderr).toMatch(/0 fallidas/);
    expect(r.status).toBe(0);
  });
  it('limpieza, validación de paquetes y rollback (tests/installer/update.test.sh)', () => {
    const r = spawnSync('bash', [path.join(root, 'tests/installer/update.test.sh')], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    expect(r.stdout + r.stderr).toMatch(/0 fallidas/);
    expect(r.status).toBe(0);
  });
  it('sintaxis y ShellCheck', () => {
    const r = spawnSync('bash', [path.join(root, 'installer/scripts/check-scripts.sh')], { encoding: 'utf8' });
    expect(r.stdout + r.stderr).toContain('ShellCheck: OK');
    expect(r.status).toBe(0);
  });
  it('install.sh --check se ejecuta sin root y sin modificar el sistema', () => {
    const r = spawnSync('bash', [path.join(root, 'installer/install.sh'), '--check'], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
    expect(r.stdout).toContain('Sistema detectado');
    expect(r.stdout).toContain('Evaluación');
  });
});
