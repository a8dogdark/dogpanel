/** Progreso de instalaciones por la API: historial, SSE con reconexión y permisos. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { OperationEvent } from '@dogpanel/shared';
import { ADMIN_PW, authed, login, startApi, type Session } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let base: string;

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  base = await ctx.app.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(() => ctx.close());

async function installNode(version = '22'): Promise<string> {
  const r = await ctx.app.inject({ method: 'POST', url: '/api/versions/node', headers: authed(admin), payload: { version } });
  expect(r.statusCode).toBe(200);
  return r.json().taskId;
}
const get = (url: string, s: Session = admin) => ctx.app.inject({ method: 'GET', url: `/api${url}`, headers: { cookie: s.cookie } });
async function finished(id: string) {
  for (let i = 0; i < 100; i++) {
    const r = await get(`/tasks/${id}/events`);
    if (r.json().task.status !== 'running') return r.json() as { task: { status: string }; available: boolean; events: OperationEvent[] };
    await new Promise((res) => setTimeout(res, 50));
  }
  throw new Error('la tarea no terminó');
}
const sse = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
const stream = async (id: string, headers: Record<string, string> = {}) =>
  (await fetch(`${base}/api/tasks/${id}/stream`, { headers: { cookie: admin.cookie, ...headers } })).text();

describe('consola de instalación', () => {
  it('cada instalación guarda su registro y puede consultarse después', async () => {
    const [a, b] = await Promise.all([installNode('22'), installNode('20')]);
    const [ra, rb] = await Promise.all([finished(a), finished(b)]);
    for (const r of [ra, rb]) {
      expect(r.task.status).toBe('succeeded');
      expect(r.available).toBe(true);
      expect(r.events.at(-1)!.stage).toBe('completed');
    }
    expect(ra.events[0]!.message).toBe('Instalación de Node.js 22');
    expect(rb.events[0]!.message).toBe('Instalación de Node.js 20');
    const later = await get(`/tasks/${a}/events?after=2`);
    expect(later.json().events[0].seq).toBe(3);
  });

  it('SSE entrega todo y, al reconectar, solo lo que faltaba', async () => {
    const id = await installNode();
    const all = await stream(id);
    const ids = sse(all);
    expect(ids).toEqual(ids.map((_, i) => i + 1));
    expect(all).toContain('event: task');
    expect(all).toContain('event: end');
    expect(sse(await stream(id, { 'last-event-id': '2' }))).toEqual(ids.slice(2));
  });

  it('una instalación rechazada queda como fallida con su motivo', async () => {
    const r = await ctx.app.inject({ method: 'POST', url: '/api/software/install', headers: authed(admin), payload: { component: 'no-existe' } });
    const out = await finished(r.json().taskId);
    expect(out.task.status).toBe('failed');
    expect(out.events.at(-1)).toMatchObject({ stage: 'failed', level: 'error' });
    expect(out.events.map((e) => e.message).join('\n')).toContain('Componente no permitido');
  });

  it('sin sesión o siendo otro cliente no se ve nada', async () => {
    const id = await installNode();
    await finished(id);
    expect((await ctx.app.inject({ method: 'GET', url: `/api/tasks/${id}/stream` })).statusCode).toBe(401);
    const post = (url: string, payload: object) => ctx.app.inject({ method: 'POST', url: `/api${url}`, headers: authed(admin), payload });
    const plan = await post('/plans', { name: 'Básico', diskMb: null, maxSites: 1, maxSubdomains: 1, maxDatabases: 1, maxSftp: 1, maxCron: 1, maxBackups: 1 });
    const account = await post('/accounts', { username: 'cliente', password: ADMIN_PW, planId: plan.json().id });
    expect(account.statusCode, account.body).toBeLessThan(300);
    await post('/sites', { domain: 'cliente.test', type: 'php', accountId: account.json().account.id });
    await ctx.db.query("UPDATE users SET must_change_password = false WHERE username = 'cliente'");
    const client = await login(ctx.app, 'cliente', ADMIN_PW);
    expect((await get(`/tasks/${id}/events`, client)).statusCode).toBe(404);
    expect((await get(`/tasks/${id}/stream`, client)).statusCode).toBe(404);
  });
});
