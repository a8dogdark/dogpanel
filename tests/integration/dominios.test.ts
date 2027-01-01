import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ADMIN_PW, authed, login, passwordAccepted, startApi, type Session } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let ana: Session;
let beto: Session;
const PW = 'Mi-Clave-Propia-2026!';

type Method = 'GET' | 'POST' | 'PATCH';
const call = (s: Session, method: Method, url: string, payload?: unknown) => ctx.app.inject({ method, url: `/api${url}`, headers: authed(s), payload: payload as object });
const sitesDir = (slug: string) => path.join(ctx.agent.config.sitesRoot, slug);
const home = (user: string, domain: string) => path.join(ctx.agent.config.homesRoot, user, 'dominios', domain);
const count = async (sql: string) => (await ctx.db.query(sql)).rows.length;

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  const planId = (await call(admin, 'POST', '/plans', { name: 'Plan', maxSites: 5, maxSubdomains: 3, maxApps: 2 })).json().id as string;
  for (const username of ['ana', 'beto']) {
    const r = await call(admin, 'POST', '/accounts', { username, password: PW, planId });
    expect(r.statusCode, r.body).toBe(201);
    await passwordAccepted(ctx.app, username);
  }
  ana = await login(ctx.app, 'ana', PW);
  beto = await login(ctx.app, 'beto', PW);
}, 30_000);

afterAll(async () => ctx?.close());

describe('dominios registrados por cada usuario', () => {
  it('las cuentas nuevas no tienen dominios ni carpetas', async () => {
    expect(await count('SELECT 1 FROM sites')).toBe(0);
    expect(await fs.readdir(ctx.agent.config.sitesRoot)).toEqual([]);
  });

  it('el usuario registra su dominio y se crean public_html, deploy y process', async () => {
    const r = await call(ana, 'POST', '/domains', { siteId: null, name: 'ejemplo.cl', kind: 'domain', type: 'static' });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ status: 'active', docRoot: 'public_html' });
    for (const d of ['public_html', 'deploy', 'process']) expect((await fs.stat(path.join(sitesDir('ejemplo-cl'), d))).isDirectory()).toBe(true);
    expect((await fs.stat(path.join(sitesDir('ejemplo-cl'), 'deploy'))).mode & 0o077).toBe(0);
  });

  it('otra cuenta no puede registrar ese dominio ni ver sus archivos', async () => {
    expect((await call(beto, 'POST', '/domains', { siteId: null, name: 'ejemplo.cl', kind: 'domain' })).statusCode).toBe(409);
    const id = (await call(ana, 'GET', '/sites')).json()[0].id as string;
    expect((await call(beto, 'GET', `/files/list?siteId=${id}&path=`)).statusCode).toBe(404);
    expect((await call(beto, 'POST', '/files/extract', { siteId: id, path: 'public_html/a.zip' })).statusCode).toBe(404);
    expect((await call(beto, 'POST', `/sites/${id}/publish`, { project: 'web' })).statusCode).toBe(404);
  });

  it('no permite publicar deploy, process ni otra carpeta que no sea public_html', async () => {
    for (const docRoot of ['deploy', 'process/x', './deploy', 'tmp', 'app']) {
      const r = await call(ana, 'POST', '/sites', { domain: 'otro.cl', type: 'static', docRoot });
      expect(r.statusCode, docRoot).toBe(422);
    }
    const id = (await call(ana, 'GET', '/sites')).json()[0].id as string;
    expect((await call(ana, 'PATCH', `/sites/${id}`, { docRoot: 'deploy/web' })).statusCode).toBe(422);
    expect((await call(admin, 'PATCH', `/sites/${id}`, { docRoot: 'process' })).statusCode).toBe(422);
    expect((await call(ana, 'POST', `/sites/${id}/publish`, { project: '../../x' })).statusCode).toBe(422);
  });

  it('una aplicación Node puede ejecutarse desde un proyecto de deploy/', async () => {
    const r = await call(ana, 'POST', '/sites', { domain: 'api.ejemplo.cl', type: 'node', appCommand: 'node server.js', appDir: 'deploy/mi-api' });
    expect(r.statusCode, r.body).toBe(201);
    const slug = r.json().slug as string;
    const dir = home('ana', 'api.ejemplo.cl');
    const unit = await fs.readFile(path.join(ctx.agent.config.sandboxDir, 'etc/systemd/system', `dogpanel-app-${slug}.service`), 'utf8');
    expect(unit).toContain(`WorkingDirectory=${dir}/deploy/mi-api\n`);
    expect(unit).toContain(`ReadWritePaths=${dir}\n`);
    expect(unit).toContain(`StandardOutput=append:${dir}/logs/app.log`);
    expect(unit).toContain(`ProtectHome=tmpfs\nBindPaths=${dir}\n`);
    for (const appDir of ['public_html', 'deploy/../x', '/etc']) {
      expect((await call(ana, 'PATCH', `/sites/${r.json().id}`, { appDir })).statusCode, appDir).toBe(422);
    }
  });

  it('si la configuración falla, no quedan registro ni carpetas', async () => {
    const real = ctx.app.agent.call.bind(ctx.app.agent);
    const spy = vi.spyOn(ctx.app.agent, 'call').mockImplementation(((action: never, params: never, opts: never) =>
      action === 'sites.apply' ? real(action, params, opts).then(() => Promise.reject(new Error('nginx -t falló'))) : real(action, params, opts)) as never);
    try {
      const r = await call(beto, 'POST', '/domains', { siteId: null, name: 'falla.cl', kind: 'domain', type: 'static' });
      expect(r.statusCode).toBeGreaterThanOrEqual(400);
      expect(r.json().error.message).toContain('se deshicieron los cambios');
    } finally {
      spy.mockRestore();
    }
    expect(await count("SELECT 1 FROM sites WHERE domain = 'falla.cl'")).toBe(0);
    await expect(fs.stat(sitesDir('falla-cl'))).rejects.toThrow();
    // Después se puede registrar con normalidad.
    expect((await call(beto, 'POST', '/domains', { siteId: null, name: 'falla.cl', kind: 'domain', type: 'static' })).statusCode).toBe(201);
  });

  it('el alta suspendida queda sin acceso a sus servicios', async () => {
    const planId = (await call(admin, 'GET', '/plans')).json()[0].id as string;
    const r = await call(admin, 'POST', '/accounts', { username: 'carla', password: PW, planId, suspended: true });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().account.status).toBe('suspended');
  });

  it('los archivos quedan en la carpeta personal de la cuenta', async () => {
    expect(await fs.readlink(sitesDir('ejemplo-cl'))).toBe(home('ana', 'ejemplo.cl'));
    expect((await fs.readdir(home('ana', 'ejemplo.cl'))).sort()).toEqual(expect.arrayContaining(['deploy', 'process', 'public_html']));
  });

  it('el administrador crea dos dominios independientes eligiendo el propietario', async () => {
    const owners = (await call(admin, 'GET', '/domains/owners')).json() as Array<{ id: string; username: string }>;
    const accountId = owners.find((o) => o.username === 'beto')!.id;
    for (const name of ['uno-beto.cl', 'dos-beto.cl']) {
      const r = await call(admin, 'POST', '/domains', { name, kind: 'domain', type: 'static', accountId });
      expect(r.statusCode, r.body).toBe(201);
      expect(r.json()).toMatchObject({ kind: 'domain', accountId, inHome: true });
      expect((await fs.stat(path.join(home('beto', name), 'public_html'))).isDirectory()).toBe(true);
    }
    const mine = (await call(beto, 'GET', '/sites')).json() as Array<{ domain: string }>;
    expect(mine.map((s) => s.domain)).toEqual(expect.arrayContaining(['uno-beto.cl', 'dos-beto.cl']));
    expect((await call(ana, 'GET', '/domains/owners')).statusCode).toBe(403);
    expect((await call(ana, 'POST', '/domains/migrate-homes')).statusCode).toBe(403);
  });

  /** Deja un dominio como los de la versión anterior: carpeta real en /var/www. */
  async function asOldSite(user: string, domain: string, slug: string) {
    await fs.rm(sitesDir(slug));
    await fs.rename(home(user, domain), sitesDir(slug));
    await ctx.db.query('UPDATE sites SET in_home = false WHERE domain = $1', [domain]);
  }
  async function migrate() {
    const r = await call(admin, 'POST', '/domains/migrate-homes');
    expect(r.statusCode, r.body).toBe(200);
    let task = { status: 'running', error: '' };
    for (let i = 0; i < 100 && task.status === 'running'; i++) {
      await new Promise((res) => setTimeout(res, 100));
      task = (await call(admin, 'GET', `/tasks/${r.json().taskId}`)).json();
    }
    return task;
  }

  it('traslada un dominio anterior conservando los archivos y una copia del original', async () => {
    await fs.writeFile(path.join(home('beto', 'uno-beto.cl'), 'public_html/dato.txt'), 'contenido');
    const sites = (await call(beto, 'GET', '/sites')).json() as Array<{ id: string; domain: string }>;
    const cron = await call(admin, 'POST', '/cron', { siteId: sites.find((s) => s.domain === 'uno-beto.cl')!.id, schedule: '0 3 * * *', command: 'true' });
    expect(cron.statusCode, cron.body).toBe(201);
    await asOldSite('beto', 'uno-beto.cl', 'uno-beto-cl');
    const units = path.join(ctx.agent.config.sandboxDir, 'etc/systemd/system');
    const unit = (await fs.readdir(units)).find((n) => /^dogpanel-cron-.*\.service$/.test(n))!;
    await fs.writeFile(path.join(units, unit), 'ReadWritePaths=ruta-anterior\n');
    expect((await migrate()).status).toBe('succeeded');
    expect(await fs.readlink(sitesDir('uno-beto-cl'))).toBe(home('beto', 'uno-beto.cl'));
    expect(await fs.readFile(path.join(home('beto', 'uno-beto.cl'), 'public_html/dato.txt'), 'utf8')).toBe('contenido');
    const [copy] = await fs.readdir(sitesDir('.anterior'));
    expect(await fs.readFile(path.join(sitesDir('.anterior'), copy!, 'public_html/dato.txt'), 'utf8')).toBe('contenido');
    expect(await count("SELECT 1 FROM sites WHERE domain = 'uno-beto.cl' AND in_home")).toBe(1);
    expect(await fs.readFile(path.join(units, unit), 'utf8')).toContain(`BindPaths=${home('beto', 'uno-beto.cl')}`);
  });

  it('si el traslado falla, el dominio sigue en su carpeta original', async () => {
    await asOldSite('beto', 'dos-beto.cl', 'dos-beto-cl');
    // Una carpeta ya existente en el destino impide el traslado: no se sobrescribe.
    await fs.mkdir(home('beto', 'dos-beto.cl'), { recursive: true });
    const task = await migrate();
    expect(task.status).toBe('failed');
    expect((await fs.lstat(sitesDir('dos-beto-cl'))).isDirectory()).toBe(true);
    expect(await count("SELECT 1 FROM sites WHERE domain = 'dos-beto.cl' AND NOT in_home")).toBe(1);
  });
});
