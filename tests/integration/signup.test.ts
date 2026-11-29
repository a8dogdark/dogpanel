import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkPasswordPolicy } from '@dogpanel/shared';
import { ADMIN_PW, authed, login, startApi, type Session } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let freePlan: string;
let paidPlan: string;
let hiddenPlan: string;

const pub = (method: string, url: string, payload?: unknown, ip = '10.0.0.1') =>
  ctx.app.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object, remoteAddress: ip });
const adm = (method: string, url: string, payload?: unknown) =>
  ctx.app.inject({ method: method as 'GET', url: `/api${url}`, headers: authed(admin), payload: payload as object });
const admOk = async (method: string, url: string, payload?: unknown) => {
  const r = await adm(method, url, payload);
  expect(r.statusCode, `${method} ${url} → ${r.body}`).toBeLessThan(300);
  return r.json();
};

beforeAll(async () => {
  ctx = await startApi();
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  freePlan = ((await admOk('POST', '/plans', { name: 'Gratis', diskMb: 500, maxSites: 1, public: true, priceCents: 0 })) as { id: string }).id;
  paidPlan = ((await admOk('POST', '/plans', { name: 'Pro', diskMb: 5000, maxSites: 5, public: true, priceCents: 500, currency: 'USD', billingPeriod: 'monthly' })) as { id: string }).id;
  hiddenPlan = ((await admOk('POST', '/plans', { name: 'Interno', public: false })) as { id: string }).id;
}, 30_000);

afterAll(async () => ctx?.close());

describe('registro público: desactivado por defecto', () => {
  it('no muestra planes ni permite registrarse hasta que el administrador lo active', async () => {
    expect((await pub('GET', '/public/config')).json()).toMatchObject({ signupEnabled: false });
    expect((await pub('GET', '/public/plans')).json()).toEqual([]);
    const r = await pub('POST', '/public/signup', { planId: freePlan, username: 'maria', email: 'maria@ejemplo.com' });
    expect(r.statusCode).toBe(403);
    expect(r.json().error.code).toBe('SIGNUP_DISABLED');
  });

  it('solo el administrador cambia los ajustes y se validan', async () => {
    expect((await pub('PUT', '/signup-settings', { enabled: true, freeDomainSuffix: 'x.test' })).statusCode).toBe(401);
    expect((await adm('PUT', '/signup-settings', { enabled: true, freeDomainSuffix: 'no es dominio' })).statusCode).toBe(422);
    const s = await admOk('PUT', '/signup-settings', { enabled: true, freeDomainSuffix: 'dogpanel.test' });
    expect(s).toMatchObject({ enabled: true, freeDomainSuffix: 'dogpanel.test' });
  });
});

describe('página de planes', () => {
  it('muestra solo los planes públicos, con su precio y sin datos internos', async () => {
    const plans = (await pub('GET', '/public/plans')).json() as Array<Record<string, unknown>>;
    expect(plans.map((p) => p.name)).toEqual(['Gratis', 'Pro']);
    expect(plans[0]).toMatchObject({ priceCents: 0, diskMb: 500, maxSites: 1 });
    expect(plans[1]).toMatchObject({ priceCents: 500, currency: 'USD', billingPeriod: 'monthly' });
    for (const p of plans) expect(Object.keys(p)).not.toContain('accounts');
  });

  it('el precio y la visibilidad de un plan se editan desde el panel', async () => {
    expect((await adm('PATCH', `/plans/${paidPlan}`, { currency: 'usd' })).statusCode).toBe(422);
    const p = await admOk('PATCH', `/plans/${paidPlan}`, { priceCents: 700 });
    expect(p).toMatchObject({ priceCents: 700, public: true });
    await admOk('PATCH', `/plans/${paidPlan}`, { priceCents: 500 });
  });
});

describe('registro de un plan gratuito', () => {
  it('pide solo usuario y correo, asigna un dominio de prueba y entrega una contraseña temporal', async () => {
    const r = await pub('POST', '/public/signup', { planId: freePlan, username: 'maria', email: 'Maria@Ejemplo.com' });
    expect(r.statusCode, r.body).toBe(201);
    const b = r.json();
    expect(b).toMatchObject({ username: 'maria', domain: 'maria.dogpanel.test', status: 'active', order: null, siteError: null });
    expect(checkPasswordPolicy(b.generatedPassword, 'maria').ok).toBe(true);

    const acc = (await ctx.db.query("SELECT a.status, a.plan_id FROM accounts a JOIN users u ON u.id = a.user_id WHERE u.username = 'maria'")).rows[0] as { status: string; plan_id: string };
    expect(acc).toMatchObject({ status: 'active', plan_id: freePlan });
    expect((await ctx.db.query("SELECT 1 FROM sites WHERE domain = 'maria.dogpanel.test'")).rows.length).toBe(1);

    // Entra con la contraseña temporal y se le exige cambiarla.
    const l = await pub('POST', '/auth/login', { username: 'maria', password: b.generatedPassword });
    expect(l.statusCode).toBe(200);
    expect(l.json().mustChangePassword).toBe(true);
    expect((await ctx.db.query("SELECT email FROM users WHERE username = 'maria'")).rows[0]).toMatchObject({ email: 'maria@ejemplo.com' });
  });

  it('usa el dominio propio si se indica', async () => {
    const r = await pub('POST', '/public/signup', { planId: freePlan, username: 'luis', email: 'luis@ejemplo.com', domain: 'luis-tienda.com' }, '10.0.0.2');
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().domain).toBe('luis-tienda.com');
    expect((await ctx.db.query("SELECT 1 FROM sites WHERE domain = 'luis-tienda.com'")).rows.length).toBe(1);
  });

  it('rechaza usuarios, correos, dominios y planes inválidos o repetidos', async () => {
    const base = { planId: freePlan, email: 'otro@ejemplo.com' };
    let n = 0;
    const ip = () => `10.1.0.${++n}`; // cada intento desde otra IP, para no tropezar con el límite de velocidad
    expect((await pub('POST', '/public/signup', { ...base, username: 'maria' }, ip())).statusCode).toBe(409);
    expect((await pub('POST', '/public/signup', { ...base, username: 'nuevo1', email: 'maria@ejemplo.com' }, ip())).statusCode).toBe(409);
    expect((await pub('POST', '/public/signup', { ...base, username: 'admin' }, ip())).statusCode).toBe(409);
    expect((await pub('POST', '/public/signup', { ...base, username: '1ab' }, ip())).statusCode).toBe(400);
    expect((await pub('POST', '/public/signup', { ...base, username: 'Con Espacio' }, ip())).statusCode).toBe(400);
    expect((await pub('POST', '/public/signup', { ...base, username: 'nuevo2', email: 'no-es-correo' }, ip())).statusCode).toBe(422);
    expect((await pub('POST', '/public/signup', { ...base, username: 'nuevo3', domain: 'maria.dogpanel.test' }, ip())).statusCode).toBe(409);
    expect((await pub('POST', '/public/signup', { ...base, username: 'nuevo4', planId: hiddenPlan }, ip())).statusCode).toBe(404);
    expect((await pub('POST', '/public/signup', { ...base, username: 'nuevo5', planId: '00000000-0000-4000-8000-000000000000' }, ip())).statusCode).toBe(404);
  });
});

describe('registro de un plan de pago', () => {
  let token: string;
  let password: string;

  it('crea la cuenta pendiente de pago, sin sitio hasta que se pague', async () => {
    const r = await pub('POST', '/public/signup', { planId: paidPlan, username: 'ana', email: 'ana@ejemplo.com' }, '10.0.0.4');
    expect(r.statusCode, r.body).toBe(201);
    const b = r.json();
    expect(b).toMatchObject({ status: 'pending_payment', domain: 'ana.dogpanel.test' });
    expect(b.order).toMatchObject({ amountCents: 500, currency: 'USD' });
    token = b.order.token;
    password = b.generatedPassword;
    expect((await ctx.db.query("SELECT 1 FROM sites WHERE domain = 'ana.dogpanel.test'")).rows.length).toBe(0);

    const o = (await pub('GET', `/public/orders/${token}`)).json();
    expect(o).toMatchObject({ status: 'pending', planName: 'Pro', amountCents: 500, username: 'ana', domain: 'ana.dogpanel.test', paymentsMode: 'test' });
  });

  it('el cliente con pago pendiente ve su estado pero no puede operar', async () => {
    await ctx.db.query("UPDATE users SET must_change_password = false WHERE username = 'ana'");
    const ana = await login(ctx.app, 'ana', password);
    const o = await ctx.app.inject({ method: 'GET', url: '/api/my/overview', headers: authed(ana) });
    expect(o.json()).toMatchObject({ account: { status: 'pending_payment' }, pendingOrderToken: token });
    const blocked = await ctx.app.inject({ method: 'GET', url: '/api/sites', headers: authed(ana) });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('ACCOUNT_PENDING_PAYMENT');
  });

  it('al pagar (modo de pruebas) se activa la cuenta y se crea su sitio', async () => {
    const r = await pub('POST', `/public/orders/${token}/pay`, {}, '10.0.0.4');
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ ok: true, status: 'active', siteError: null });
    expect((await ctx.db.query("SELECT 1 FROM sites WHERE domain = 'ana.dogpanel.test'")).rows.length).toBe(1);

    const ana = await login(ctx.app, 'ana', password);
    const sites = await ctx.app.inject({ method: 'GET', url: '/api/sites', headers: authed(ana) });
    expect(sites.statusCode).toBe(200);
    expect((sites.json() as Array<{ domain: string }>).map((s) => s.domain)).toEqual(['ana.dogpanel.test']);
    const o = await ctx.app.inject({ method: 'GET', url: '/api/my/overview', headers: authed(ana) });
    expect(o.json().pendingOrderToken).toBeNull();
    expect((await pub('GET', `/public/orders/${token}`)).json().status).toBe('paid');
  });

  it('no se puede pagar dos veces y los tokens falsos no revelan nada', async () => {
    expect((await pub('POST', `/public/orders/${token}/pay`, {}, '10.0.0.4')).statusCode).toBe(409);
    expect((await pub('GET', `/public/orders/${'a'.repeat(32)}`)).statusCode).toBe(404);
    expect([400, 404, 422]).toContain((await pub('GET', '/public/orders/no-es-un-token')).statusCode);
    expect([400, 404, 422]).toContain((await pub('POST', '/public/orders/1234/pay', {})).statusCode);
  });

  it('el administrador ve la cuenta pendiente y puede activarla a mano', async () => {
    const r = await pub('POST', '/public/signup', { planId: paidPlan, username: 'pedro', email: 'pedro@ejemplo.com' }, '10.0.0.5');
    expect(r.statusCode, r.body).toBe(201);
    const accounts = (await admOk('GET', '/accounts')) as Array<{ id: string; username: string; status: string }>;
    const pedro = accounts.find((a) => a.username === 'pedro')!;
    expect(pedro.status).toBe('pending_payment');
    expect((await adm('POST', `/accounts/${pedro.id}/suspend`, {})).statusCode).toBe(409);

    const act = await admOk('POST', `/accounts/${pedro.id}/activate`);
    expect(act).toMatchObject({ status: 'active', siteError: null });
    expect((await ctx.db.query("SELECT 1 FROM sites WHERE domain = 'pedro.dogpanel.test'")).rows.length).toBe(1);
    expect((await adm('POST', `/accounts/${pedro.id}/activate`)).statusCode).toBe(409);
  });
});

describe('protección contra abuso', () => {
  it('limita los registros por dirección IP', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 7; i++) codes.push((await pub('POST', '/public/signup', { planId: freePlan, username: `bot${i}x`, email: `bot${i}@ejemplo.com` }, '10.9.9.9')).statusCode);
    expect(codes.slice(0, 5).every((c) => c === 201)).toBe(true);
    expect(codes.slice(5)).toEqual([429, 429]);
  });

  it('un cliente registrado no puede usar el área del administrador', async () => {
    const maria = (await ctx.db.query("SELECT 1 FROM users WHERE username = 'maria'")).rows.length;
    expect(maria).toBe(1);
    expect((await pub('GET', '/accounts')).statusCode).toBe(401);
    expect((await pub('GET', '/plans')).statusCode).toBe(401);
  });
});
