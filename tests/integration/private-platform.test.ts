import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PW, authed, login, startApi, type Session } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let basic: string;
let pro: string;
let retired: string;

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';
const req = (s: Session | null, method: Method, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  ctx.app.inject({ method, url: `/api${url}`, headers: { ...(s ? authed(s) : {}), ...headers }, payload: payload as object });
const ok = async <T = Record<string, unknown>>(s: Session, method: Method, url: string, payload?: unknown): Promise<T> => {
  const r = await req(s, method, url, payload);
  expect(r.statusCode, `${method} ${url} → ${r.body}`).toBeLessThan(300);
  return r.json() as T;
};
const PORTAL = { 'x-dogpanel-portal': 'public' };
const NEW_PW = 'Mi-Clave-Propia-2026!';

interface Created {
  account: { id: string; userId: string };
  temporaryPassword: string | null;
}

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  basic = (await ok<{ id: string }>(admin, 'POST', '/plans', { name: 'Básico', maxSites: 2 })).id;
  pro = (await ok<{ id: string }>(admin, 'POST', '/plans', { name: 'Pro', maxSites: 5, priceCents: 900 })).id;
  retired = (await ok<{ id: string }>(admin, 'POST', '/plans', { name: 'Antiguo' })).id;
  await ok(admin, 'PATCH', `/plans/${retired}`, { active: false });
}, 30_000);

afterAll(async () => ctx?.close());

describe('sin sesión', () => {
  it('solo se publica el estado, sin datos del servidor', async () => {
    const r = await req(null, 'GET', '/public/status');
    expect(r.json()).toEqual({ online: true });
  });

  it('no existe ninguna vía de registro ni de planes públicos', async () => {
    const attempts: Array<[Method, string]> = [
      ['POST', '/public/signup'], ['GET', '/public/plans'], ['GET', '/public/orders/' + 'a'.repeat(32)],
      ['POST', '/accounts'], ['POST', '/admins'], ['POST', '/my/services'], ['GET', '/plans'], ['GET', '/clients'],
    ];
    for (const [method, url] of attempts) {
      for (const headers of [{}, PORTAL]) {
        const r = await req(null, method, url, method === 'POST' ? { username: 'intruso', password: NEW_PW, planId: basic } : undefined, headers);
        expect([401, 403, 404], `${method} ${url} → ${r.statusCode}`).toContain(r.statusCode);
      }
    }
    expect((await ctx.app.db.query("SELECT 1 FROM users WHERE username = 'intruso'")).rows).toHaveLength(0);
  });

  it('el estado pasa a no disponible si el agente no responde', async () => {
    const other = await startApi();
    await other.agent.close();
    expect((await other.app.inject({ method: 'GET', url: '/api/public/status' })).json()).toEqual({ online: false });
    await other.app.close();
    await other.db.close();
  }, 30_000);
});

describe('alta de clientes desde la administración', () => {
  let clientId: string;
  let temp: string;

  it('genera una contraseña temporal que se muestra una sola vez y no se guarda en claro', async () => {
    const r = await ok<Created>(admin, 'POST', '/accounts', { username: 'maria', fullName: 'María Pérez', email: 'maria@ejemplo.com', planId: basic });
    // Crear la cuenta no crea dominios, sitios ni carpetas.
    expect((await ctx.app.db.query('SELECT 1 FROM sites')).rows).toHaveLength(0);
    temp = r.temporaryPassword!;
    clientId = r.account.userId;
    expect(temp).toHaveLength(16);
    const row = (await ctx.app.db.query<{ password_hash: string; must_change_password: boolean; full_name: string }>('SELECT password_hash, must_change_password, full_name FROM users WHERE id = $1', [clientId])).rows[0]!;
    expect(row.password_hash).not.toContain(temp);
    expect(row).toMatchObject({ must_change_password: true, full_name: 'María Pérez' });
    const logs = await ctx.app.db.query('SELECT * FROM audit_log');
    expect(JSON.stringify(logs.rows)).not.toContain(temp);
  });

  it('obliga a configurar el doble factor y a cambiar la contraseña antes de usar el portal', async () => {
    const maria = await login(ctx.app, 'maria', temp);
    expect((await req(maria, 'GET', '/sites')).json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    await ok(maria, 'POST', '/auth/change-password', { currentPassword: temp, newPassword: NEW_PW });
    await ok(maria, 'GET', '/sites');
    // El dominio lo registra la propia usuaria.
    await ok(maria, 'POST', '/domains', { siteId: null, name: 'maria.test', kind: 'domain' });
  });

  it('no asigna planes desactivados ni inexistentes', async () => {
    expect((await req(admin, 'POST', '/accounts', { username: 'otro', planId: retired })).statusCode).toBe(409);
    expect((await req(admin, 'POST', `/clients/${clientId}/services`, { planId: retired })).statusCode).toBe(409);
    expect((await req(admin, 'POST', `/clients/${clientId}/services`, { planId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);
  });

  it('asigna un segundo servicio al mismo cliente y modifica sus datos', async () => {
    const r = await ok<Created>(admin, 'POST', `/clients/${clientId}/services`, { planId: pro });
    expect(r.account.userId).toBe(clientId);
    expect((await req(admin, 'POST', `/clients/${clientId}/services`, { planId: pro, domain: 'x.test' })).statusCode).toBe(422);
    await ok(admin, 'POST', '/sites', { domain: 'maria-tienda.test', type: 'php', accountId: r.account.id });
    await ok(admin, 'PATCH', `/clients/${clientId}`, { fullName: 'María P. Soto' });
    const list = await ok<Array<{ id: string; fullName: string; email: string }>>(admin, 'GET', '/clients');
    expect(list.find((c) => c.id === clientId)).toMatchObject({ fullName: 'María P. Soto', email: 'maria@ejemplo.com' });
    const maria = await login(ctx.app, 'maria', NEW_PW);
    const mine = await ok<{ services: Array<{ planName: string }> }>(maria, 'GET', '/my/services');
    expect(mine.services.map((s) => s.planName).sort()).toEqual(['Básico', 'Pro']);
  });

  it('el cliente no puede gestionar clientes, planes ni cambiarse el plan', async () => {
    const maria = await login(ctx.app, 'maria', NEW_PW);
    const forbidden: Array<[Method, string, unknown?]> = [
      ['GET', '/clients'], ['PATCH', `/clients/${clientId}`, { fullName: 'x' }], ['POST', `/clients/${clientId}/services`, { planId: pro }],
      ['POST', `/clients/${clientId}/password`, {}], ['POST', `/clients/${clientId}/access`, { active: true }], ['DELETE', `/clients/${clientId}/sessions`],
      ['GET', '/plans'], ['POST', '/plans', { name: 'Mío' }], ['GET', '/accounts'], ['GET', '/updates'],
    ];
    for (const [method, url, body] of forbidden) expect((await req(maria, method, url, body)).statusCode, `${method} ${url}`).toBe(403);
  });

  it('restablecer la contraseña cierra las sesiones y obliga a cambiarla', async () => {
    const before = await login(ctx.app, 'maria', NEW_PW);
    const r = await ok<{ temporaryPassword: string }>(admin, 'POST', `/clients/${clientId}/password`, {});
    expect((await req(before, 'GET', '/sites')).statusCode).toBe(401);
    expect((await req(null, 'POST', '/auth/login', { username: 'maria', password: NEW_PW }, PORTAL)).statusCode).toBe(401);
    const after = await login(ctx.app, 'maria', r.temporaryPassword);
    expect((await req(after, 'GET', '/sites')).json().error.code).toBe('PASSWORD_CHANGE_REQUIRED');
    temp = r.temporaryPassword;
  });

  it('suspender cierra el acceso; activar lo devuelve; los sitios se detienen solo si se pide', async () => {
    const sites = async () => (await ctx.app.db.query<{ enabled: boolean }>("SELECT enabled FROM sites WHERE domain LIKE 'maria%' ORDER BY domain")).rows.map((s) => s.enabled);
    const session = await login(ctx.app, 'maria', temp);
    await ok(admin, 'POST', `/clients/${clientId}/access`, { active: false });
    expect((await req(session, 'GET', '/auth/me')).statusCode).toBe(401);
    expect((await req(null, 'POST', '/auth/login', { username: 'maria', password: temp }, PORTAL)).statusCode).toBe(401);
    expect(await sites()).toEqual([true, true]);
    await ok(admin, 'POST', `/clients/${clientId}/access`, { active: true });
    await login(ctx.app, 'maria', temp);
    await ok(admin, 'POST', `/clients/${clientId}/access`, { active: false, stopSites: true, reason: 'Falta de pago' });
    expect(await sites()).toEqual([false, false]);
  });

  it('las rutas de clientes no alcanzan al personal', async () => {
    const id = (await ctx.app.db.query<{ id: string }>("SELECT id FROM users WHERE username = 'admin'")).rows[0]!.id;
    expect((await req(admin, 'POST', `/clients/${id}/password`, {})).statusCode).toBe(404);
    expect((await req(admin, 'POST', `/clients/${id}/access`, { active: false })).statusCode).toBe(404);
  });
});

describe('actualizaciones de un motor de base de datos', () => {
  it('avisa de las bases sin copia reciente (gestor de paquetes simulado)', async () => {
    const agent = ctx.app.agent;
    const real = agent.call.bind(agent);
    agent.call = (async (action: string, params: unknown, opts: unknown) =>
      action === 'updates.preview'
        ? { upgrade: [{ name: 'mariadb-server', from: '10.11.1', to: '10.11.2' }], remove: [], services: ['mariadb'], reboot: false, database: true, blocked: [] }
        : real(action as never, params as never, opts as never)) as typeof agent.call;
    try {
      await ctx.app.db.query("INSERT INTO databases (engine, name) VALUES ('mariadb','con_copia'), ('mariadb','sin_copia'), ('postgresql','con_copia')");
      await ctx.app.db.query(`INSERT INTO backups (kind, status, databases) VALUES ('manual','completed','[{"engine":"mariadb","name":"con_copia"}]'::jsonb), ('manual','failed','[{"engine":"mariadb","name":"sin_copia"}]'::jsonb)`);
      const plan = await ok(admin, 'POST', '/updates/preview', { packages: ['mariadb-server'] });
      expect(plan.backups).toEqual({ databases: 3, withoutRecent: ['sin_copia (mariadb)', 'con_copia (postgresql)'] });
      expect((await req(admin, 'POST', '/updates/apply', { packages: ['mariadb-server'] })).json().error.code).toBe('BACKUP_REQUIRED');
    } finally {
      agent.call = real as typeof agent.call;
    }
  });
});
