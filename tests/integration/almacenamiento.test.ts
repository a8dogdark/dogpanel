import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountWithDomain, ADMIN_PW, authed, login, passwordAccepted, startApi, type Session } from './helpers';

/**
 * Cuotas de almacenamiento (1 GB, 5 GB e ilimitado), subida por fragmentos, extracción, raíz
 * del administrador de archivos, carpetas por tipo de sitio y límites de PHP intactos.
 * Los archivos grandes son dispersos: ocupan en la medición sin gastar disco.
 */
let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
const PW = 'Clave-Cliente-26!';
const CHUNK = 4 * 1024 * 1024;
const MB = 1024 * 1024;

const call = (s: Session, method: string, url: string, payload?: unknown) => ctx.app.inject({ method: method as 'GET', url: `/api${url}`, headers: authed(s), payload: payload as object });

interface Client {
  s: Session;
  siteId: string;
  dir: string;
}

async function client(username: string, diskMb: number | null): Promise<Client> {
  const plan = await call(admin, 'POST', '/plans', { name: `Plan ${username}`, diskMb, maxSites: 5, maxSftp: 2, maxApps: 10, enabledFeatures: ['aspnet'] });
  await accountWithDomain(ctx.app, admin, { username, password: PW, planId: plan.json().id }, `${username}.test`);
  await passwordAccepted(ctx.app, username);
  const s = await login(ctx.app, username, PW);
  const site = (await call(s, 'GET', '/sites')).json()[0] as { id: string; slug: string };
  return { s, siteId: site.id, dir: path.join(ctx.agent.config.sitesRoot, site.slug) };
}

const occupy = async (c: Client, mb: number, name = 'ocupado.bin') => {
  const fh = await fs.open(path.join(c.dir, 'public_html', name), 'w');
  await fh.truncate(mb * MB);
  await fh.close();
};

const start = (c: Client, name: string, size: number, extra: object = {}) => call(c.s, 'POST', '/files/uploads', { siteId: c.siteId, path: 'public_html', name, size, ...extra });

const put = (c: Client, id: string, offset: number, data: Buffer, sha = createHash('sha256').update(data).digest('hex')) =>
  ctx.app.inject({ method: 'PUT', url: `/api/files/uploads/${id}?offset=${offset}`, headers: { ...authed(c.s), 'content-type': 'application/octet-stream', 'x-chunk-sha256': sha }, payload: data });

let gb1: Client;
let gb5: Client;
let full: Client;

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  gb1 = await client('basico', 1024);
  gb5 = await client('profesional', 5120);
  full = await client('ilimitado', null);
}, 60_000);
afterAll(async () => ctx?.close());

describe('cuota de almacenamiento en las subidas', () => {
  it.each([
    ['1 GB con 300 MB ocupados', () => gb1, 300, 724],
    ['5 GB con 1 GB ocupado', () => gb5, 1024, 4096],
  ])('%s admite hasta lo que queda y nada más', async (_n, get, used, free) => {
    const c = get();
    await occupy(c, used);
    const over = await start(c, 'grande.zip', free * MB + 1);
    expect(over.statusCode, over.body).toBe(403);
    expect(over.json().error.code).toBe('QUOTA_EXCEEDED');
    const fits = await start(c, 'grande.zip', free * MB - MB);
    expect(fits.statusCode, fits.body).toBe(201);
    await call(c.s, 'DELETE', `/files/uploads/${fits.json().id}`);
  });

  it('un plan ilimitado no tiene tope propio: solo el disco', async () => {
    const r = await start(full, 'enorme.iso', 3 * 1024 * MB);
    expect(r.statusCode, r.body).toBe(201);
    await call(full.s, 'DELETE', `/files/uploads/${r.json().id}`);
    const none = await start(full, 'imposible.iso', 2 ** 50);
    expect(none.statusCode, none.body).toBe(507);
  });

  it('varias subidas simultáneas no pueden sumar más que la cuota', async () => {
    const results = await Promise.all([1, 2, 3].map((i) => start(gb1, `p${i}.bin`, 300 * MB)));
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 201, 403]);
    for (const r of results) if (r.statusCode === 201) await call(gb1.s, 'DELETE', `/files/uploads/${r.json().id}`);
  });

  it('el administrador tampoco puede pasar la cuota de la cuenta', async () => {
    const r = await call(admin, 'POST', '/files/uploads', { siteId: gb1.siteId, path: 'public_html', name: 'x.bin', size: 800 * MB });
    expect(r.statusCode, r.body).toBe(403);
  });
});

describe('subida por fragmentos', () => {
  const data = Buffer.alloc(CHUNK + 1234, 7);
  data.write('inicio');

  it('reconstruye el archivo, rechaza fragmentos dañados y se reanuda', async () => {
    const a = (await start(full, 'video.bin', data.length, { fingerprint: 'f1' })).json();
    expect(a).toMatchObject({ received: 0, chunkSize: CHUNK });
    expect((await put(full, a.id, 0, data.subarray(0, CHUNK), '0'.repeat(64))).json().error.code).toBe('CHECKSUM');
    expect((await put(full, a.id, 0, data.subarray(0, CHUNK))).json()).toEqual({ received: CHUNK, done: false });
    // Volver a elegir el mismo archivo continúa donde quedó.
    expect((await start(full, 'video.bin', data.length, { fingerprint: 'f1' })).json()).toMatchObject({ id: a.id, received: CHUNK });
    expect((await put(full, a.id, 0, data.subarray(0, 10))).statusCode).toBe(409);
    const end = await put(full, a.id, CHUNK, data.subarray(CHUNK));
    expect(end.json(), end.body).toEqual({ received: data.length, done: true });
    expect(Buffer.compare(await fs.readFile(path.join(full.dir, 'public_html/video.bin')), data)).toBe(0);
    expect((await fs.readdir(path.join(full.dir, 'public_html'))).filter((n) => n.startsWith('.dp-'))).toEqual([]);
    expect((await start(full, 'video.bin', 5)).statusCode).toBe(409);
  });

  it('otra cuenta no puede continuar ni cancelar una subida ajena, ni subir a un sitio ajeno', async () => {
    const a = (await start(full, 'privado.bin', 10)).json();
    expect((await put(gb1, a.id, 0, Buffer.alloc(10))).statusCode).toBe(404);
    expect((await call(gb1.s, 'DELETE', `/files/uploads/${a.id}`)).statusCode).toBe(404);
    expect((await start({ ...gb1, siteId: full.siteId }, 'x', 1)).statusCode).toBe(404);
    expect((await call(gb1.s, 'POST', '/files/uploads', { siteId: gb1.siteId, path: '../..', name: 'x', size: 1 })).statusCode).toBe(422);
    await call(full.s, 'DELETE', `/files/uploads/${a.id}`);
  });

  it('si la cuenta se llena por otra vía, el último fragmento se rechaza y no queda nada', async () => {
    const c = await client('lleno', 10);
    const a = (await start(c, 'f.bin', 2 * MB)).json();
    await occupy(c, 9);
    const r = await put(c, a.id, 0, Buffer.alloc(2 * MB));
    expect(r.statusCode, r.body).toBe(403);
    expect(await fs.readdir(path.join(c.dir, 'public_html'))).not.toContain('f.bin');
    expect((await ctx.db.query('SELECT 1 FROM disk_reservations WHERE id = $1', [a.id])).rows).toHaveLength(0);
  });
});

describe('administrador de archivos', () => {
  it('abre la raíz del sitio, con public_html como una carpeta más', async () => {
    for (const s of [full.s, admin]) {
      const r = await call(s, 'GET', `/files/list?siteId=${full.siteId}&path=`);
      const names = r.json().entries.map((e: { name: string }) => e.name);
      expect(names).toEqual(expect.arrayContaining(['logs', 'public_html']));
      expect(names).not.toContain('index.html');
    }
  });

  it('en la raíz se crean y eliminan carpetas propias, no las del sistema', async () => {
    const op = (url: string, p: string) => call(full.s, 'POST', url, { siteId: full.siteId, path: p });
    expect((await op('/files/mkdir', 'documentos')).statusCode).toBe(200);
    expect((await op('/files/mkdir', 'logs')).statusCode).toBe(400);
    expect((await op('/files/delete', 'public_html')).statusCode).toBe(400);
    expect((await op('/files/delete', 'documentos')).statusCode).toBe(200);
  });

  it('guardar algo más pequeño se permite con la cuota llena; algo mayor no', async () => {
    const c = await client('justo', 2);
    const write = (content: string) => call(c.s, 'PUT', '/files/write', { siteId: c.siteId, path: 'public_html/n.txt', content });
    expect((await write('x'.repeat(1000))).statusCode).toBe(200);
    await occupy(c, 3);
    expect((await write('corto')).statusCode).toBe(200);
    expect((await write('x'.repeat(5000))).statusCode).toBe(403);
    // Copiar también respeta la cuota.
    expect((await call(c.s, 'POST', '/files/copy', { siteId: c.siteId, path: 'public_html/ocupado.bin', dest: 'public_html/c.bin' })).statusCode).toBe(403);
  });
});

describe('límites de PHP', () => {
  it('no cambian con las cuotas ni limitan las subidas del administrador de archivos', async () => {
    const plan = await call(admin, 'POST', '/plans', { name: 'PHP 128', diskMb: 1024, maxUploadMb: 128 });
    await accountWithDomain(ctx.app, admin, { username: 'phpcorto', password: PW, planId: plan.json().id }, 'phpcorto.test');
    await passwordAccepted(ctx.app, 'phpcorto');
    const s = await login(ctx.app, 'phpcorto', PW);
    const siteId = (await call(s, 'GET', '/sites')).json()[0].id as string;
    const r = await call(s, 'POST', '/files/uploads', { siteId, path: 'public_html', name: 'g.zip', size: 500 * MB });
    expect(r.statusCode, r.body).toBe(201);
    const row = (await ctx.db.query<{ max_upload_mb: number; disk_mb: number }>('SELECT max_upload_mb, disk_mb FROM plans WHERE id = $1', [plan.json().id])).rows[0];
    expect(row).toEqual({ max_upload_mb: 128, disk_mb: 1024 });
  });
});

describe('vigilancia SFTP', () => {
  it('el agente recibe las cuentas con cuota y SFTP; las ilimitadas quedan fuera', async () => {
    for (const c of [gb1, full]) {
      const r = await call(c.s, 'POST', '/sftp', { username: 'web', siteId: c.siteId, generate: true });
      expect(r.statusCode, r.body).toBe(201);
    }
    const guard = JSON.parse(await fs.readFile(path.join(ctx.agent.config.stateDir, 'sftp-guard.json'), 'utf8')) as Array<{ quotaBytes: number; users: string[] }>;
    expect(guard).toHaveLength(1);
    expect(guard[0]).toMatchObject({ quotaBytes: 1024 * MB, users: ['basico_web'] });
  });
});

describe('carpetas según el tipo de sitio', () => {
  it.each([
    ['static', {}, ['logs', 'public_html']],
    ['php', {}, ['logs', 'public_html', 'tmp']],
    ['react', {}, ['logs', 'public_html']],
    ['laravel', {}, ['logs', 'public_html', 'tmp']],
    ['node', { appCommand: 'node server.js', appDir: 'mi-tienda' }, ['logs', 'public_html', 'tmp']],
    ['node', { appCommand: 'node server.js' }, ['logs', 'public_html', 'tmp']],
    ['python', { appCommand: 'venv/bin/gunicorn app:app' }, ['logs', 'public_html', 'tmp']],
    ['aspnet', { appCommand: 'dotnet Web.dll', dotnetVersion: '8' }, ['logs', 'public_html', 'tmp']],
    ['node', { appCommand: 'node server.js', appDir: 'deploy/api' }, ['logs', 'public_html', 'tmp']],
  ])('%s %o', async (type, extra, expected) => {
    const domain = `${type}${'appDir' in extra ? extra.appDir.replace(/\W/g, '') : ''}.carpetas.test`;
    const owner = (await ctx.db.query<{ id: string }>("SELECT a.id FROM accounts a JOIN users u ON u.id = a.user_id WHERE u.username = 'ilimitado'")).rows[0]!.id;
    const r = await call(admin, 'POST', '/sites', { domain, type, accountId: owner, ...(['php', 'laravel'].includes(type) ? { phpVersion: '8.3' } : {}), ...(['node', 'python', 'aspnet'].includes(type) ? { appPort: 13000 + Math.floor(Math.random() * 1000) } : {}), ...extra });
    expect(r.statusCode, r.body).toBe(201);
    const slug = (await ctx.db.query<{ slug: string }>('SELECT slug FROM sites WHERE domain = $1', [domain])).rows[0]!.slug;
    expect((await fs.readdir(path.join(ctx.agent.config.sitesRoot, slug))).sort()).toEqual(expected);
  });
});

describe('carpetas propias del usuario', () => {
  it('crea la que quiera, la aplicación usa esa ruta y avisa si todavía no existe', async () => {
    const owner = (await ctx.db.query<{ id: string }>("SELECT a.id FROM accounts a JOIN users u ON u.id = a.user_id WHERE u.username = 'ilimitado'")).rows[0]!.id;
    const r = await call(admin, 'POST', '/sites', { domain: 'propia.carpetas.test', type: 'node', appCommand: 'node server.js', appDir: 'Mi_Servidor.v2', appPort: 14999, accountId: owner });
    expect(r.statusCode, r.body).toBe(201);
    const { id, slug } = r.json() as { id: string; slug: string };
    const unit = () => fs.readFile(path.join(ctx.agent.config.sandboxDir, 'etc/systemd/system', `dogpanel-app-${slug}.service`), 'utf8');
    expect(await unit()).toMatch(/WorkingDirectory=.*\/Mi_Servidor\.v2\n/);

    const early = await call(admin, 'POST', `/sites/${id}/app/start`);
    expect(early.statusCode).toBeGreaterThanOrEqual(400);
    expect(early.json().error.message).toContain('Mi_Servidor.v2/ no existe');

    for (const name of ['Mi_Servidor.v2', 'app', 'deploy', 'cualquier-nombre']) {
      expect((await call(full.s, 'POST', '/files/mkdir', { siteId: id, path: name })).statusCode, name).toBe(200);
    }
    expect((await call(admin, 'POST', `/sites/${id}/app/start`)).statusCode).toBe(200);
    for (const appDir of ['public_html', 'public', 'logs', 'tmp/x', '../x', 'con espacio']) {
      expect((await call(admin, 'PATCH', `/sites/${id}`, { appDir })).statusCode, appDir).toBe(422);
    }
  });
});
