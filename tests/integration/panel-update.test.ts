import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { releasePackageUrl } from '../../packages/shared/src/index';
import { hashPassword } from '../../apps/api/src/lib/password';
import { ADMIN_PW, authed, login, startApi, type Session } from './helpers';

let published = '1.1.0';
let status = 200;
const body = () =>
  JSON.stringify({
    schema: 1, name: 'DOGPANEL', id: 'dogpanel', version: published, minimumVersion: '1.0.0',
    publishedAt: '2027-01-05T10:00:00.000Z', description: 'Prueba',
    changelog: [{ version: published, date: '2027-01-05', changes: ['Algo'] }],
    package: { url: releasePackageUrl(published), sha256: 'a'.repeat(64), size: 1000 },
    requirements: { node: '20.11.0', distros: { ubuntu: '22.04' }, architectures: ['x86_64'] },
    compatibility: { notes: '' },
  });

describe('actualización del panel', () => {
  let t: Awaited<ReturnType<typeof startApi>>;
  let admin: Session;
  let operator: Session;
  const call = (s: Session | null, method: 'GET' | 'POST', url: string, payload?: object) =>
    t.app.inject({ method, url: `/api${url}`, headers: s ? authed(s) : {}, ...(payload ? { payload } : {}) });

  beforeAll(async () => {
    t = await startApi();
    t.app.cfg.releaseFetch = (async () => new Response(body(), { status })) as typeof fetch;
    t.app.cfg.hostFacts = { node: '22.0.0', distro: 'ubuntu', distroVersion: '24.04', arch: 'x86_64' };
    await t.db.query("INSERT INTO users (username, role, password_hash) VALUES ('oper', 'operator', $1)", [await hashPassword(ADMIN_PW)]);
    admin = await login(t.app, 'admin', ADMIN_PW);
    operator = await login(t.app, 'oper', ADMIN_PW);
  });
  afterAll(() => t.close());

  it('solo el administrador accede, y con CSRF', async () => {
    for (const [method, url] of [['GET', '/panel-update'], ['GET', '/panel-update/notice'], ['POST', '/panel-update/check'], ['POST', '/panel-update/apply']] as const) {
      expect((await call(null, method, url)).statusCode, url).toBe(401);
      expect((await call(operator, method, url, method === 'POST' ? { version: '1.1.0' } : undefined)).statusCode, url).toBe(403);
    }
    const noCsrf = await t.app.inject({ method: 'POST', url: '/api/panel-update/apply', headers: { cookie: admin.cookie }, payload: { version: '1.1.0' } });
    expect(noCsrf.statusCode).toBe(403);
  });

  it('detecta una versión nueva; un fallo de GitHub no borra lo conocido', async () => {
    const ok = (await call(admin, 'POST', '/panel-update/check')).json();
    expect(ok).toMatchObject({ installed: '1.0.5', state: 'available', checkError: null, latest: { version: '1.1.0' } });
    expect((await call(admin, 'GET', '/panel-update/notice')).json()).toEqual({ version: '1.1.0' });
    status = 500;
    const bad = (await call(admin, 'POST', '/panel-update/check')).json();
    expect(bad.checkError).toContain('500');
    expect(bad.latest.version).toBe('1.1.0');
    expect((await call(admin, 'POST', '/panel-update/apply', { version: '1.1.0' })).statusCode).toBe(502);
    status = 200;
  });

  it('no instala la misma versión, una anterior ni una distinta de la autorizada', async () => {
    for (const v of ['1.0.0', '0.9.0']) {
      published = v;
      // 0.9.0 es anterior a la mínima declarada: los metadatos ni siquiera son válidos.
      const r = await call(admin, 'POST', '/panel-update/apply', { version: v });
      expect([409, 502], v).toContain(r.statusCode);
    }
    published = '1.2.0';
    expect((await call(admin, 'POST', '/panel-update/apply', { version: '1.1.0' })).statusCode).toBe(409);
    expect((await call(admin, 'POST', '/panel-update/apply', { version: '1.2.0; reboot' })).statusCode).toBe(422);
    published = '1.1.0';
  });

  it('de dos autorizaciones simultáneas solo una arranca', async () => {
    const r = await Promise.all([1, 2].map(() => call(admin, 'POST', '/panel-update/apply', { version: '1.1.0' })));
    expect(r.map((x) => x.statusCode).sort()).toEqual([202, 409]);
    t.app.maintenance.stop();
    await t.db.query("DELETE FROM audit_log WHERE action = 'panel.update_start'");
  });

  it('inicia la actualización autorizada, la audita y bloquea los cambios mientras dura', async () => {
    const dir = path.join(t.agent.config.sandboxDir, 'var/lib/dogpanel-update');
    await mkdir(dir, { recursive: true });
    const op = { state: 'running', stage: 'backup', from: '1.0.0', to: '1.1.0', actor: 'admin', startedAt: '2027-01-05T10:00:00Z', finishedAt: null, error: null, backup: null };
    expect((await call(admin, 'POST', '/panel-update/apply', { version: '1.1.0' })).statusCode).toBe(202);
    expect(t.agent.exec.log.some((h) => JSON.stringify(h).includes('dogpanel-selfupdate'))).toBe(true);
    await writeFile(path.join(dir, 'status.json'), JSON.stringify(op));
    expect((await call(admin, 'POST', '/panel-update/apply', { version: '1.1.0' })).statusCode).toBe(409);
    expect((await call(admin, 'POST', '/users', {})).json().error.code).toBe('UPDATING');
    expect((await call(admin, 'GET', '/panel-update')).json().operation.state).toBe('running');
    const log = await t.db.query("SELECT 1 FROM audit_log WHERE action = 'panel.update_start'");
    expect(log.rows.length).toBe(1);
    // Al terminar se vuelven a admitir cambios.
    await writeFile(path.join(dir, 'status.json'), JSON.stringify({ ...op, state: 'succeeded' }));
    await new Promise((r) => setTimeout(r, 2100));
    expect((await call(admin, 'POST', '/users', {})).statusCode).toBe(422);
    await rm(dir, { recursive: true });
  });
});
