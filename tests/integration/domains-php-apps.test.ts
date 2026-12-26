import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { APP_IDS } from '@dogpanel/shared';
import { ADMIN_PW, authed, login, startApi, type Session } from './helpers';

/** Tipos de dominio, límites de PHP por plan y servidor, y permisos del instalador. */
let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let ana: Session;
let beto: Session;

const PW = 'Clave-Cliente-26!';
const call = (s: Session, method: string, url: string, payload?: unknown) =>
  ctx.app.inject({ method: method as 'GET', url: `/api${url}`, headers: authed(s), payload: payload as object });
const ok = async <T = Record<string, unknown>>(s: Session, method: string, url: string, payload?: unknown): Promise<T> => {
  const r = await call(s, method, url, payload);
  expect(r.statusCode, `${method} ${url} → ${r.body}`).toBeLessThan(300);
  return r.json() as T;
};
type Site = { id: string; domain: string; slug: string; kind: string; parentId: string | null; docRoot: string; aliases: string[] };
const sites = (s: Session) => ok<Site[]>(s, 'GET', '/sites');
const site = async (s: Session, domain: string) => (await sites(s)).find((x) => x.domain === domain)!;
const sandbox = (p: string) => readFileSync(path.join(ctx.agent.config.sandboxDir, p), 'utf8');

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  const planId = (
    await ok<{ id: string }>(admin, 'POST', '/plans', {
      name: 'Profesional', maxSites: 2, maxSubdomains: 2, maxDatabases: 2, maxUploadMb: 256, disabledApps: ['nextcloud'], disabledExtensions: ['soap'],
    })
  ).id;
  await ok(admin, 'POST', '/accounts', { username: 'ana', password: PW, planId, domain: 'ana.test' });
  await ok(admin, 'POST', '/accounts', { username: 'beto', password: PW, planId, domain: 'beto.test' });
  ana = await login(ctx.app, 'ana', PW);
  beto = await login(ctx.app, 'beto', PW);
}, 60_000);
afterAll(async () => ctx?.close?.());

describe('tipos de dominio', () => {
  it('el primero es principal, con public_html propio', async () => {
    const s = await site(ana, 'ana.test');
    expect(s).toMatchObject({ kind: 'primary', docRoot: 'public_html', parentId: null });
    expect(existsSync(path.join(ctx.agent.config.sitesRoot, s.slug, 'public_html'))).toBe(true);
    expect(existsSync(path.join(ctx.agent.config.sitesRoot, s.slug, 'public'))).toBe(false);
  });

  it('un subdominio es un sitio con carpeta y vhost independientes; un alias no', async () => {
    const parent = await site(ana, 'ana.test');
    await ok(ana, 'POST', '/domains', { siteId: parent.id, name: 'tienda.ana.test', kind: 'subdomain' });
    const sub = await site(ana, 'tienda.ana.test');
    expect(sub).toMatchObject({ kind: 'subdomain', parentId: parent.id, docRoot: 'public_html' });
    expect(sub.slug).not.toBe(parent.slug);
    expect(sandbox(`etc/nginx/dogpanel/sites/${sub.slug}.conf`)).toContain(`/${sub.slug}/public_html`);
    await ok(ana, 'PUT', '/files/write', { siteId: sub.id, path: 'public_html/index.php', content: '<?php echo 1;' });

    await ok(ana, 'POST', '/domains', { siteId: parent.id, name: 'www.ana.test', kind: 'alias' });
    expect((await site(ana, 'ana.test')).aliases).toEqual(['www.ana.test']);
    expect(await sites(ana)).toHaveLength(2);
  });

  it('un dominio adicional es independiente y cuenta como sitio', async () => {
    await ok(ana, 'POST', '/domains', { name: 'otro-ana.test', kind: 'addon' });
    expect(await site(ana, 'otro-ana.test')).toMatchObject({ kind: 'addon', docRoot: 'public_html', aliases: [] });
    const r = await call(ana, 'POST', '/domains', { name: 'tercero-ana.test', kind: 'addon' });
    expect(r.json().error.code).toBe('LIMIT_REACHED');
    const o = await ok<{ usage: { sites: number; subdomains: number } }>(ana, 'GET', '/my/overview');
    expect(o.usage).toMatchObject({ sites: 2, subdomains: 2 });
  });

  it('no permite subdominios fuera del dominio ni bajo dominios ajenos', async () => {
    const mine = await site(beto, 'beto.test');
    const theirs = await site(ana, 'ana.test');
    expect((await call(beto, 'POST', '/domains', { siteId: mine.id, name: 'x.ana.test', kind: 'subdomain' })).statusCode).toBe(400);
    expect((await call(beto, 'POST', '/domains', { siteId: theirs.id, name: 'x.ana.test', kind: 'subdomain' })).statusCode).toBe(404);
    expect((await call(beto, 'POST', '/domains', { name: 'x.ana.test', kind: 'addon' })).statusCode).toBeGreaterThanOrEqual(400);
  });

  it('no se borra un dominio con subdominios, y borrar conserva los archivos salvo que se pida', async () => {
    const parent = await site(ana, 'ana.test');
    const sub = await site(ana, 'tienda.ana.test');
    expect((await call(ana, 'DELETE', `/sites/${parent.id}`, { confirm: 'ana.test' })).statusCode).toBe(409);
    await ok(ana, 'DELETE', `/sites/${sub.id}`, { confirm: 'tienda.ana.test' });
    expect(existsSync(path.join(ctx.agent.config.sitesRoot, sub.slug, 'public_html/index.php'))).toBe(true);
  });
});

describe('PHP por dominio', () => {
  it('el plan limita la subida y la configuración llega a PHP y a Nginx', async () => {
    const s = await site(ana, 'ana.test');
    const r = await call(ana, 'PATCH', `/sites/${s.id}`, { phpSettings: { uploadMaxMb: 512 } });
    expect(r.statusCode, r.body).toBe(403);
    expect(r.json().error.message).toContain('256 MB');
    await ok(ana, 'PATCH', `/sites/${s.id}`, { phpSettings: { uploadMaxMb: 256, timezone: 'America/Santiago' } });
    const conf = sandbox(`etc/dogpanel/php/${s.slug}.conf`);
    expect(conf).toContain('upload_max_filesize] = 256M');
    expect(conf).toContain('post_max_size] = 264M');
    expect(conf).toContain('date.timezone] = America/Santiago');
    expect(sandbox(`etc/nginx/dogpanel/sites/${s.slug}.conf`)).toContain('client_max_body_size 265m;');
    expect((await call(ana, 'PATCH', `/sites/${s.id}`, { phpSettings: { timezone: 'Marte/Olimpo' } })).statusCode).toBe(400);
  });

  it('el límite del servidor recorta lo ya configurado', async () => {
    const s = await site(ana, 'ana.test');
    expect((await call(ana, 'PUT', '/php/limits', { serverMaxUploadMb: 128 })).statusCode).toBe(403);
    await ok(admin, 'PUT', '/php/limits', { serverMaxUploadMb: 128 });
    expect(sandbox(`etc/dogpanel/php/${s.slug}.conf`)).toContain('upload_max_filesize] = 128M');
    const info = await ok<{ limits: { maxUploadMb: number }; effective: { uploadMb: number | null }; warnings: string[]; running: boolean }>(ana, 'GET', `/sites/${s.id}/php`);
    expect(info.limits.maxUploadMb).toBe(128);
    // Sin PHP en ejecución no se afirma ningún límite efectivo.
    expect(info.effective.uploadMb).toBeNull();
    expect(info.warnings.join(' ')).toContain('No se pudo comprobar');
    await ok(admin, 'PUT', '/php/limits', { serverMaxUploadMb: 1024 });
    expect((await call(admin, 'PUT', '/php/limits', { serverMaxUploadMb: 2048 })).statusCode).toBe(422);
  });

  it('cambiar el plan vuelve a aplicar los sitios', async () => {
    const s = await site(ana, 'ana.test');
    const planId = (await ok<Array<{ id: string; name: string }>>(admin, 'GET', '/plans')).find((p) => p.name === 'Profesional')!.id;
    await ok(admin, 'PATCH', `/plans/${planId}`, { maxUploadMb: 128, disabledExtensions: ['zip'] });
    expect(sandbox(`etc/dogpanel/php/${s.slug}.conf`)).toContain('upload_max_filesize] = 128M');
    await ok(admin, 'PATCH', `/plans/${planId}`, { maxUploadMb: 256, disabledExtensions: ['soap'] });
    expect(sandbox(`etc/dogpanel/php/${s.slug}.conf`)).toContain('upload_max_filesize] = 256M');
  });

  it('las extensiones son de cada cuenta y solo administra el personal', async () => {
    const s = await site(ana, 'ana.test');
    expect((await call(beto, 'PUT', `/sites/${s.id}/php/extensions`, { disabled: [] })).statusCode).toBe(404);
    expect((await call(ana, 'PUT', `/sites/${s.id}/php/extensions`, { disabled: ['session'] })).statusCode).toBe(400);
    await ok(ana, 'PUT', `/sites/${s.id}/php/extensions`, { disabled: ['gd'] });
    for (const [method, url, body] of [
      ['GET', '/php/admin', undefined],
      ['PUT', '/php/versions/8.3/extensions', { disabled: [] }],
      ['POST', '/php/versions/8.3/install', { extension: 'gd' }],
    ] as const) {
      expect((await call(ana, method, url, body)).statusCode, url).toBe(403);
    }
    expect((await call(admin, 'POST', '/php/versions/8.3/install', { extension: 'no_existe' })).statusCode).toBe(400);
  });
});

describe('instalador de aplicaciones', () => {
  it('el cliente solo ve las de su plan y no administra el catálogo', async () => {
    const list = await ok<Array<{ id: string; sites: Array<{ domain: string }> }>>(ana, 'GET', '/apps');
    const all = APP_IDS.filter((a) => a !== 'nextcloud');
    expect(list.map((a) => a.id)).toEqual(all);
    expect(list[0]!.sites.map((x) => x.domain)).toEqual(['ana.test', 'otro-ana.test']);
    expect((await call(ana, 'PATCH', '/apps/catalog/joomla', { enabled: false })).statusCode).toBe(403);
    await ok(admin, 'PATCH', '/apps/catalog/joomla', { enabled: false });
    expect((await ok<Array<{ id: string }>>(ana, 'GET', '/apps')).map((a) => a.id)).toEqual(all.filter((a) => a !== 'joomla'));
  });

  it('rechaza sitios ajenos, carpetas peligrosas y contraseñas débiles', async () => {
    const s = await site(ana, 'ana.test');
    const body = { siteId: s.id, app: 'wordpress', version: '7.2', title: 'Mi web', adminUser: 'jefa', adminPassword: 'Muy-Segura-2026!', adminEmail: 'a@ana.test' };
    expect((await call(beto, 'POST', '/apps/installs', body)).statusCode).toBe(404);
    expect((await call(ana, 'POST', '/apps/installs', { ...body, path: '../fuera' })).statusCode).toBe(422);
    expect((await call(ana, 'POST', '/apps/installs', { ...body, adminPassword: 'corta' })).statusCode).toBe(422);
    expect((await call(ana, 'POST', '/apps/installs', { ...body, app: 'nextcloud' })).statusCode).toBe(403);
  });
});

describe('registro público', () => {
  it('crea la cuenta con su dominio principal y explica los errores', async () => {
    await ok(admin, 'PUT', '/signup-settings', { enabled: true, freeDomainSuffix: 'prueba.test' });
    const planId = (await ok<{ id: string }>(admin, 'POST', '/plans', { name: 'Gratis', public: true, maxSites: 1 })).id;
    const formToken = (await ctx.app.inject({ method: 'GET', url: '/api/public/config' })).json().formToken;
    const full = { fullName: 'Nina Pruebas', password: PW, passwordConfirm: PW, acceptTerms: true, formToken };
    const signup = (body: object) => ctx.app.inject({ method: 'POST', url: '/api/public/signup', payload: { ...full, ...body }, remoteAddress: '10.9.9.9' });
    // Los datos mal escritos no consumen el cupo de cuentas por hora.
    for (let i = 0; i < 6; i++) expect((await signup({ planId, username: 'nina', email: 'mal' })).statusCode).toBe(422);
    const r = await signup({ planId, username: 'nina', email: 'nina@prueba.test', role: 'admin' });
    expect(r.statusCode, r.body).toBe(201);
    const u = await ctx.app.db.query<{ role: string; kind: string }>("SELECT u.role, s.kind FROM users u JOIN accounts a ON a.user_id = u.id JOIN sites s ON s.account_id = a.id WHERE u.username = 'nina'");
    expect(u.rows).toEqual([{ role: 'client', kind: 'primary' }]);
    const dup = await signup({ planId, username: 'nina', email: 'otra@prueba.test' });
    expect(dup.json().error.message).toContain('ya está en uso');
  });
});
