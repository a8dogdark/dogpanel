import { mkdtemp, cp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PERMISSIONS, ADMIN_PROFILES, profileOf, staffUiPermissions, type AdminDTO, type AdminProfile } from '@dogpanel/shared';
import { createDb, migrate } from '../../apps/api/src/db';
import { ADMIN_RULES } from '../../apps/api/src/lib/admin-access';
import { ADMIN_PW, authed, login, passwordAccepted, passwordStep, startApi, type Session } from './helpers';

const PW = 'Personal-Seguro-2026!';
const OTHER_PW = 'Personal-Nuevo-2026!';
const MIGRATIONS = path.resolve(import.meta.dirname, '../../database/migrations');

let ctx: Awaited<ReturnType<typeof startApi>>;
let root: Session;
let support: Session;
let tech: Session;
let reader: Session;
let planId: string;
let accountId: string;
let clientUserId: string;
let siteId: string;
const ids: Record<string, string> = {};

const call = (s: Session | null, method: string, url: string, payload?: unknown) =>
  ctx.app.inject({ method: method as 'GET', url: `/api${url}`, headers: s ? authed(s) : {}, ...(payload !== undefined ? { payload: payload as object } : {}) });

const form = (username: string, permissions: readonly string[], extra: object = {}) => ({
  firstName: 'Nombre', lastName: 'Apellido', username, email: `${username}@example.com`, password: PW, passwordConfirm: PW,
  mustChangePassword: false, permissions: [...permissions], currentPassword: ADMIN_PW, ...extra,
});

async function make(username: string, profile: AdminProfile): Promise<Session> {
  const r = await call(root, 'POST', '/admins', form(username, ADMIN_PROFILES[profile].permissions));
  expect(r.statusCode, r.body).toBe(201);
  ids[username] = (r.json() as AdminDTO).id;
  return login(ctx.app, username, PW);
}

beforeAll(async () => {
  ctx = await startApi();
  root = await login(ctx.app, 'admin', ADMIN_PW);
  const plan = await call(root, 'POST', '/plans', { name: 'Base', maxSites: 5, maxSubdomains: 5, maxDatabases: 5, diskMb: 1024 });
  planId = plan.json().id;
  const acc = await call(root, 'POST', '/accounts', { username: 'cliente1', password: PW, planId });
  accountId = acc.json().account.id;
  clientUserId = acc.json().account.userId;
  const site = await call(root, 'POST', '/sites', { domain: 'cliente.test', type: 'php', accountId });
  siteId = site.json().id;
  ids.admin = ((await call(root, 'GET', '/admins')).json() as AdminDTO[])[0]!.id;
  support = await make('soporte', 'support');
  tech = await make('tecnico', 'technical');
  reader = await make('lectura', 'readonly');
});
afterAll(() => ctx.close());

describe('catálogo de permisos', () => {
  it('toda ruta protegida de administración tiene su regla', () => {
    const missing = [...ctx.app.protectedRoutes].filter((k) => !k.includes(' /my/') && !(k in ADMIN_RULES));
    expect(missing).toEqual([]);
  });
  it('no hay reglas para rutas que no existen', () => {
    // Los pasos de subida por partes admiten varios verbos: se comprueban por la ruta.
    const urls = new Set([...ctx.app.protectedRoutes].map((k) => k.split(' ')[1]));
    expect(Object.keys(ADMIN_RULES).filter((k) => !urls.has(k.split(' ')[1]))).toEqual([]);
  });
  it('los perfiles son solo listas de permisos existentes', () => {
    for (const [key, p] of Object.entries(ADMIN_PROFILES)) {
      expect(p.permissions.every((x) => ADMIN_PERMISSIONS.includes(x)), key).toBe(true);
      expect(profileOf(p.permissions)).toBe(key);
    }
    expect(profileOf(['clients.view'])).toBeNull();
    expect(staffUiPermissions([])).toEqual(['dashboard:read', 'tasks:read']);
  });
});

describe('alta y edición', () => {
  it('la cuenta principal se conserva y es la única', async () => {
    const list = (await call(root, 'GET', '/admins')).json() as AdminDTO[];
    expect(list.filter((a) => a.primary).map((a) => a.username)).toEqual(['admin']);
    expect(list).toHaveLength(4);
    expect(list.find((a) => a.username === 'soporte')).toMatchObject({ primary: false, firstName: 'Nombre', lastName: 'Apellido', isActive: true });
  });
  it('crear un administrador no crea un cliente ni un servicio', async () => {
    const clients = (await call(root, 'GET', '/clients')).json() as unknown[];
    expect(clients).toHaveLength(1);
    expect((await ctx.db.query('SELECT 1 FROM accounts')).rows).toHaveLength(1);
  });
  it('no guarda la contraseña en claro ni la anota', async () => {
    const u = (await ctx.db.query<{ password_hash: string }>("SELECT password_hash FROM users WHERE username = 'soporte'")).rows[0]!;
    expect(u.password_hash).not.toContain(PW);
    const log = JSON.stringify((await ctx.db.query('SELECT * FROM audit_log')).rows);
    for (const secret of [PW, ADMIN_PW, u.password_hash]) expect(log).not.toContain(secret);
  });
  it('valida usuario y correo únicos, confirmación, fortaleza y vacíos', async () => {
    const p = ADMIN_PROFILES.support.permissions;
    const cases: Array<[object, number]> = [
      [form('soporte', p, { email: 'otro@example.com' }), 409],
      [form('cliente1', p, { email: 'otro@example.com' }), 409],
      [form('nuevo1', p, { email: 'soporte@example.com' }), 409],
      [form('nuevo1', p, { passwordConfirm: 'distinta' }), 400],
      [form('nuevo1', p, { password: 'corta', passwordConfirm: 'corta' }), 400],
      [form('nuevo1', p, { password: '', passwordConfirm: '' }), 422],
      [form('nuevo1', p, { email: 'no-es-correo' }), 422],
      [form('nuevo1', p, { permissions: ['todo.todo'] }), 422],
      [form('nuevo1', p, { role: 'admin' }), 422],
      [form('nuevo1', p, { currentPassword: undefined }), 400],
      [form('nuevo1', p, { currentPassword: 'mala' }), 400],
    ];
    for (const [body, status] of cases) {
      const r = await call(root, 'POST', '/admins', body);
      expect(r.statusCode, `${JSON.stringify(body)} → ${r.body}`).toBe(status);
    }
    expect((await ctx.db.query("SELECT 1 FROM users WHERE username = 'nuevo1'")).rows).toHaveLength(0);
  });
});

describe('permisos aplicados en la API', () => {
  const allowed = async (s: Session, method: string, url: string, body?: unknown) => {
    const r = await call(s, method, url, body);
    expect(r.statusCode, `${method} ${url} → ${r.body}`).not.toBe(403);
    return r;
  };
  const denied = async (s: Session, method: string, url: string, body?: unknown) => {
    const r = await call(s, method, url, body);
    expect(r.statusCode, `${method} ${url} → ${r.body}`).toBe(403);
    expect(r.json().error.code).toBe('FORBIDDEN');
  };

  it('/auth/me entrega solo lo marcado', async () => {
    const me = (await call(support, 'GET', '/auth/me')).json();
    expect(me.user.role).toBe('staff');
    expect([...me.adminPermissions].sort()).toEqual([...ADMIN_PROFILES.support.permissions].sort());
    expect(me.permissions).toContain('accounts:read');
    for (const p of ['services:control', 'software:write', 'files:read', 'users:read', 'audit:read']) expect(me.permissions).not.toContain(p);
  });

  it('soporte: atiende clientes y consulta dominios, sin operaciones del servidor', async () => {
    await allowed(support, 'GET', '/clients');
    await allowed(support, 'GET', '/sites');
    await allowed(support, 'GET', '/domains');
    await allowed(support, 'PATCH', `/clients/${clientUserId}`, { fullName: 'Cliente Uno' });
    await allowed(support, 'PATCH', `/accounts/${accountId}`, { notes: 'llamó', planId });
    await denied(support, 'POST', '/accounts', { username: 'x2', password: PW, planId });
    await denied(support, 'DELETE', `/accounts/${accountId}`, { confirm: 'cliente1' });
    await denied(support, 'POST', `/accounts/${accountId}/suspend`, {});
    await denied(support, 'POST', `/clients/${clientUserId}/access`, { active: false });
    await denied(support, 'POST', '/sites', { domain: 'otro.test', type: 'php', accountId });
    await denied(support, 'DELETE', `/sites/${siteId}`);
    await denied(support, 'POST', '/services/nginx/restart');
    await denied(support, 'POST', '/software/install', { component: 'php' });
    await denied(support, 'GET', `/files/list?siteId=${siteId}&path=`);
    await denied(support, 'POST', '/panel-update/apply', { version: '9.9.9' });
    await denied(support, 'POST', '/security/firewall/rules', { port: 2222, protocol: 'tcp' });
  });

  it('técnico: gestiona sitios y servicios, no clientes ni planes', async () => {
    await allowed(tech, 'GET', `/files/list?siteId=${siteId}&path=`);
    await allowed(tech, 'POST', `/sites/${siteId}/disable`);
    await allowed(tech, 'POST', `/sites/${siteId}/enable`);
    await allowed(tech, 'GET', '/services');
    await allowed(tech, 'GET', '/software');
    await denied(tech, 'GET', '/clients');
    await denied(tech, 'POST', '/plans', { name: 'Nuevo' });
    await denied(tech, 'PATCH', `/plans/${planId}`, { diskMb: 99999 });
    await denied(tech, 'POST', '/software/install', { component: 'php' });
    await denied(tech, 'POST', '/panel-update/check');
    await denied(tech, 'POST', `/clients/${clientUserId}/password`, {});
    await denied(tech, 'GET', '/audit');
    await denied(tech, 'GET', '/admins');
  });

  it('solo lectura: consulta y no modifica nada', async () => {
    for (const url of ['/clients', '/sites', '/domains', '/plans', '/software', '/services'.replace('/services', '/security/firewall'), '/dashboard', '/databases']) await allowed(reader, 'GET', url);
    // Ninguna ruta que modifique algo se le permite.
    const fill = (u: string) => u.replace('/sites/:id', `/sites/${siteId}`).replace('/clients/:id', `/clients/${clientUserId}`).replace('/accounts/:id', `/accounts/${accountId}`).replace(/:\w+/g, '11111111-1111-1111-1111-111111111111');
    const readOnlyPosts = new Set(['POST /ssl/:id/refresh', 'POST /webserver/test', 'POST /backups/:id/verify', 'POST /accounts/:id/refresh-usage']);
    for (const key of ctx.app.protectedRoutes) {
      const [method, url] = key.split(' ') as [string, string];
      if (method === 'GET' || url.startsWith('/my/') || readOnlyPosts.has(key)) continue;
      const r = await call(reader, method, fill(url), {});
      expect(r.statusCode, `${key} → ${r.body}`).toBe(403);
    }
  });

  it('sin permisos marcados no hay acceso a ningún módulo', async () => {
    const r = await call(root, 'POST', '/admins', form('vacio', []));
    ids.vacio = r.json().id;
    const s = await login(ctx.app, 'vacio', PW);
    for (const url of ['/clients', '/sites', '/domains', '/plans', '/software', '/services', '/audit', '/admins', '/databases']) await denied(s, 'GET', url);
    const dash = (await call(s, 'GET', '/dashboard')).json();
    expect(dash).toMatchObject({ info: null, metrics: null, services: [], activity: [], counts: { sites: 0 } });
    // Sí puede gestionar su propia sesión.
    await allowed(s, 'GET', '/auth/sessions');
  });

  it('las reglas miran lo que pide el cuerpo de la petición', async () => {
    const set = (permissions: string[]) => call(root, 'PATCH', `/admins/${ids.vacio}`, { permissions, currentPassword: ADMIN_PW });
    await set(['plans.edit']);
    const s = await login(ctx.app, 'vacio', PW);
    await allowed(s, 'PATCH', `/plans/${planId}`, { name: 'Base renombrado', diskMb: 1024 });
    await denied(s, 'PATCH', `/plans/${planId}`, { diskMb: 2048 });
    await set(['clients.edit']);
    await allowed(s, 'PATCH', `/accounts/${accountId}`, { notes: 'x' });
    await denied(s, 'PATCH', `/accounts/${accountId}`, { password: OTHER_PW });
    const other = (await call(root, 'POST', '/plans', { name: 'Grande' })).json().id;
    await denied(s, 'PATCH', `/accounts/${accountId}`, { planId: other });
    await set(['software.install', 'software.webserver']);
    await denied(s, 'POST', '/software/install', { component: 'php' });
    await allowed(s, 'POST', '/software/install', { component: 'nginx' });
  });

  it('un cambio de permisos se aplica a la sesión abierta', async () => {
    await call(root, 'PATCH', `/admins/${ids.vacio}`, { permissions: ['clients.view'], currentPassword: ADMIN_PW });
    const s = await login(ctx.app, 'vacio', PW);
    await allowed(s, 'GET', '/clients');
    await call(root, 'PATCH', `/admins/${ids.vacio}`, { permissions: [], currentPassword: ADMIN_PW });
    await denied(s, 'GET', '/clients');
  });

  it('nadie salvo la cuenta principal gestiona administradores ni se da permisos', async () => {
    const full = await make('completo', 'full');
    await allowed(full, 'GET', '/admins');
    const attempts: Array<[string, string, unknown?]> = [
      ['POST', '/admins', form('intruso', ADMIN_PERMISSIONS, { currentPassword: PW })],
      ['PATCH', `/admins/${ids.completo}`, { permissions: [...ADMIN_PERMISSIONS], currentPassword: PW }],
      ['PATCH', `/admins/${ids.admin}`, { email: 'robado@example.com' }],
      ['PATCH', `/admins/${ids.soporte}`, { isActive: false, currentPassword: PW }],
      ['POST', `/admins/${ids.admin}/password`, { password: OTHER_PW, passwordConfirm: OTHER_PW, currentPassword: PW }],
      ['DELETE', `/admins/${ids.admin}`, { currentPassword: PW }],
      ['DELETE', `/admins/${ids.soporte}/sessions`],
    ];
    for (const [m, u, b] of attempts) await denied(full, m, u, b);
    const mine = (await call(full, 'GET', '/mfa/users')).json() as Array<{ id: string; role: string }>;
    const principal = mine.find((u) => u.role === 'admin')!;
    const r = await call(full, 'POST', `/mfa/users/${principal.id}/reset`, { password: PW, code: '000000', reason: 'quiero entrar' });
    expect(r.statusCode).toBe(403);
    expect((await ctx.db.query("SELECT 1 FROM users WHERE username = 'intruso'")).rows).toHaveLength(0);
  });

  it('exige el token CSRF y una sesión', async () => {
    const noCsrf = await ctx.app.inject({ method: 'PATCH', url: `/api/clients/${clientUserId}`, headers: { cookie: support.cookie }, payload: { fullName: 'x' } });
    expect(noCsrf.statusCode).toBe(403);
    expect((await call(null, 'GET', '/admins')).statusCode).toBe(401);
  });

  it('los clientes siguen igual y no llegan a la administración', async () => {
    await passwordAccepted(ctx.app, 'cliente1');
    const c = await login(ctx.app, 'cliente1', PW);
    expect((await call(c, 'GET', '/sites')).statusCode).toBe(200);
    expect((await call(c, 'GET', '/my/overview')).statusCode).toBe(200);
    for (const url of ['/admins', '/clients', '/audit']) expect((await call(c, 'GET', url)).statusCode, url).toBe(403);
  });
});

describe('cuenta principal protegida', () => {
  it('no se elimina, desactiva ni pierde permisos', async () => {
    const attempts: Array<[string, string, unknown?]> = [
      ['DELETE', `/admins/${ids.admin}`, { currentPassword: ADMIN_PW }],
      ['PATCH', `/admins/${ids.admin}`, { isActive: false, currentPassword: ADMIN_PW }],
      ['PATCH', `/admins/${ids.admin}`, { permissions: [], currentPassword: ADMIN_PW }],
      ['POST', `/admins/${ids.admin}/password`, { password: OTHER_PW, passwordConfirm: OTHER_PW, currentPassword: ADMIN_PW }],
      ['DELETE', `/admins/${ids.admin}/sessions`],
    ];
    for (const [m, u, b] of attempts) expect((await call(root, m, u, b)).statusCode, `${m} ${u}`).toBe(409);
    expect((await call(root, 'PATCH', `/admins/${ids.admin}`, { firstName: 'Dueño', email: 'dueno@example.com' })).statusCode).toBe(200);
  });
  it('la base de datos impide desactivarla o crear otra', async () => {
    await expect(ctx.db.query("UPDATE users SET is_active = false WHERE role = 'admin'")).rejects.toThrow();
    await expect(ctx.db.query("UPDATE users SET role = 'admin' WHERE username = 'soporte'")).rejects.toThrow();
  });
});

describe('sesiones', () => {
  it('son independientes y se cierran por separado', async () => {
    const a = await login(ctx.app, 'soporte', PW);
    const b = await login(ctx.app, 'soporte', PW);
    expect((await call(a, 'POST', '/auth/logout')).statusCode).toBe(200);
    expect((await call(a, 'GET', '/clients')).statusCode).toBe(401);
    expect((await call(b, 'GET', '/clients')).statusCode).toBe(200);
    expect((await call(tech, 'GET', '/sites')).statusCode).toBe(200);
  });
  it('desactivar corta las sesiones abiertas e impide entrar', async () => {
    expect((await call(root, 'PATCH', `/admins/${ids.soporte}`, { isActive: false, currentPassword: ADMIN_PW })).statusCode).toBe(200);
    expect((await call(support, 'GET', '/clients')).statusCode).toBe(401);
    await expect(passwordStep(ctx.app, 'soporte', PW)).rejects.toThrow('401');
    await call(root, 'PATCH', `/admins/${ids.soporte}`, { isActive: true, currentPassword: ADMIN_PW });
    expect((await passwordStep(ctx.app, 'soporte', PW)).mfa).toBe('verify');
  });
  it('restablecer la contraseña cierra sus sesiones y solo vale la nueva', async () => {
    const r = await call(root, 'POST', `/admins/${ids.tecnico}/password`, { password: OTHER_PW, passwordConfirm: OTHER_PW, mustChangePassword: false, currentPassword: ADMIN_PW });
    expect(r.statusCode, r.body).toBe(200);
    expect((await call(tech, 'GET', '/sites')).statusCode).toBe(401);
    await expect(passwordStep(ctx.app, 'tecnico', PW)).rejects.toThrow('401');
    await login(ctx.app, 'tecnico', OTHER_PW);
  });
  it('eliminar corta el acceso y conserva su actividad', async () => {
    expect((await call(root, 'DELETE', `/admins/${ids.lectura}`, { currentPassword: ADMIN_PW })).statusCode).toBe(200);
    expect((await call(reader, 'GET', '/clients')).statusCode).toBe(401);
    expect((await ctx.db.query("SELECT 1 FROM audit_log WHERE username = 'lectura'")).rows.length).toBeGreaterThan(0);
  });
});

describe('registro de actividad', () => {
  it('identifica a quién hizo cada cosa, también lo denegado y lo que falla', async () => {
    const rows = (await call(root, 'GET', '/audit?admins=1&limit=500')).json() as Array<{ username: string; action: string; target: string; success: boolean }>;
    const has = (username: string, action: string, success = true) => rows.some((r) => r.username === username && r.action === action && r.success === success);
    expect(has('admin', 'admins.create')).toBe(true);
    expect(has('admin', 'admins.update')).toBe(true);
    expect(has('admin', 'admins.password_reset')).toBe(true);
    expect(has('admin', 'admins.delete')).toBe(true);
    expect(has('admin', 'accounts.create')).toBe(true);
    expect(has('soporte', 'clients.update')).toBe(true);
    expect(has('soporte', 'auth.login')).toBe(true);
    expect(has('soporte', 'auth.logout')).toBe(true);
    expect(has('tecnico', 'sites.disable') || rows.some((r) => r.username === 'tecnico' && /sites/.test(r.action))).toBe(true);
    expect(rows.some((r) => r.username === 'soporte' && r.action === 'auth.denied' && !r.success)).toBe(true);
    expect(rows.every((r) => r.username !== 'cliente1')).toBe(true);
    expect(JSON.stringify(rows)).not.toContain(PW);
    expect(JSON.stringify(rows)).not.toContain(OTHER_PW);
  });
  it('se consulta solo con permiso y no se puede modificar por la API', async () => {
    const s = await login(ctx.app, 'soporte', PW);
    expect((await call(s, 'GET', '/audit')).statusCode).toBe(403);
    const full = await login(ctx.app, 'completo', PW);
    expect((await call(full, 'GET', '/audit')).statusCode).toBe(200);
    for (const method of ['PATCH', 'PUT', 'POST']) expect((await call(full, method, '/audit', {})).statusCode).toBe(404);
    // Borrar el historial no es delegable: ni un administrador con todos los permisos.
    expect((await call(full, 'DELETE', '/audit', { all: true })).statusCode).toBe(403);
  });
});

describe('migración desde una instalación existente', () => {
  it('conserva la cuenta principal, sus credenciales y el acceso del personal anterior', async () => {
    const old = await mkdtemp(path.join(os.tmpdir(), 'dp-mig-'));
    for (const f of await readdir(MIGRATIONS)) if (f < '016') await cp(path.join(MIGRATIONS, f), path.join(old, f));
    const db = await createDb('pglite:memory');
    try {
      await migrate(db, old);
      const add = (username: string, role: string, days: number, active = true) =>
        db.query("INSERT INTO users (username, role, password_hash, is_active, created_at) VALUES ($1, $2, 'hash-' || $1::text, $3, now() - ($4::text || ' days')::interval)", [username, role, active, String(days)]);
      await add('primero', 'admin', 100);
      await add('segundo', 'admin', 50);
      await add('operador', 'operator', 40);
      await add('visor', 'viewer', 30);
      await add('unCliente', 'client', 200);
      await db.query("INSERT INTO audit_log (user_id, username, action) SELECT id, username, 'x' FROM users");
      expect(await migrate(db, MIGRATIONS)).toEqual(['016_admins.sql', '017_admin_tools.sql']);
      const users = (await db.query<{ username: string; role: string; password_hash: string; perms: string[] }>(
        "SELECT username, role, password_hash, COALESCE((SELECT array_agg(permission ORDER BY permission) FROM admin_permissions p WHERE p.user_id = u.id), '{}') AS perms FROM users u",
      )).rows;
      const by = Object.fromEntries(users.map((u) => [u.username, u]));
      expect(by.primero).toMatchObject({ role: 'admin', password_hash: 'hash-primero', perms: [] });
      expect(by.unCliente).toMatchObject({ role: 'client', perms: [] });
      expect(by.segundo!.role).toBe('staff');
      expect(by.segundo!.perms).toEqual([...ADMIN_PERMISSIONS].sort());
      expect(by.operador!.perms).toContain('files.manage');
      expect(by.operador!.perms).not.toContain('software.install');
      expect(by.operador!.perms).not.toContain('clients.view');
      expect(by.visor!.perms.filter((p) => /manage|create|edit|delete/.test(p))).toEqual([]);
      for (const u of users) expect(u.perms.every((p) => (ADMIN_PERMISSIONS as string[]).includes(p))).toBe(true);
      expect((await db.query("SELECT actor_role FROM audit_log WHERE username = 'primero'")).rows[0]).toEqual({ actor_role: 'admin' });
    } finally {
      await db.close();
      await rm(old, { recursive: true, force: true });
    }
  });
});
