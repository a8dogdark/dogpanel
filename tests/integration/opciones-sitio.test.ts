import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PW, authed, login, passwordAccepted, startApi, type Session } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let ana: Session;
let beto: Session;
let planId: string;
let anaId: string;
const PW = 'Mi-Clave-Propia-2026!';

type Method = 'GET' | 'POST' | 'PATCH';
const call = (s: Session, method: Method, url: string, payload?: unknown) => ctx.app.inject({ method, url: `/api${url}`, headers: authed(s), payload: payload as object });
const options = async (s: Session, query = '') => (await call(s, 'GET', `/sites/options${query}`)).json();
const newPlan = async (name: string, extra: object) => (await call(admin, 'POST', '/plans', { name, maxSites: 10, maxApps: 5, ...extra })).json().id as string;

beforeAll(async () => {
  ctx = await startApi();
  ctx.software.apache = true;
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  planId = await newPlan('Completo', {});
  const basic = await newPlan('Básico', { disabledFeatures: ['node', 'python', 'apache', 'ssl', 'databases'], phpVersions: ['8.2'] });
  for (const [username, plan] of [['ana', planId], ['beto', basic]] as const) {
    const r = await call(admin, 'POST', '/accounts', { username, password: PW, planId: plan });
    expect(r.statusCode, r.body).toBe(201);
    if (username === 'ana') anaId = r.json().account.id;
    await passwordAccepted(ctx.app, username);
  }
  ana = await login(ctx.app, 'ana', PW);
  beto = await login(ctx.app, 'beto', PW);
}, 30_000);

afterAll(async () => ctx?.close());

describe('tecnologías que se pueden elegir', () => {
  it('muestra lo instalado y permitido por el plan', async () => {
    const full = await options(ana);
    expect(full.types).toEqual(['static', 'react', 'php', 'laravel', 'wordpress', 'node', 'python']);
    expect(full).toMatchObject({ php: ['8.2', '8.3'], python: '3.11.9', apache: true, ssl: true, databases: ['mariadb', 'postgresql'] });
    const basic = await options(beto);
    expect(basic.types).toEqual(['static', 'react', 'php', 'laravel', 'wordpress']);
    expect(basic).toMatchObject({ php: ['8.2'], python: null, apache: false, ssl: false, databases: [] });
  });

  it('un cliente no puede consultar las opciones de otra cuenta', async () => {
    expect((await options(beto, `?accountId=${anaId}`)).types).not.toContain('node');
  });

  it('el administrador ve las del propietario elegido', async () => {
    const o = await options(admin, `?accountId=${anaId}`);
    expect(o.types).toContain('node');
    expect(o.types).toContain('proxy');
  });

  it('la API rechaza lo que el plan no incluye, por /sites y por /domains', async () => {
    const node = { type: 'node', appCommand: 'node server.js' };
    expect((await call(beto, 'POST', '/sites', { domain: 'no1.cl', ...node })).json().error.code).toBe('NOT_IN_PLAN');
    expect((await call(beto, 'POST', '/domains', { siteId: null, kind: 'domain', name: 'no2.cl', ...node })).json().error.code).toBe('NOT_IN_PLAN');
    expect((await call(beto, 'POST', '/domains', { siteId: null, kind: 'domain', name: 'no3.cl', type: 'php', phpVersion: '8.3' })).statusCode).toBe(403);
    expect((await call(beto, 'POST', '/sites', { domain: 'no4.cl', type: 'static', webServer: 'apache' })).statusCode).toBe(403);
    expect((await call(admin, 'POST', '/sites', { domain: 'no5.cl', accountId: anaId, type: 'aspnet', dotnetVersion: '8', appCommand: 'dotnet A.dll', appPort: 5000 })).json().error.code).toBe('NOT_IN_PLAN');
  });

  it('la API rechaza lo que no está instalado', async () => {
    const cases = [
      { domain: 'v1.cl', type: 'php', phpVersion: '7.4' },
      { domain: 'v2.cl', type: 'node', appCommand: 'node server.js', nodeVersion: '24' },
    ];
    for (const c of cases) expect((await call(ana, 'POST', '/sites', c)).json().error.code, c.domain).toBe('NOT_INSTALLED');
    ctx.software.python = null;
    expect((await options(ana)).types).not.toContain('python');
    expect((await call(ana, 'POST', '/sites', { domain: 'v3.cl', type: 'python', appCommand: 'python3 app.py' })).json().error.code).toBe('NOT_INSTALLED');
    ctx.software.python = '3.11.9';
    expect((await call(ana, 'GET', '/sites')).json()).toEqual([]);
  });

  it('cada dominio conserva su configuración, creada desde «Dominios»', async () => {
    const wanted = [
      { name: 'uno.cl', type: 'php', phpVersion: '8.2', webServer: 'apache' },
      { name: 'dos.cl', type: 'node', appCommand: 'node server.js' },
      { name: 'tres.cl', type: 'python', appCommand: 'python3 app.py' },
      { name: 'cuatro.cl', type: 'static' },
    ];
    for (const w of wanted) {
      const r = await call(ana, 'POST', '/domains', { siteId: null, kind: 'domain', ...w });
      expect(r.statusCode, r.body).toBe(201);
    }
    const sites = (await call(ana, 'GET', '/sites')).json() as Array<Record<string, unknown>>;
    const by = (d: string) => sites.find((s) => s.domain === d)!;
    expect(by('uno.cl')).toMatchObject({ type: 'php', phpVersion: '8.2', webServer: 'apache' });
    expect(by('dos.cl')).toMatchObject({ type: 'node', webServer: 'nginx' });
    expect(by('tres.cl')).toMatchObject({ type: 'python', appCommand: 'python3 app.py' });
    expect(by('cuatro.cl')).toMatchObject({ type: 'static', phpVersion: null });
    expect(by('dos.cl').appPort).not.toBe(by('tres.cl').appPort);
  });

  it('los cambios del plan se reflejan y los sitios ya creados se pueden seguir editando', async () => {
    const plan = (await call(admin, 'GET', '/plans')).json().find((p: { id: string }) => p.id === planId);
    const r = await call(admin, 'PATCH', `/plans/${planId}`, { ...plan, disabledFeatures: ['python'] });
    expect(r.statusCode, r.body).toBe(200);
    expect((await options(ana)).types).not.toContain('python');
    expect((await call(ana, 'POST', '/sites', { domain: 'cinco.cl', type: 'python', appCommand: 'python3 app.py' })).statusCode).toBe(403);
    ctx.software.php = ['8.3'];
    const uno = (await call(ana, 'GET', '/sites')).json().find((s: { domain: string }) => s.domain === 'uno.cl');
    const edit = await call(ana, 'PATCH', `/sites/${uno.id}`, { phpVersion: '8.2', forceHttps: false });
    expect(edit.statusCode, edit.body).toBe(200);
  });
});
