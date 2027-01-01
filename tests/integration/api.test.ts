import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PW, authed, login, startApi, type Session, ownerAccount } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
});
afterAll(async () => ctx?.close());

const inject = (method: string, url: string, s: Session | null, payload?: unknown) =>
  ctx.app.inject({ method: method as 'GET', url, headers: s ? authed(s) : {}, payload: payload as object });

describe('salud y autenticación', () => {
  it('health público', async () => {
    const r = await inject('GET', '/api/health', null);
    expect(r.json()).toMatchObject({ ok: true, db: true, agent: true });
  });
  it('rutas protegidas sin sesión → 401', async () => {
    expect((await inject('GET', '/api/sites', null)).statusCode).toBe(401);
    expect((await inject('GET', '/api/dashboard', null)).statusCode).toBe(401);
  });
  it('cookie de sesión HttpOnly y SameSite=Strict', async () => {
    const r = await inject('POST', '/api/auth/login', null, { username: 'admin', password: ADMIN_PW });
    const c = r.cookies.find((x) => x.name === 'dp_session')!;
    expect(c.httpOnly).toBe(true);
    expect(c.sameSite).toBe('Strict');
  });
  it('credenciales incorrectas → 401 genérico', async () => {
    const r = await inject('POST', '/api/auth/login', null, { username: 'admin', password: 'mala' });
    expect(r.statusCode).toBe(401);
    const r2 = await inject('POST', '/api/auth/login', null, { username: 'noexiste', password: 'mala' });
    expect(r2.json().error.message).toBe(r.json().error.message);
  });
  it('CSRF obligatorio en peticiones mutantes', async () => {
    const r = await ctx.app.inject({ method: 'POST', url: '/api/sites', headers: { cookie: admin.cookie }, payload: { domain: 'x.test', type: 'static' } });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('CSRF');
  });
  it('cabeceras de seguridad', async () => {
    const r = await inject('GET', '/api/auth/me', admin);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['cache-control']).toBe('no-store');
    expect(String(r.headers['content-security-policy'])).toContain("default-src 'none'");
  });
});

describe('usuarios y RBAC', () => {
  let viewer: Session;
  const nuevo = (username: string, password: string, extra: object = {}) => ({
    firstName: 'Prueba', username, email: `${username}@example.com`, password, passwordConfirm: password, permissions: ['domains.view'], currentPassword: ADMIN_PW, ...extra,
  });
  it('crea un lector y exige cambio de contraseña', async () => {
    const r = await inject('POST', '/api/admins', admin, nuevo('lector', 'Visor-Seguro-2026!'));
    expect(r.statusCode).toBe(201);
    viewer = await login(ctx.app, 'lector', 'Visor-Seguro-2026!');
    expect((await inject('GET', '/api/sites', viewer)).json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    const ch = await inject('POST', '/api/auth/change-password', viewer, { currentPassword: 'Visor-Seguro-2026!', newPassword: 'Visor-Nuevo-2026!' });
    expect(ch.statusCode).toBe(200);
  });
  it('el lector puede leer pero no escribir', async () => {
    expect((await inject('GET', '/api/sites', viewer)).statusCode).toBe(200);
    const w = await inject('POST', '/api/sites', viewer, { domain: 'x.test', type: 'static' });
    expect(w.statusCode).toBe(403);
    expect(w.json().error.code).toBe('FORBIDDEN');
    expect((await inject('GET', '/api/admins', viewer)).statusCode).toBe(403);
    expect((await inject('GET', '/api/audit', viewer)).statusCode).toBe(403);
  });
  it('rechaza contraseñas débiles', async () => {
    const r = await inject('POST', '/api/admins', admin, nuevo('debil', 'password'));
    expect(r.statusCode).toBe(400);
  });
  it('protege la cuenta principal', async () => {
    const users = (await inject('GET', '/api/admins', admin)).json() as Array<{ id: string; username: string }>;
    const me = users.find((u) => u.username === 'admin')!;
    expect((await inject('DELETE', `/api/admins/${me.id}`, admin, { currentPassword: ADMIN_PW })).statusCode).toBe(409);
  });
  it('bloqueo tras intentos fallidos', async () => {
    await inject('POST', '/api/admins', admin, nuevo('victima', 'Clave-Segura-2026!', { mustChangePassword: false }));
    let last = 0;
    for (let i = 0; i < 9; i++) last = (await inject('POST', '/api/auth/login', null, { username: 'victima', password: `mala${i}` })).statusCode;
    expect(last).toBe(429);
    const ok = await inject('POST', '/api/auth/login', null, { username: 'victima', password: 'Clave-Segura-2026!' });
    expect(ok.statusCode).toBe(429);
  });
});

describe('sitios, dominios y módulos', () => {
  let siteId: string;
  let accountId: string;
  beforeAll(async () => {
    accountId = await ownerAccount(ctx.app, admin);
  });
  it('exige elegir el usuario propietario', async () => {
    const r = await inject('POST', '/api/sites', admin, { domain: 'sin-dueno.test', type: 'static' });
    expect(r.json().error.code).toBe('OWNER_REQUIRED');
    expect((await inject('POST', '/api/domains', admin, { name: 'sin-dueno.test', kind: 'domain' })).json().error.code).toBe('OWNER_REQUIRED');
  });
  it('crea un sitio', async () => {
    const r = await inject('POST', '/api/sites', admin, { accountId, domain: 'MiSitio.test', type: 'node', appPort: 3001, appCommand: 'node server.js' });
    expect(r.statusCode).toBe(201);
    const s = r.json();
    expect(s).toMatchObject({ domain: 'misitio.test', slug: 'misitio-test', status: 'active', systemUser: 'dp_misitio_test' });
    siteId = s.id;
  });
  it('rechaza duplicados y entradas inválidas', async () => {
    expect((await inject('POST', '/api/sites', admin, { accountId, domain: 'misitio.test', type: 'static' })).statusCode).toBe(409);
    expect((await inject('POST', '/api/sites', admin, { accountId, domain: 'bad;domain', type: 'static' })).statusCode).toBe(422);
    expect((await inject('POST', '/api/sites', admin, { accountId, domain: 'n.test', type: 'node' })).statusCode).toBe(422);
    expect((await inject('POST', '/api/sites', admin, { accountId, domain: 'n.test', type: 'node', appPort: 3001, appCommand: 'node a.js' })).statusCode).toBe(409);
  });
  it('vista previa de Nginx', async () => {
    const r = await inject('GET', `/api/sites/${siteId}/nginx`, admin);
    expect(r.json().config).toContain('proxy_pass http://127.0.0.1:3001;');
  });
  it('alias y subdominios', async () => {
    expect((await inject('POST', '/api/domains', admin, { siteId, name: 'www.misitio.test', kind: 'alias' })).statusCode).toBe(201);
    expect((await inject('POST', '/api/domains', admin, { siteId, name: 'otro.test', kind: 'subdomain' })).statusCode).toBe(400);
    const s = (await inject('GET', `/api/sites/${siteId}`, admin)).json();
    expect(s.aliases).toEqual(['www.misitio.test']);
  });
  it('registros DNS y exportación de zona', async () => {
    expect((await inject('POST', '/api/dns', admin, { zone: 'misitio.test', name: '@', type: 'A', value: '203.0.113.10', ttl: 3600 })).statusCode).toBe(201);
    expect((await inject('POST', '/api/dns', admin, { zone: 'misitio.test', name: '@', type: 'A', value: 'no-ip' })).statusCode).toBe(422);
    const z = await inject('GET', '/api/dns/export/misitio.test', admin);
    expect(z.body).toContain('@\t3600\tIN\tA\t203.0.113.10');
  });
  it('archivos a través de la API', async () => {
    expect((await inject('POST', '/api/files/mkdir', admin, { siteId, path: 'app' })).statusCode).toBe(200);
    const w = await inject('PUT', '/api/files/write', admin, { siteId, path: 'app/server.js', content: 'console.log(1)' });
    expect(w.statusCode).toBe(200);
    const r = await inject('GET', `/api/files/read?siteId=${siteId}&path=app/server.js`, admin);
    expect(r.json().content).toBe('console.log(1)');
    expect((await inject('GET', `/api/files/list?siteId=${siteId}&path=../..`, admin)).statusCode).toBe(422);
  });
  it('subida multipart y descarga binaria', async () => {
    const boundary = '----dogpaneltest';
    const content = Buffer.from([0x00, 0x01, 0xff, 0x10, 0x41]);
    const field = (n: string, v: string) => `--${boundary}\r\nContent-Disposition: form-data; name="${n}"\r\n\r\n${v}\r\n`;
    const body = Buffer.concat([
      Buffer.from(field('siteId', siteId) + field('path', 'public_html') + field('overwrite', 'false')),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="logo.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      content,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const up = await ctx.app.inject({
      method: 'POST',
      url: '/api/files/upload',
      headers: { ...authed(admin), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: body,
    });
    expect(up.statusCode).toBe(201);
    const dl = await inject('GET', `/api/files/download?siteId=${siteId}&path=public_html/logo.bin`, admin);
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-disposition']).toContain('logo.bin');
    expect(Buffer.compare(dl.rawPayload, content)).toBe(0);
    // Un archivo binario no se abre en el editor de texto.
    expect((await inject('GET', `/api/files/read?siteId=${siteId}&path=public_html/logo.bin`, admin)).statusCode).toBe(415);
    // Nombre de archivo con intento de path traversal.
    const evil = Buffer.concat([
      Buffer.from(field('siteId', siteId) + field('path', 'public_html')),
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="../../x.sh"\r\n\r\nx\r\n--${boundary}--\r\n`),
    ]);
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/files/upload',
      headers: { ...authed(admin), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: evil,
    });
    // El parser multipart reduce el nombre a su base: el archivo queda dentro de public_html/.
    expect(bad.statusCode).toBe(201);
    const list = (await inject('GET', `/api/files/list?siteId=${siteId}&path=public_html`, admin)).json();
    expect(list.entries.map((e: { name: string }) => e.name)).toContain('x.sh');
    const root = (await inject('GET', `/api/files/list?siteId=${siteId}&path=`, admin)).json();
    expect(root.entries.map((e: { name: string }) => e.name)).not.toContain('x.sh');
  });
  it('bases de datos (sandbox) y contraseña generada una sola vez', async () => {
    expect((await inject('POST', '/api/databases', admin, { engine: 'mariadb', name: 'tienda', siteId })).statusCode).toBe(201);
    expect((await inject('POST', '/api/databases', admin, { engine: 'mariadb', name: 'mysql' })).statusCode).toBe(422);
    const u = await inject('POST', '/api/databases/users', admin, { engine: 'mariadb', username: 'tienda_app', generate: true });
    expect(u.json().generatedPassword).toMatch(/.{24}/);
    const dbs = (await inject('GET', '/api/databases', admin)).json();
    const users = (await inject('GET', '/api/databases/users', admin)).json();
    expect((await inject('POST', `/api/databases/${dbs[0].id}/grants`, admin, { userId: users[0].id, privileges: 'all' })).statusCode).toBe(200);
    expect((await inject('DELETE', `/api/databases/${dbs[0].id}`, admin, { confirm: 'otra' })).statusCode).toBe(400);
  });
  it('cron con expresión validada', async () => {
    expect((await inject('POST', '/api/cron', admin, { siteId, schedule: '*/10 * * * *', command: 'node tarea.js' })).statusCode).toBe(201);
    expect((await inject('POST', '/api/cron', admin, { siteId, schedule: '99 * * * *', command: 'x' })).statusCode).toBe(422);
    const list = (await inject('GET', '/api/cron', admin)).json();
    expect(list[0].nextRunAt).toBeTruthy();
  });
  it('backup en segundo plano', async () => {
    const r = await inject('POST', '/api/backups', admin, { siteId, includeFiles: true, databaseIds: [] });
    const { taskId } = r.json();
    let status = 'running';
    for (let i = 0; i < 50 && status === 'running'; i++) {
      await new Promise((res) => setTimeout(res, 100));
      status = (await inject('GET', `/api/tasks/${taskId}`, admin)).json().status;
    }
    expect(status).toBe('succeeded');
    const b = (await inject('GET', '/api/backups', admin)).json()[0];
    expect(b.status).toBe('completed');
    expect((await inject('POST', `/api/backups/${b.id}/verify`, admin)).json().ok).toBe(true);
  });
  it('dashboard', async () => {
    const d = (await inject('GET', '/api/dashboard', admin)).json();
    expect(d.agentOnline).toBe(true);
    expect(d.counts.sites).toBe(1);
    expect(d.metrics.memory.total).toBeGreaterThan(0);
    expect(d.activity.length).toBeGreaterThan(0);
  });
  it('elimina el sitio con confirmación', async () => {
    expect((await inject('DELETE', `/api/sites/${siteId}`, admin, { confirm: 'otro' })).statusCode).toBe(400);
    expect((await inject('DELETE', `/api/sites/${siteId}`, admin, { confirm: 'misitio.test', deleteFiles: true })).statusCode).toBe(200);
    expect((await inject('GET', '/api/sites', admin)).json()).toEqual([]);
  });
  it('la auditoría registra las acciones', async () => {
    const a = (await inject('GET', '/api/audit?limit=200', admin)).json() as Array<{ action: string; success: boolean }>;
    const actions = a.map((x) => x.action);
    for (const x of ['auth.login', 'sites.create', 'sites.delete', 'databases.create', 'admins.create']) expect(actions).toContain(x);
    expect(a.some((x) => x.action === 'auth.login' && !x.success)).toBe(true);
  });
});
