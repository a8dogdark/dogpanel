import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PW, authed, login, startApi, type Session, passwordAccepted, accountWithDomain, ownerAccount } from './helpers';

/** Sitios ASP.NET: alta, control y límites del plan. */
let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
const PW = 'Clave-Cliente-26!';
const call = (s: Session, method: string, url: string, payload?: unknown) =>
  ctx.app.inject({ method: method as 'GET', url: `/api${url}`, headers: authed(s), payload: payload as object });
const app = (domain: string) => ({ domain, type: 'aspnet', appCommand: 'dotnet App.dll', dotnetVersion: '8' });

async function client(username: string, plan: object): Promise<Session> {
  const planId = (await call(admin, 'POST', '/plans', { name: username, maxSites: 5, diskMb: 1024, ...plan })).json().id as string;
  await accountWithDomain(ctx.app, admin, { username, password: PW, planId }, `${username}.test`);
  await passwordAccepted(ctx.app, username);
  return login(ctx.app, username, PW);
}

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
}, 60_000);
afterAll(async () => ctx?.close?.());

describe('sitios ASP.NET', () => {
  it('se crea con su unidad y su proxy, y se puede cambiar de versión', async () => {
    const r = await call(admin, 'POST', '/sites', { ...app('net.test'), appPort: 5008, accountId: await ownerAccount(ctx.app, admin) });
    expect(r.statusCode, r.body).toBe(201);
    const site = r.json();
    expect(site.dotnetVersion).toBe('8');
    const read = (p: string) => readFileSync(path.join(ctx.agent.config.sandboxDir, p), 'utf8');
    expect(read(`etc/systemd/system/dogpanel-app-${site.slug}.service`)).toContain('ASPNETCORE_URLS=http://127.0.0.1:5008');
    expect(read(`etc/nginx/dogpanel/sites/${site.slug}.conf`)).toContain('proxy_pass http://127.0.0.1:5008;');
    expect((await call(admin, 'PATCH', `/sites/${site.id}`, { dotnetVersion: '10' })).json().dotnetVersion).toBe('10');
    expect((await call(admin, 'POST', `/sites/${site.id}/dependencies`)).statusCode).toBe(400);
  });

  it('un plan no incluye ASP.NET hasta que se activa, sin afectar a Node.js ni Python', async () => {
    const ana = await client('ana', { maxApps: 3 });
    const r = await call(ana, 'POST', '/sites', app('app.ana.test'));
    expect(r.statusCode, r.body).toBe(403);
    expect(r.json().error.code).toBe('NOT_IN_PLAN');
    const node = await call(ana, 'POST', '/sites', { domain: 'js.ana.test', type: 'node', appCommand: 'node server.js' });
    expect(node.statusCode, node.body).toBe(201);
    const plan = (await call(admin, 'GET', '/plans')).json().find((p: { name: string }) => p.name === 'ana');
    expect(plan.enabledFeatures).toEqual([]);
    await call(admin, 'PATCH', `/plans/${plan.id}`, { enabledFeatures: ['aspnet'] });
    const ok = await call(ana, 'POST', '/sites', app('app.ana.test'));
    expect(ok.statusCode, ok.body).toBe(201);
  });

  it('cuenta para el límite de aplicaciones del plan', async () => {
    const beto = await client('beto', { maxApps: 1, enabledFeatures: ['aspnet'] });
    const first = await call(beto, 'POST', '/sites', app('uno.beto.test'));
    expect(first.statusCode, first.body).toBe(201);
    const second = await call(beto, 'POST', '/sites', app('dos.beto.test'));
    expect(second.json().error.code).toBe('LIMIT_REACHED');
  });
});
