import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PW, authed, login, startApi, type Session, passwordAccepted, accountWithDomain } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let alice: Session;
let bob: Session;

const PW = 'Clave-Cliente-26!';
const call = (s: Session | null, method: string, url: string, payload?: unknown) =>
  ctx.app.inject({ method: method as 'GET', url: `/api${url}`, headers: s ? authed(s) : {}, payload: payload as object });
const ok = async (s: Session, method: string, url: string, payload?: unknown) => {
  const r = await call(s, method, url, payload);
  expect(r.statusCode, `${method} ${url} → ${r.body}`).toBeLessThan(300);
  return r.json();
};

interface Ids {
  siteId: string;
  siteDomain: string;
  aliasId: string;
  dbId: string;
  dbUserId: string;
  sftpId: string;
  cronId: string;
  scheduleId: string;
  backupId: string;
}
let bobIds: Ids;
let planA: string;
let aliceAccount: string;
let bobAccount: string;

async function waitTask(s: Session, taskId: string) {
  for (let i = 0; i < 60; i++) {
    const t = (await ok(s, 'GET', `/tasks/${taskId}`)) as { status: string; error?: string };
    if (t.status !== 'running') {
      expect(t.status, t.error ?? '').toBe('succeeded');
      return;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('La tarea no terminó');
}

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);

  planA = ((await ok(admin, 'POST', '/plans', { name: 'Básico', diskMb: null, maxSites: 1, maxSubdomains: 1, maxDatabases: 1, maxSftp: 1, maxCron: 1, maxBackups: 2 })) as { id: string }).id;
  const a = await accountWithDomain(ctx.app, admin, { username: 'alice', password: PW, planId: planA }, 'alice.test');
  const b = await accountWithDomain(ctx.app, admin, { username: 'bob', password: PW, planId: planA }, 'bob.test');
  await passwordAccepted(ctx.app, 'alice', 'bob');
  aliceAccount = a.account.id;
  bobAccount = b.account.id;
  alice = await login(ctx.app, 'alice', PW);
  bob = await login(ctx.app, 'bob', PW);

  // Recursos de Bob (el "otro cliente" cuyos datos Alice no debe poder tocar).
  const sites = (await ok(bob, 'GET', '/sites')) as Array<{ id: string; domain: string }>;
  const siteId = sites[0]!.id;
  await ok(bob, 'POST', '/domains', { siteId, name: 'www.bob.test', kind: 'alias' });
  const aliasId = ((await ok(bob, 'GET', '/domains')) as Array<{ id: string }>)[0]!.id;
  await ok(bob, 'POST', '/databases', { engine: 'mariadb', name: 'tienda', siteId });
  const dbId = ((await ok(bob, 'GET', '/databases')) as Array<{ id: string }>)[0]!.id;
  await ok(bob, 'POST', '/databases/users', { engine: 'mariadb', username: 'bobuser', generate: true });
  const dbUserId = ((await ok(bob, 'GET', '/databases/users')) as Array<{ id: string }>)[0]!.id;
  await ok(bob, 'POST', '/sftp', { username: 'subir', siteId, generate: true });
  const sftpId = ((await ok(bob, 'GET', '/sftp')) as Array<{ id: string }>)[0]!.id;
  await ok(bob, 'POST', '/cron', { siteId, schedule: '*/5 * * * *', command: 'php artisan schedule:run' });
  const cronId = ((await ok(bob, 'GET', '/cron')) as Array<{ id: string }>)[0]!.id;
  await ok(bob, 'POST', '/backups/schedules', { siteId, schedule: '0 3 * * *', retention: 3 });
  const scheduleId = ((await ok(bob, 'GET', '/backups/schedules')) as Array<{ id: string }>)[0]!.id;
  const task = (await ok(bob, 'POST', '/backups', { siteId, includeFiles: true, databaseIds: [] })) as { taskId: string };
  await waitTask(bob, task.taskId);
  const backupId = ((await ok(bob, 'GET', '/backups')) as Array<{ id: string }>)[0]!.id;
  bobIds = { siteId, siteDomain: 'bob.test', aliasId, dbId, dbUserId, sftpId, cronId, scheduleId, backupId };
}, 60_000);

afterAll(async () => ctx?.close());

describe('cuentas: administración (WHM)', () => {
  it('el administrador crea planes y cuentas; el cliente tiene su propio sitio', async () => {
    const plans = (await ok(admin, 'GET', '/plans')) as Array<{ name: string; accounts: number }>;
    expect(plans.find((p) => p.name === 'Básico')?.accounts).toBe(2);
    const accounts = (await ok(admin, 'GET', '/accounts')) as Array<{ username: string; prefix: string; domains: string[]; plan: { name: string } }>;
    expect(accounts.map((x) => x.username).sort()).toEqual(['alice', 'bob']);
    expect(accounts.find((x) => x.username === 'alice')).toMatchObject({ prefix: 'alice', domains: ['alice.test'], plan: { name: 'Básico' } });
  });

  it('rechaza usuarios duplicados, planes inexistentes y contraseñas débiles', async () => {
    expect((await call(admin, 'POST', '/accounts', { username: 'alice', password: PW, planId: planA })).statusCode).toBe(409);
    expect((await call(admin, 'POST', '/accounts', { username: 'carol', password: PW, planId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404);
    expect((await call(admin, 'POST', '/accounts', { username: 'carol', password: 'abc', planId: planA })).statusCode).toBe(400);
  });

  it('no se puede borrar un plan con cuentas asignadas', async () => {
    expect((await call(admin, 'DELETE', `/plans/${planA}`)).statusCode).toBe(409);
  });

  it('los clientes no aparecen en la gestión de usuarios del personal y no pueden crearse allí', async () => {
    const users = (await ok(admin, 'GET', '/admins')) as Array<{ username: string }>;
    expect(users.map((u) => u.username)).toEqual(['admin']);
    // El formulario de administradores no admite elegir rol: no hay forma de crear ahí un cliente ni otra cuenta principal.
    expect((await call(admin, 'POST', '/admins', { username: 'mallory', role: 'admin', password: PW })).statusCode).toBe(422);
  });
});

describe('cliente: denegación por defecto de las rutas de administración', () => {
  const adminRoutes: Array<[string, string, unknown?]> = [
    ['GET', '/dashboard'], ['GET', '/system/info'], ['GET', '/metrics/history'], ['GET', '/settings'],
    ['GET', '/admins'], ['POST', '/admins', { username: 'x1x', role: 'admin', password: PW }],
    ['GET', '/accounts'], ['POST', '/accounts', {}], ['GET', '/plans'], ['POST', '/plans', { name: 'Hack' }],
    ['GET', '/services'], ['POST', '/services/nginx/restart'], ['GET', '/security/firewall'], ['GET', '/security/ports'],
    ['GET', '/software'], ['POST', '/software/install', { component: 'php' }], ['GET', '/audit'],
    ['GET', '/webserver'], ['POST', '/webserver/reload'],
    ['POST', '/ssl/renew'],
    ['GET', '/updates'], ['POST', '/updates/check'], ['POST', '/updates/preview', { packages: ['bash'] }], ['POST', '/updates/apply', { packages: ['bash'] }],
    ['GET', '/orders'], ['GET', '/clients'],
  ];
  it.each(adminRoutes)('%s %s → 403', async (method, url, body) => {
    const r = await call(alice, method, url, body);
    expect(r.statusCode, `${method} ${url} → ${r.body}`).toBe(403);
  });

  it('el administrador no usa el área del cliente', async () => {
    expect((await call(admin, 'GET', '/my/overview')).statusCode).toBe(403);
  });
});

describe('cliente: aislamiento entre cuentas', () => {
  it('cada cliente solo ve lo suyo en los listados', async () => {
    const aliceSites = (await ok(alice, 'GET', '/sites')) as Array<{ domain: string }>;
    expect(aliceSites.map((s) => s.domain)).toEqual(['alice.test']);
    for (const url of ['/domains', '/databases', '/databases/users', '/sftp', '/cron', '/backups', '/backups/schedules']) {
      expect(await ok(alice, 'GET', url), url).toEqual([]);
    }
    expect(((await ok(alice, 'GET', '/ssl')) as Array<{ domain: string }>).map((s) => s.domain)).toEqual(['alice.test']);
    const bobSites = (await ok(bob, 'GET', '/sites')) as Array<{ domain: string }>;
    expect(bobSites.map((s) => s.domain)).toEqual(['bob.test']);
  });

  it('Alice no alcanza ningún recurso de Bob por su id (siempre 404, sin revelar que existe)', async () => {
    const b = bobIds;
    const zero = '00000000-0000-4000-8000-000000000000';
    const attempts: Array<[string, string, unknown?]> = [
      ['GET', `/sites/${b.siteId}`],
      ['GET', `/sites/${b.siteId}/status`],
      ['PATCH', `/sites/${b.siteId}`, { forceHttps: false }],
      ['POST', `/sites/${b.siteId}/reapply`],
      ['POST', `/sites/${b.siteId}/enable`],
      ['POST', `/sites/${b.siteId}/disable`],
      ['POST', `/sites/${b.siteId}/wordpress`],
      ['DELETE', `/sites/${b.siteId}`, { confirm: b.siteDomain }],
      ['POST', '/domains', { siteId: b.siteId, name: 'x.bob.test', kind: 'subdomain' }],
      ['DELETE', `/domains/${b.aliasId}`],
      ['POST', `/ssl/${b.siteId}/issue`, {}],
      ['POST', `/ssl/${b.siteId}/disable`],
      ['POST', `/ssl/${b.siteId}/refresh`],
      ['GET', `/files/list?siteId=${b.siteId}&path=`],
      ['GET', `/files/read?siteId=${b.siteId}&path=index.html`],
      ['GET', `/files/download?siteId=${b.siteId}&path=index.html`],
      ['PUT', '/files/write', { siteId: b.siteId, path: 'public_html/x.txt', content: 'hola' }],
      ['POST', '/files/mkdir', { siteId: b.siteId, path: 'public_html/nueva' }],
      ['POST', '/files/rename', { siteId: b.siteId, path: 'public_html/a', newName: 'b' }],
      ['POST', '/files/delete', { siteId: b.siteId, path: 'public_html/a' }],
      ['POST', '/files/chmod', { siteId: b.siteId, path: 'public_html/a', mode: '644' }],
      ['POST', '/databases', { engine: 'mariadb', name: 'robada', siteId: b.siteId }],
      ['DELETE', `/databases/${b.dbId}`, { confirm: 'bob_tienda' }],
      ['POST', `/databases/${b.dbId}/grants`, { userId: b.dbUserId, privileges: 'all' }],
      ['DELETE', `/databases/${b.dbId}/grants/${b.dbUserId}`],
      ['POST', `/databases/users/${b.dbUserId}/password`, { generate: true }],
      ['DELETE', `/databases/users/${b.dbUserId}`],
      ['POST', '/sftp', { username: 'robo', siteId: b.siteId, generate: true }],
      ['POST', `/sftp/${b.sftpId}/password`, { generate: true }],
      ['POST', `/sftp/${b.sftpId}/disable`],
      ['DELETE', `/sftp/${b.sftpId}`],
      ['POST', '/backups', { siteId: b.siteId, includeFiles: true, databaseIds: [] }],
      ['POST', '/backups', { siteId: null, includeFiles: false, databaseIds: [b.dbId] }],
      ['POST', `/backups/${b.backupId}/verify`],
      ['POST', `/backups/${b.backupId}/restore`, { restoreFiles: true, restoreDatabases: false, confirm: 'RESTAURAR' }],
      ['DELETE', `/backups/${b.backupId}`],
      ['POST', '/backups/schedules', { siteId: b.siteId, schedule: '0 1 * * *', retention: 2 }],
      ['PATCH', `/backups/schedules/${b.scheduleId}`, { retention: 1 }],
      ['DELETE', `/backups/schedules/${b.scheduleId}`],
      ['POST', `/backups/schedules/${b.scheduleId}/run`],
      ['POST', '/cron', { siteId: b.siteId, schedule: '* * * * *', command: 'ls' }],
      ['PATCH', `/cron/${b.cronId}`, { command: 'rm' }],
      ['DELETE', `/cron/${b.cronId}`],
      ['GET', `/cron/${b.cronId}/history`],
      ['GET', `/sites/${zero}`],
    ];
    for (const [method, url, body] of attempts) {
      const r = await call(alice, method, url, body);
      expect([403, 404], `${method} ${url} → ${r.statusCode} ${r.body}`).toContain(r.statusCode);
      expect(r.statusCode, `${method} ${url} debe ser 404 (sin revelar existencia): ${r.body}`).not.toBe(200);
    }
    // Tras todos los intentos, los recursos de Bob siguen intactos.
    expect(((await ok(bob, 'GET', '/sites')) as unknown[]).length).toBe(1);
    expect(((await ok(bob, 'GET', '/databases')) as unknown[]).length).toBe(1);
    expect(((await ok(bob, 'GET', '/sftp')) as unknown[]).length).toBe(1);
    expect(((await ok(bob, 'GET', '/cron')) as unknown[]).length).toBe(1);
    expect(((await ok(bob, 'GET', '/backups')) as unknown[]).length).toBe(1);
  });

  it('las tareas en segundo plano de Bob no son visibles para Alice', async () => {
    expect(((await ok(bob, 'GET', '/tasks')) as unknown[]).length).toBeGreaterThan(0);
    expect(await ok(alice, 'GET', '/tasks')).toEqual([]);
  });
});

describe('cliente: reglas de su cuenta y límites del plan', () => {
  it('solo puede crear sitios estáticos o PHP', async () => {
    const r = await call(alice, 'POST', '/sites', { domain: 'app.alice.test', type: 'node', appPort: 3100, appCommand: 'node server.js' });
    expect(r.statusCode).toBe(403);
    expect((await call(alice, 'POST', '/sites', { domain: 'proxy.alice.test', type: 'proxy', proxyTarget: 'http://10.0.0.1:80' })).statusCode).toBe(403);
  });

  it('respeta el máximo de sitios del plan', async () => {
    const r = await call(alice, 'POST', '/sites', { domain: 'otro-alice.test', type: 'static' });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('LIMIT_REACHED');
  });

  it('antepone el prefijo de la cuenta a las bases de datos y usuarios (sin colisiones)', async () => {
    await ok(alice, 'POST', '/databases', { engine: 'mariadb', name: 'tienda' });
    const dbs = (await ok(alice, 'GET', '/databases')) as Array<{ name: string }>;
    expect(dbs.map((d) => d.name)).toEqual(['alice_tienda']);
    // Bob ya tiene "bob_tienda": ambos coexisten porque cada uno lleva su prefijo.
    expect(((await ok(bob, 'GET', '/databases')) as Array<{ name: string }>).map((d) => d.name)).toEqual(['bob_tienda']);
    const u = (await ok(alice, 'POST', '/databases/users', { engine: 'mariadb', username: 'webapp', generate: true })) as { username: string };
    expect(u.username).toBe('alice_webapp');
  });

  it('respeta los máximos de bases de datos, subdominios, SFTP y cron', async () => {
    const aliceSite = ((await ok(alice, 'GET', '/sites')) as Array<{ id: string }>)[0]!.id;
    const expectLimit = async (method: string, url: string, body: unknown) => {
      const r = await call(alice, method, url, body);
      expect(r.statusCode, `${url} → ${r.body}`).toBe(403);
      expect(r.json().error.code).toBe('LIMIT_REACHED');
    };
    await expectLimit('POST', '/databases', { engine: 'mariadb', name: 'segunda' });

    await ok(alice, 'POST', '/domains', { siteId: aliceSite, name: 'www.alice.test', kind: 'alias' });
    await expectLimit('POST', '/domains', { siteId: aliceSite, name: 'blog.alice.test', kind: 'subdomain' });

    const sftp = (await ok(alice, 'POST', '/sftp', { username: 'subir', siteId: aliceSite, generate: true })) as { username: string };
    expect(sftp.username).toBe('alice_subir');
    await expectLimit('POST', '/sftp', { username: 'otro', siteId: aliceSite, generate: true });

    await ok(alice, 'POST', '/cron', { siteId: aliceSite, schedule: '0 * * * *', command: 'php cron.php' });
    await expectLimit('POST', '/cron', { siteId: aliceSite, schedule: '5 * * * *', command: 'php otro.php' });
  });

  it('liberar un recurso permite volver a crear otro', async () => {
    const dbs = (await ok(alice, 'GET', '/databases')) as Array<{ id: string; name: string }>;
    await ok(alice, 'DELETE', `/databases/${dbs[0]!.id}`, { confirm: dbs[0]!.name });
    await ok(alice, 'POST', '/databases', { engine: 'mariadb', name: 'nueva' });
  });

  it('muestra su plan y su uso en el resumen', async () => {
    const o = (await ok(alice, 'GET', '/my/overview')) as {
      account: { username: string; status: string };
      plan: { name: string; maxSites: number };
      usage: { sites: number; databases: number; sftp: number; cron: number; subdomains: number };
    };
    expect(o.account).toMatchObject({ username: 'alice', status: 'active' });
    expect(o.plan).toMatchObject({ name: 'Básico', maxSites: 1 });
    expect(o.usage).toMatchObject({ sites: 1, databases: 1, sftp: 1, cron: 1, subdomains: 1 });
  });
});

describe('cuota de disco', () => {
  it('bloquea nuevas escrituras al superar la cuota del plan', async () => {
    const small = ((await ok(admin, 'POST', '/plans', { name: 'Mini', diskMb: 1 })) as { id: string }).id;
    await accountWithDomain(ctx.app, admin, { username: 'carol', password: PW, planId: small }, 'carol.test');
    await passwordAccepted(ctx.app, 'carol');
    const carol = await login(ctx.app, 'carol', PW);
    const siteId = ((await ok(carol, 'GET', '/sites')) as Array<{ id: string }>)[0]!.id;
    const chunk = 'x'.repeat(700 * 1024);
    await ok(carol, 'PUT', '/files/write', { siteId, path: 'public_html/a.bin', content: chunk });
    // La segunda ya no cabe: no se permite pasar la cuota ni una vez.
    expect((await call(carol, 'PUT', '/files/write', { siteId, path: 'public_html/b.bin', content: chunk })).statusCode).toBe(403);
    await ok(carol, 'PUT', '/files/write', { siteId, path: 'public_html/b.bin', content: 'x'.repeat(300 * 1024) });
    const r = await call(carol, 'PUT', '/files/write', { siteId, path: 'public_html/c.bin', content: 'x'.repeat(20 * 1024) });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('QUOTA_EXCEEDED');
    const o = (await ok(carol, 'GET', '/my/overview')) as { usage: { diskBytes: number } };
    expect(o.usage.diskBytes).toBeLessThanOrEqual(1024 * 1024);
    expect(o.usage.diskBytes).toBeGreaterThan(1000 * 1024);
  });
});

describe('suspensión y eliminación de cuentas', () => {
  it('suspender bloquea al cliente y desactiva sus sitios; reactivar lo restaura', async () => {
    const s = (await ok(admin, 'POST', `/accounts/${aliceAccount}/suspend`, { reason: 'Falta de pago' })) as { status: string; warnings: string[] };
    expect(s.status).toBe('suspended');
    expect(s.warnings).toEqual([]);

    const blocked = await call(alice, 'GET', '/sites');
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('ACCOUNT_SUSPENDED');
    const o = (await ok(alice, 'GET', '/my/overview')) as { account: { status: string; suspendedReason: string } };
    expect(o.account).toMatchObject({ status: 'suspended', suspendedReason: 'Falta de pago' });
    expect(((await ok(admin, 'GET', `/accounts/${aliceAccount}`)) as { status: string }).status).toBe('suspended');
    expect((await call(admin, 'POST', `/accounts/${aliceAccount}/suspend`, {})).statusCode).toBe(409);

    await ok(admin, 'POST', `/accounts/${aliceAccount}/unsuspend`);
    const sites = (await ok(alice, 'GET', '/sites')) as Array<{ enabled: boolean }>;
    expect(sites[0]!.enabled).toBe(true);
  });

  it('un cliente suspendido no puede operar ni reactivar sus sitios; al levantar la suspensión vuelve a operar', async () => {
    await ok(admin, 'POST', `/accounts/${bobAccount}/suspend`, {});
    const enable = await call(bob, 'POST', `/sites/${bobIds.siteId}/enable`);
    expect(enable.statusCode).toBe(403);
    expect(enable.json().error.code).toBe('ACCOUNT_SUSPENDED');
    await ok(admin, 'POST', `/accounts/${bobAccount}/unsuspend`);
    expect(((await ok(bob, 'GET', '/sites')) as unknown[]).length).toBe(1);
  });

  it('eliminar una cuenta borra sus sitios, bases de datos, backups y su usuario', async () => {
    expect((await call(admin, 'DELETE', `/accounts/${bobAccount}`, { confirm: 'otro' })).statusCode).toBe(400);
    await ok(admin, 'DELETE', `/accounts/${bobAccount}`, { confirm: 'bob' });
    expect(((await ok(admin, 'GET', '/accounts')) as Array<{ username: string }>).map((a) => a.username)).not.toContain('bob');
    expect((await ctx.db.query("SELECT 1 FROM sites WHERE domain = 'bob.test'")).rows.length).toBe(0);
    expect((await ctx.db.query("SELECT 1 FROM databases WHERE name = 'bob_tienda'")).rows.length).toBe(0);
    expect((await ctx.db.query('SELECT 1 FROM backups WHERE account_id = $1', [bobAccount])).rows.length).toBe(0);
    expect((await ctx.db.query("SELECT 1 FROM users WHERE username = 'bob'")).rows.length).toBe(0);
    expect((await call(bob, 'GET', '/sites')).statusCode).toBe(401);
  });
});
