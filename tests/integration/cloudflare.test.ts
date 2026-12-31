import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../apps/api/src/app';
import { loadConfig } from '../../apps/api/src/config';
import { probeToken } from '../../apps/api/src/lib/cloudflare';
import { ADMIN_PW, authed, login, passwordAccepted, startApi, type Session } from './helpers';

/** Cloudflare con la API simulada: ninguna petición sale a internet. */
const GOOD = 'cf-good-token-0123456789-abcdefghij';
const OTHER = 'cf-other-token-0123456789-abcdefghij';
const NOPERM = 'cf-noperm-token-0123456789-abcdefgh';
const zone = (id: string, name: string, account: string) => ({ id: id.repeat(32), name, account: { id: `acc-${account}`, name: account } });
const ZONES: Record<string, unknown[]> = {
  [GOOD]: [zone('a', 'ana.test', 'Ana'), zone('b', 'ajena.test', 'Ana')],
  [OTHER]: [zone('c', 'beto.test', 'Beto')],
};
const calls: string[] = [];
const fake = (async (url: string, init: RequestInit) => {
  calls.push(`${init.method ?? 'GET'} ${url}`);
  const token = String((init.headers as Record<string, string>).authorization).slice(7);
  if (token === NOPERM) return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }), { status: 403 });
  if (!ZONES[token]) return new Response('{"success":false}', { status: 401 });
  return new Response(JSON.stringify({ success: true, result: ZONES[token], result_info: { total_pages: 1 } }), { status: 200 });
}) as unknown as typeof fetch;

let ctx: Awaited<ReturnType<typeof startApi>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let admin: Session;
const PW = 'Clave-Cliente-26!';
const call = (s: Session, method: string, url: string, payload?: unknown) =>
  app.inject({ method: method as 'GET', url: `/api${url}`, headers: authed(s), payload: payload as object });

beforeAll(async () => {
  ctx = await startApi();
  const config = loadConfig({
    env: 'test',
    databaseUrl: 'pglite:memory',
    agentSocket: ctx.agent.config.socketPath,
    agentSecret: ctx.agent.config.secret,
    migrationsDir: path.resolve(import.meta.dirname, '../../database/migrations'),
    cookieSecure: false,
    schedulerEnabled: false,
    mfaKey: randomBytes(32),
    cloudflareFetch: fake,
  });
  app = await buildApp({ config, db: ctx.db, agent: ctx.agent.client, logger: false });
  admin = await login(app, 'admin', ADMIN_PW);
}, 60_000);
afterAll(async () => {
  await app?.close();
  await ctx?.close?.();
});

async function client(username: string, enabledFeatures: string[]) {
  const planId = (await call(admin, 'POST', '/plans', { name: username, maxSites: 5, diskMb: 1024, enabledFeatures })).json().id as string;
  const made = await call(admin, 'POST', '/accounts', { username, password: PW, planId, domain: `${username}.test` });
  expect(made.statusCode, made.body).toBe(201);
  await passwordAccepted(app, username);
  const session = await login(app, username, PW);
  const site = (await call(session, 'GET', '/sites')).json()[0].id as string;
  return { session, site };
}

describe('Cloudflare del administrador', () => {
  it('guarda el token cifrado, no lo devuelve y distingue los errores', async () => {
    const base = '/integrations/cloudflare';
    expect((await call(admin, 'GET', base)).json().status).toBe('not_configured');
    expect((await call(admin, 'PUT', base, { token: 'x'.repeat(40) })).json().error.code).toBe('CLOUDFLARE_INVALID_TOKEN');
    expect((await call(admin, 'PUT', base, { token: NOPERM })).json().error.code).toBe('CLOUDFLARE_INSUFFICIENT_PERMISSIONS');
    expect((await call(admin, 'GET', base)).json().status).toBe('not_configured');
    const ok = await call(admin, 'PUT', base, { token: GOOD });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toMatchObject({ status: 'connected', tokenHint: 'ghij' });
    expect(ok.body).not.toContain(GOOD);
    const row = (await ctx.db.query<{ token_enc: string }>('SELECT token_enc FROM cloudflare_connections')).rows[0]!;
    expect(row.token_enc).toMatch(/^v1\./);
    expect(row.token_enc).not.toContain(GOOD);
    expect((await call(admin, 'GET', `${base}/zones`)).json().zones).toHaveLength(2);
    expect((await call(admin, 'PUT', `${base}/zone`, { zoneId: 'a'.repeat(32) })).json()).toMatchObject({ zoneName: 'ana.test', accountName: 'Ana' });
    expect((await call(admin, 'POST', `${base}/check`, {})).json().status).toBe('connected');
    const audit = await ctx.db.query('SELECT * FROM audit_log');
    expect(JSON.stringify(audit.rows)).not.toContain(GOOD);
    expect((await call(admin, 'DELETE', base)).statusCode).toBe(200);
    expect((await call(admin, 'GET', base)).json().status).toBe('not_configured');
    // Solo lecturas: nada que modifique registros DNS.
    expect(calls.every((c) => c.startsWith('GET https://api.cloudflare.com/client/v4/zones?'))).toBe(true);
  });

  it('un fallo de red o del servicio es un error de comunicación', async () => {
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    expect((await probeToken(GOOD, down)).status).toBe('communication_error');
    expect((await probeToken(GOOD, (async () => new Response('', { status: 503 })) as unknown as typeof fetch)).status).toBe('communication_error');
  });
});

describe('Cloudflare de cada propietario', () => {
  it('exige el permiso del plan, la zona de su dominio y aísla a los clientes', async () => {
    const sin = await client('sinpermiso', []);
    expect((await call(sin.session, 'PUT', `/sites/${sin.site}/cloudflare`, { token: GOOD })).json().error.code).toBe('NOT_IN_PLAN');
    expect((await call(sin.session, 'GET', '/integrations/cloudflare')).statusCode).toBe(403);

    const ana = await client('ana', ['cloudflare']);
    const beto = await client('beto', ['cloudflare']);
    const base = `/sites/${ana.site}/cloudflare`;
    const put = await call(ana.session, 'PUT', base, { token: GOOD });
    expect(put.statusCode, put.body).toBe(200);
    expect((await call(ana.session, 'GET', `${base}/zones`)).json().zones.map((z: { name: string }) => z.name)).toEqual(['ana.test']);
    expect((await call(ana.session, 'PUT', `${base}/zone`, { zoneId: 'b'.repeat(32) })).json().error.code).toBe('CLOUDFLARE_ZONE_MISMATCH');
    expect((await call(ana.session, 'PUT', `${base}/zone`, { zoneId: 'a'.repeat(32) })).json().zoneName).toBe('ana.test');

    for (const [method, url, body] of [
      ['GET', base],
      ['GET', `${base}/zones`],
      ['PUT', base, { token: OTHER }],
      ['PUT', `${base}/zone`, { zoneId: 'a'.repeat(32) }],
      ['POST', `${base}/check`, {}],
      ['DELETE', base],
    ] as Array<[string, string, object?]>) {
      expect((await call(beto.session, method, url, body)).statusCode, `${method} ${url}`).toBe(404);
    }
    expect((await call(beto.session, 'GET', `/sites/${beto.site}/cloudflare`)).json().status).toBe('not_configured');

    // Al retirar el permiso deja de poder usarse, pero sí quitar la conexión.
    const plan = (await call(admin, 'GET', '/plans')).json().find((p: { name: string }) => p.name === 'ana');
    await call(admin, 'PATCH', `/plans/${plan.id}`, { enabledFeatures: [] });
    expect((await call(ana.session, 'GET', base)).statusCode).toBe(403);
    expect((await call(ana.session, 'DELETE', base)).statusCode).toBe(200);
  });
});
