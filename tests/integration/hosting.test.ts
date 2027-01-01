import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sliceName } from '@dogpanel/shared';
import { enforceUsage } from '../../apps/api/src/lib/hosting';
import { ADMIN_PW, authed, login, startApi, type Session, passwordAccepted, accountWithDomain } from './helpers';

/** Planes (funciones y recursos), DNS, correo y registros: cada cuenta solo alcanza lo suyo. */
let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let ana: Session;
let beto: Session;
let planId: string;

const PW = 'Clave-Cliente-26!';
const call = (s: Session, method: string, url: string, payload?: unknown) =>
  ctx.app.inject({ method: method as 'GET', url: `/api${url}`, headers: authed(s), payload: payload as object });
const ok = async <T = Record<string, unknown>>(s: Session, method: string, url: string, payload?: unknown): Promise<T> => {
  const r = await call(s, method, url, payload);
  expect(r.statusCode, `${method} ${url} → ${r.body}`).toBeLessThan(300);
  return r.json() as T;
};
type Site = { id: string; domain: string; slug: string; accountId?: string; overQuota: boolean; overTraffic: boolean };
const site = async (s: Session, domain: string) => (await ok<Site[]>(s, 'GET', '/sites')).find((x) => x.domain === domain)!;
const sandbox = (p: string) => readFileSync(path.join(ctx.agent.config.sandboxDir, p), 'utf8');

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  planId = (
    await ok<{ id: string }>(admin, 'POST', '/plans', {
      name: 'Hosting', maxSites: 4, maxDatabases: 2, maxCron: 2, maxMailboxes: 1, diskMb: 2048, cpuPercent: 50, ramMb: 300,
      disabledFeatures: ['apache', 'node'],
    })
  ).id;
  await accountWithDomain(ctx.app, admin, { username: 'ana', password: PW, planId }, 'ana.test');
  await accountWithDomain(ctx.app, admin, { username: 'beto', password: PW, planId }, 'beto.test');
  await passwordAccepted(ctx.app, 'ana', 'beto');
  ana = await login(ctx.app, 'ana', PW);
  beto = await login(ctx.app, 'beto', PW);
}, 60_000);
afterAll(async () => ctx?.close?.());

describe('recursos y funciones del plan', () => {
  it('la cuenta tiene su grupo de recursos y sus sitios cuelgan de él', async () => {
    const accounts = await ok<Array<{ id: string; username: string }>>(admin, 'GET', '/accounts');
    const slice = sliceName(accounts.find((a) => a.username === 'ana')!.id);
    expect(sandbox(`etc/systemd/system/${slice}`)).toContain('CPUQuota=50%');
    expect(sandbox(`etc/systemd/system/${slice}`)).toContain('MemoryMax=300M');
    const s = await site(ana, 'ana.test');
    expect(sandbox(`etc/systemd/system/dogpanel-php-${s.slug}.service`)).toContain(`Slice=${slice}`);
    await ok(ana, 'POST', '/cron', { siteId: s.id, schedule: '*/5 * * * *', command: 'php tarea.php' });
    const id = (await ok<Array<{ id: string }>>(ana, 'GET', '/cron'))[0]!.id;
    expect(sandbox(`etc/systemd/system/dogpanel-cron-${id}.service`)).toContain(`Slice=${slice}`);
  });

  it('lo que el plan no incluye se rechaza en la API', async () => {
    const s = await site(ana, 'ana.test');
    for (const body of [{ domain: 'n.ana.test', type: 'node', appCommand: 'node a.js' }, { domain: 'w.ana.test', type: 'php', webServer: 'apache' }]) {
      const r = await call(ana, 'POST', '/sites', body);
      expect(r.statusCode, r.body).toBe(403);
      expect(r.json().error.code).toBe('NOT_IN_PLAN');
    }
    expect((await call(ana, 'PATCH', `/sites/${s.id}`, { webServer: 'apache' })).statusCode).toBe(403);
  });

  it('el cliente ajusta PHP dentro de los márgenes', async () => {
    const s = await site(ana, 'ana.test');
    await ok(ana, 'PATCH', `/sites/${s.id}`, { phpSettings: { memoryLimitMb: 128, uploadMaxMb: 100 } });
    expect(sandbox(`etc/dogpanel/php/${s.slug}.conf`)).toContain('memory_limit] = 128M');
    expect(sandbox(`etc/nginx/dogpanel/sites/${s.slug}.conf`)).toContain('client_max_body_size 109m;');
    expect((await call(ana, 'PATCH', `/sites/${s.id}`, { phpSettings: { memoryLimitMb: 100000 } })).statusCode).toBe(422);
    expect((await call(ana, 'PATCH', `/sites/${s.id}`, { phpSettings: { auto_prepend_file: '/etc/passwd' } })).statusCode).toBe(422);
  });

  it('al superar el disco del plan el sitio queda en solo lectura, y se recupera', async () => {
    const s = await site(ana, 'ana.test');
    await ok(ana, 'PUT', '/files/write', { siteId: s.id, path: 'public_html/grande.txt', content: 'x'.repeat(1_500_000) });
    // El plan se reduce por debajo de lo ya ocupado.
    await ctx.app.db.query('UPDATE plans SET disk_mb = 1 WHERE id = $1', [planId]);
    await enforceUsage(ctx.app, () => {});
    expect((await site(ana, 'ana.test')).overQuota).toBe(true);
    expect((await site(beto, 'beto.test')).overQuota).toBe(false);
    expect(sandbox(`etc/systemd/system/dogpanel-php-${s.slug}.service`)).toContain('/dominios/ana.test/tmp\n');
    await ok(ana, 'POST', '/files/delete', { siteId: s.id, path: 'public_html/grande.txt' });
    await ctx.app.db.query('UPDATE plans SET disk_mb = 2048 WHERE id = $1', [planId]);
    await enforceUsage(ctx.app, () => {});
    expect((await site(ana, 'ana.test')).overQuota).toBe(false);
  });
});

describe('registros, bases y certificados ajenos', () => {
  it('no alcanza nada del otro cliente por identificador', async () => {
    const theirs = await site(beto, 'beto.test');
    const mine = await site(ana, 'ana.test');
    await ok(beto, 'POST', '/databases', { engine: 'mariadb', name: 'tienda' });
    const db = (await ok<Array<{ id: string }>>(beto, 'GET', '/databases'))[0]!.id;
    const pem = `-----BEGIN CERTIFICATE-----\n${'A'.repeat(200)}\n-----END CERTIFICATE-----`;
    expect((await call(ana, 'GET', `/sites/${theirs.id}/logs/access`)).statusCode).toBe(404);
    expect((await call(ana, 'GET', `/sites/${mine.id}/logs/..%2f..`)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await call(ana, 'POST', `/ssl/${theirs.id}/custom`, { certificate: pem, privateKey: pem })).statusCode).toBe(404);
    expect((await call(ana, 'POST', `/databases/${db}/export`, { siteId: mine.id })).statusCode).toBe(404);
    expect((await call(ana, 'POST', `/databases/${db}/import`, { siteId: mine.id, path: 'public_html/a.sql' })).statusCode).toBe(404);
    expect((await call(beto, 'POST', `/databases/${db}/export`, { siteId: mine.id })).statusCode).toBe(404);
    expect((await call(beto, 'POST', `/databases/${db}/import`, { siteId: theirs.id, path: '../x.sql' })).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe('zonas DNS', () => {
  const record = (zone: string, extra: object = {}) => ({ zone, name: '@', type: 'A', value: '203.0.113.5', ...extra });

  it('cada cliente edita solo sus zonas y no puede inyectar directivas', async () => {
    const r = await ok<{ id: string }>(ana, 'POST', '/dns', record('ana.test'));
    expect((await call(ana, 'POST', '/dns', record('beto.test'))).statusCode).toBe(404);
    expect((await call(beto, 'DELETE', `/dns/${r.id}`)).statusCode).toBe(404);
    expect((await call(beto, 'GET', '/dns?zone=ana.test')).statusCode).toBe(404);
    expect((await call(beto, 'GET', '/dns/export/ana.test')).statusCode).toBe(404);
    expect(await ok<unknown[]>(beto, 'GET', '/dns')).toHaveLength(0);
    for (const bad of [
      { type: 'CNAME', value: 'x.com.\n$INCLUDE /etc/shadow' },
      { type: 'CNAME', value: 'x.com (' },
      { type: 'A', value: '999.1.1.1' },
      { type: 'TXT', value: 'a\nb' },
      { name: '$ORIGIN', value: '203.0.113.5' },
    ]) {
      expect((await call(ana, 'POST', '/dns', record('ana.test', bad))).statusCode, JSON.stringify(bad)).toBe(422);
    }
  });
});

describe('correo', () => {
  it('buzones solo en dominios propios, dentro del límite y sin guardar la contraseña', async () => {
    expect((await call(ana, 'POST', '/mail', { address: 'x@beto.test' })).statusCode).toBe(404);
    expect((await call(ana, 'POST', '/mail', { address: 'x@ajeno.test' })).statusCode).toBe(404);
    const made = await ok<{ generatedPassword: string }>(ana, 'POST', '/mail', { address: 'info@ana.test' });
    expect(made.generatedPassword).toBeTruthy();
    const stored = (await ctx.app.db.query<{ password_hash: string }>('SELECT password_hash FROM mailboxes')).rows[0]!.password_hash;
    expect(stored).toMatch(/^\{SHA512-CRYPT\}\$6\$/);
    expect(stored).not.toContain(made.generatedPassword);
    expect(sandbox('etc/dogpanel/mail/senders')).toBe('info@ana.test info@ana.test\n');
    expect((await call(ana, 'POST', '/mail', { address: 'otro@ana.test' })).json().error.code).toBe('LIMIT_REACHED');
    const id = (await ok<{ mailboxes: Array<{ id: string }> }>(ana, 'GET', '/mail')).mailboxes[0]!.id;
    expect((await call(beto, 'DELETE', `/mail/${id}`)).statusCode).toBe(404);
    expect((await ok<{ mailboxes: unknown[] }>(beto, 'GET', '/mail')).mailboxes).toHaveLength(0);
  });
});
