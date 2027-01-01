import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PW, authed, login, startApi, type Session, passwordAccepted, accountWithDomain } from './helpers';

/** Dos clientes independientes: autonomía sobre lo propio, ningún acceso a lo ajeno y límites reales. */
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
type Site = { id: string; domain: string; slug: string; appPort: number | null; rootPath: string };
const sitesOf = (s: Session) => ok<Site[]>(s, 'GET', '/sites');
const app = (domain: string, extra: object = {}) => ({ domain, type: 'node', appCommand: 'node server.js', ...extra });

async function finished(s: Session, taskId: string) {
  for (let i = 0; i < 60; i++) {
    const t = await ok<{ status: string; error?: string }>(s, 'GET', `/tasks/${taskId}`);
    if (t.status !== 'running') return t;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('La tarea no terminó');
}

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  const limits = { diskMb: null, maxSites: 4, maxSubdomains: 3, maxDatabases: 1, maxSftp: 2, maxCron: 2, maxBackups: 2 };
  planId = (await ok<{ id: string }>(admin, 'POST', '/plans', { name: 'Apps', ...limits, maxApps: 1, appMemoryMb: 192 })).id;
  await accountWithDomain(ctx.app, admin, { username: 'ana', password: PW, planId }, 'ana.test');
  await accountWithDomain(ctx.app, admin, { username: 'beto', password: PW, planId }, 'beto.test');
  await passwordAccepted(ctx.app, 'ana', 'beto');
  ana = await login(ctx.app, 'ana', PW);
  beto = await login(ctx.app, 'beto', PW);
}, 60_000);
afterAll(async () => ctx?.close?.());

describe('aplicaciones de cliente', () => {
  let anaApp: Site;
  let betoApp: Site;

  it('cada cliente crea la suya; el puerto lo asigna el servidor', async () => {
    anaApp = await ok<Site>(ana, 'POST', '/sites', app('app.ana.test', { appPort: 3100 }));
    betoApp = await ok<Site>(beto, 'POST', '/sites', app('app.beto.test'));
    expect(anaApp.appPort).toBeGreaterThanOrEqual(10_000);
    expect(betoApp.appPort).not.toBe(anaApp.appPort);
  });

  it('el plan limita aplicaciones y fija la memoria en la unidad systemd', async () => {
    const r = await call(ana, 'POST', '/sites', app('otra.ana.test'));
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('LIMIT_REACHED');
    const unit = readFileSync(path.join(ctx.agent.config.sandboxDir, `etc/systemd/system/dogpanel-app-${anaApp.slug}.service`), 'utf8');
    expect(unit).toContain('MemoryMax=192M');
  });

  it('controla la propia y no la ajena', async () => {
    await ok(ana, 'POST', '/files/mkdir', { siteId: anaApp.id, path: 'app' });
    expect((await call(ana, 'POST', `/sites/${anaApp.id}/app/restart`)).statusCode).toBe(200);
    for (const action of ['restart', 'stop', 'status']) {
      expect((await call(ana, 'POST', `/sites/${betoApp.id}/app/${action}`)).statusCode).toBe(404);
    }
    expect((await call(ana, 'POST', `/sites/${betoApp.id}/dependencies`)).statusCode).toBe(404);
  });

  it('no puede cambiar el puerto ni crear proxies inversos', async () => {
    const after = await ok<Site>(ana, 'PATCH', `/sites/${anaApp.id}`, { appPort: betoApp.appPort, appCommand: 'node otro.js' });
    expect(after.appPort).toBe(anaApp.appPort);
    expect((await call(ana, 'POST', '/sites', { domain: 'p.ana.test', type: 'proxy', proxyTarget: 'http://127.0.0.1:3100' })).statusCode).toBe(403);
  });
});

describe('límites bajo peticiones simultáneas', () => {
  it('solo una de varias altas paralelas pasa un límite de 1', async () => {
    const res = await Promise.all(['a', 'b', 'c', 'd', 'e'].map((n) => call(ana, 'POST', '/databases', { engine: 'mariadb', name: n })));
    expect(res.filter((r) => r.statusCode === 201)).toHaveLength(1);
    expect(await ok<unknown[]>(ana, 'GET', '/databases')).toHaveLength(1);
  });
});

describe('dominios de otra cuenta', () => {
  it('no admite subdominios ni dominios superiores de otro cliente', async () => {
    const own = (await sitesOf(ana)).find((s) => s.domain === 'ana.test')!;
    expect((await call(ana, 'POST', '/sites', { domain: 'robo.beto.test', type: 'static' })).statusCode).toBe(409);
    expect((await call(ana, 'POST', '/domains', { siteId: own.id, name: 'www.beto.test', kind: 'alias' })).statusCode).toBe(409);
    await ok(beto, 'POST', '/sites', { domain: 'tienda.ejemplo-beto.test', type: 'static' });
    expect((await call(ana, 'POST', '/sites', { domain: 'ejemplo-beto.test', type: 'static' })).statusCode).toBe(409);
    await ok(ana, 'POST', '/domains', { siteId: own.id, name: 'www.ana.test', kind: 'alias' });
  });
});

describe('respaldos del cliente', () => {
  it('restaura sus copias, no respaldos ajenos', async () => {
    const own = (await sitesOf(beto)).find((s) => s.domain === 'beto.test')!;
    const { taskId } = await ok<{ taskId: string }>(beto, 'POST', '/backups', { siteId: own.id, includeFiles: true, databaseIds: [] });
    expect((await finished(beto, taskId)).status).toBe('succeeded');
    const [backup] = await ok<Array<{ id: string }>>(beto, 'GET', '/backups');
    const restore = { restoreFiles: true, restoreDatabases: false, confirm: 'RESTAURAR' };
    expect((await call(ana, 'POST', `/backups/${backup!.id}/restore`, restore)).statusCode).toBe(404);
    const r = await ok<{ taskId: string }>(beto, 'POST', `/backups/${backup!.id}/restore`, restore);
    const t = await finished(beto, r.taskId);
    expect(t.status, t.error).toBe('succeeded');
  });
});

describe('archivos del cliente', () => {
  it('copia, mueve y extrae lo propio; no alcanza lo ajeno', async () => {
    const mine = (await sitesOf(ana)).find((s) => s.domain === 'ana.test')!;
    const theirs = (await sitesOf(beto)).find((s) => s.domain === 'beto.test')!;
    await ok(ana, 'POST', '/files/mkdir', { siteId: mine.id, path: 'app' });
    await ok(ana, 'PUT', '/files/write', { siteId: mine.id, path: 'app/.env', content: 'CLAVE=1\n' });
    await ok(ana, 'POST', '/files/copy', { siteId: mine.id, path: 'app/.env', dest: 'app/.env.copia' });
    await ok(ana, 'POST', '/files/move', { siteId: mine.id, path: 'app/.env.copia', dest: 'public_html/nota.txt' });
    expect((await call(ana, 'POST', '/files/move', { siteId: mine.id, path: 'public_html', dest: 'app/public_html' })).statusCode).toBe(400);
    expect((await call(ana, 'POST', '/files/copy', { siteId: mine.id, path: 'app/.env', dest: '../x' })).statusCode).toBeGreaterThanOrEqual(400);
    for (const [url, body] of [
      ['/files/copy', { path: 'app', dest: 'public_html/robado' }],
      ['/files/move', { path: 'public_html/index.html', dest: 'public_html/x.html' }],
      ['/files/extract', { path: 'public_html/index.html' }],
    ] as const) {
      expect((await call(ana, 'POST', url, { siteId: theirs.id, ...body })).statusCode, url).toBe(404);
    }
  });
});

describe('carpetas conservadas y suspensión', () => {
  it('otra cuenta no hereda la carpeta de un sitio eliminado conservando archivos', async () => {
    const s = await ok<Site>(beto, 'POST', '/sites', { domain: 'viejo-sitio.test', type: 'static' });
    await ok(beto, 'DELETE', `/sites/${s.id}`, { confirm: s.domain, deleteFiles: false });
    const other = await ok<Site>(ana, 'POST', '/sites', { domain: 'viejo-sitio.test', type: 'static' });
    expect(other.slug).not.toBe(s.slug);
  });

  it('suspender desactiva también las tareas cron, y reactivar las recupera', async () => {
    const own = (await sitesOf(beto)).find((s) => s.domain === 'beto.test')!;
    await ok(beto, 'POST', '/cron', { siteId: own.id, schedule: '*/5 * * * *', command: 'php tarea.php' });
    const account = (await ok<Array<{ id: string; username: string }>>(admin, 'GET', '/accounts')).find((a) => a.username === 'beto')!;
    const cronFile = () => readFileSync(path.join(ctx.agent.config.sandboxDir, 'etc/cron.d/dogpanel-jobs'), 'utf8');
    await ok(admin, 'POST', `/accounts/${account.id}/suspend`, {});
    expect(cronFile()).toContain('(desactivada)');
    await ok(admin, 'POST', `/accounts/${account.id}/unsuspend`);
    expect(cronFile()).not.toContain('(desactivada)');
  });
});
