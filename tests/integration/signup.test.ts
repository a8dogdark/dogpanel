import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN_PW, authed, login, startApi, type Session } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let freePlan: string;
let paidPlan: string;
let hiddenPlan: string;

const pub = (method: string, url: string, payload?: unknown, ip = '10.0.0.1') =>
  ctx.app.inject({ method: method as 'GET', url: `/api${url}`, payload: payload as object, remoteAddress: ip });
/** Registro tal como lo envía el formulario: con datos completos y el sello del servidor. */
async function signup(body: Record<string, unknown>, ip = '10.0.0.1') {
  const formToken = (await pub('GET', '/public/config')).json().formToken as string;
  return pub('POST', '/public/signup', { fullName: 'Persona de Prueba', password: PW, passwordConfirm: PW, acceptTerms: true, formToken, ...body }, ip);
}
const PW = 'Clave-De-Prueba-9!';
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
  it('muestra los planes publicados pero no permite registrarse hasta que el administrador lo active', async () => {
    expect((await pub('GET', '/public/config')).json()).toMatchObject({ signupEnabled: false });
    expect((await pub('GET', '/public/plans')).json()).toHaveLength(2);
    const r = await signup({ planId: freePlan, username: 'maria', email: 'maria@ejemplo.com' });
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
  it('crea la cuenta con la contraseña elegida, asocia el plan y asigna un dominio de prueba', async () => {
    const r = await signup({ planId: freePlan, username: 'maria', email: 'Maria@Ejemplo.com' });
    expect(r.statusCode, r.body).toBe(201);
    const b = r.json();
    expect(b).toMatchObject({ username: 'maria', domain: 'maria.dogpanel.test', status: 'active', order: null, siteError: null });
    expect(Object.keys(b)).not.toContain('generatedPassword');

    const acc = (await ctx.db.query("SELECT a.status, a.plan_id FROM accounts a JOIN users u ON u.id = a.user_id WHERE u.username = 'maria'")).rows[0] as { status: string; plan_id: string };
    expect(acc).toMatchObject({ status: 'active', plan_id: freePlan });
    expect((await ctx.db.query("SELECT 1 FROM sites WHERE domain = 'maria.dogpanel.test'")).rows.length).toBe(1);

    const l = await pub('POST', '/auth/login', { username: 'maria', password: PW });
    expect(l.statusCode).toBe(200);
    expect(l.json().mustChangePassword).toBe(false);
    const u = (await ctx.db.query("SELECT email, full_name, terms_accepted_at FROM users WHERE username = 'maria'")).rows[0] as Record<string, unknown>;
    expect(u).toMatchObject({ email: 'maria@ejemplo.com', full_name: 'Persona de Prueba' });
    expect(u.terms_accepted_at).not.toBeNull();
  });

  it('exige nombre completo, contraseña válida y confirmada, términos, sello del formulario y la trampa vacía', async () => {
    const base = { planId: freePlan, username: 'zoe', email: 'zoe@ejemplo.com' };
    let n = 0;
    const ip = () => `10.2.0.${++n}`;
    expect((await signup({ ...base, fullName: 'Zoe' }, ip())).statusCode).toBe(422);
    expect((await signup({ ...base, password: 'corta', passwordConfirm: 'corta' }, ip())).statusCode).toBe(400);
    expect((await signup({ ...base, passwordConfirm: 'Otra-Clave-9!' }, ip())).statusCode).toBe(400);
    expect((await signup({ ...base, acceptTerms: false }, ip())).statusCode).toBe(422);
    expect((await signup({ ...base, formToken: '1.abc' }, ip())).statusCode).toBe(400);
    expect((await signup({ ...base, website: 'http://spam.example' }, ip())).statusCode).toBe(400);
    expect((await ctx.db.query("SELECT 1 FROM users WHERE username = 'zoe'")).rows).toHaveLength(0);
  });

  it('los límites del plan no se pueden alterar desde el navegador', async () => {
    const r = await signup({ planId: freePlan, username: 'trampa', email: 'trampa@ejemplo.com', diskMb: 999999, maxSites: 99, priceCents: 0, status: 'active', role: 'admin' }, '10.3.0.1');
    expect(r.statusCode, r.body).toBe(201);
    const row = (await ctx.db.query("SELECT u.role, p.disk_mb, p.max_sites FROM users u JOIN accounts a ON a.user_id = u.id JOIN plans p ON p.id = a.plan_id WHERE u.username = 'trampa'")).rows[0];
    expect(row).toMatchObject({ role: 'client', disk_mb: 500, max_sites: 1 });
  });

  it('usa el dominio propio si se indica', async () => {
    const r = await signup({ planId: freePlan, username: 'luis', email: 'luis@ejemplo.com', domain: 'luis-tienda.com' }, '10.0.0.2');
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().domain).toBe('luis-tienda.com');
    expect((await ctx.db.query("SELECT 1 FROM sites WHERE domain = 'luis-tienda.com'")).rows.length).toBe(1);
  });

  it('rechaza usuarios, correos, dominios y planes inválidos o repetidos', async () => {
    const base = { planId: freePlan, email: 'otro@ejemplo.com' };
    let n = 0;
    const ip = () => `10.1.0.${++n}`; // cada intento desde otra IP, para no tropezar con el límite de velocidad
    expect((await signup({ ...base, username: 'maria' }, ip())).statusCode).toBe(409);
    expect((await signup({ ...base, username: 'nuevo1', email: 'maria@ejemplo.com' }, ip())).statusCode).toBe(409);
    expect((await signup({ ...base, username: 'admin' }, ip())).statusCode).toBe(409);
    expect((await signup({ ...base, username: '1ab' }, ip())).statusCode).toBe(400);
    expect((await signup({ ...base, username: 'Con Espacio' }, ip())).statusCode).toBe(400);
    expect((await signup({ ...base, username: 'nuevo2', email: 'no-es-correo' }, ip())).statusCode).toBe(422);
    expect((await signup({ ...base, username: 'nuevo3', domain: 'maria.dogpanel.test' }, ip())).statusCode).toBe(409);
    expect((await signup({ ...base, username: 'nuevo4', planId: hiddenPlan }, ip())).statusCode).toBe(404);
    expect((await signup({ ...base, username: 'nuevo5', planId: '00000000-0000-4000-8000-000000000000' }, ip())).statusCode).toBe(404);
  });
});

describe('registro de un plan de pago', () => {
  let token: string;

  it('crea la cuenta pendiente de pago, sin sitio hasta que se pague', async () => {
    const r = await signup({ planId: paidPlan, username: 'ana', email: 'ana@ejemplo.com' }, '10.0.0.4');
    expect(r.statusCode, r.body).toBe(201);
    const b = r.json();
    expect(b).toMatchObject({ status: 'pending_payment', domain: 'ana.dogpanel.test' });
    expect(b.order).toMatchObject({ amountCents: 500, currency: 'USD' });
    token = b.order.token;
    expect((await ctx.db.query("SELECT 1 FROM sites WHERE domain = 'ana.dogpanel.test'")).rows.length).toBe(0);

    const o = (await pub('GET', `/public/orders/${token}`)).json();
    expect(o).toMatchObject({ status: 'pending', planName: 'Pro', amountCents: 500, username: 'ana', domain: 'ana.dogpanel.test' });
  });

  it('el cliente con pago pendiente ve su estado pero no puede operar', async () => {
    const ana = await login(ctx.app, 'ana', PW);
    const o = await ctx.app.inject({ method: 'GET', url: '/api/my/overview', headers: authed(ana) });
    expect(o.json()).toMatchObject({ account: { status: 'pending_payment' }, pendingOrderToken: token });
    const blocked = await ctx.app.inject({ method: 'GET', url: '/api/sites', headers: authed(ana) });
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe('ACCOUNT_PENDING_PAYMENT');
  });

  it('nadie puede activar su propio plan de pago: la solicitud la aprueba la administración', async () => {
    // La ruta de pago simulado ya no existe.
    expect([401, 404]).toContain((await pub('POST', `/public/orders/${token}/pay`, {}, '10.0.0.4')).statusCode);
    const ana = await login(ctx.app, 'ana', PW);
    const orders = (await admOk('GET', '/orders')) as Array<{ id: string; username: string; status: string }>;
    const mine = orders.find((o) => o.username === 'ana')!;
    expect(mine.status).toBe('pending');
    expect((await ctx.app.inject({ method: 'POST', url: `/api/orders/${mine.id}/approve`, headers: authed(ana) })).statusCode).toBe(403);
    expect(await admOk('POST', `/orders/${mine.id}/approve`)).toMatchObject({ ok: true, siteError: null });
    expect((await adm('POST', `/orders/${mine.id}/approve`)).statusCode).toBe(409);

    const sites = await ctx.app.inject({ method: 'GET', url: '/api/sites', headers: authed(ana) });
    expect((sites.json() as Array<{ domain: string }>).map((s) => s.domain)).toEqual(['ana.dogpanel.test']);
    const services = (await ctx.app.inject({ method: 'GET', url: '/api/my/services', headers: authed(ana) })).json();
    expect(services.services[0]).toMatchObject({ status: 'active', order: { status: 'paid' } });
    expect(services.services[0].expiresAt).not.toBeNull();
    expect((await pub('GET', `/public/orders/${token}`)).json().status).toBe('paid');
    expect((await pub('GET', `/public/orders/${'a'.repeat(32)}`)).statusCode).toBe(404);
  });

  it('un cliente contrata un segundo servicio, cambia entre ellos y no ve los ajenos', async () => {
    const ana = await login(ctx.app, 'ana', PW);
    const as = (method: string, url: string, payload?: unknown) => ctx.app.inject({ method: method as 'GET', url: `/api${url}`, headers: authed(ana), payload: payload as object });
    const made = await as('POST', '/my/services', { planId: freePlan, domain: 'segundo-ana.com' });
    expect(made.statusCode, made.body).toBe(201);
    const second = made.json().id as string;
    expect((await as('GET', '/my/services')).json().services).toHaveLength(2);
    expect((await as('POST', '/my/services', { planId: freePlan })).statusCode).toBe(409);

    const domains = async () => ((await as('GET', '/sites')).json() as Array<{ domain: string }>).map((s) => s.domain);
    expect(await domains()).toEqual(['ana.dogpanel.test']);
    expect((await as('POST', `/my/services/${second}/select`)).statusCode).toBe(200);
    expect(await domains()).toEqual(['segundo-ana.com']);
    expect((await as('GET', '/auth/me')).json().service).toMatchObject({ id: second, domain: 'segundo-ana.com' });

    const foreign = (await ctx.db.query("SELECT a.id FROM accounts a JOIN users u ON u.id = a.user_id WHERE u.username = 'maria'")).rows[0] as { id: string };
    expect((await as('POST', `/my/services/${foreign.id}/select`)).statusCode).toBe(404);
    const site = (await ctx.db.query("SELECT id FROM sites WHERE domain = 'maria.dogpanel.test'")).rows[0] as { id: string };
    expect((await as('GET', `/sites/${site.id}`)).statusCode).toBe(404);
    expect((await as('GET', `/logs/read?source=site:maria-dogpanel-test:access`)).statusCode).toBe(404);
    expect((await as('GET', '/logs/read?source=panel')).statusCode).toBe(404);

    // Borrar un servicio no borra al cliente mientras le quede otro.
    await admOk('DELETE', `/accounts/${second}`, { confirm: 'ana' });
    expect((await ctx.db.query("SELECT 1 FROM users WHERE username = 'ana'")).rows).toHaveLength(1);
    expect(await domains()).toEqual(['ana.dogpanel.test']);
  });

  it('el portal público solo admite clientes, y sus sesiones no se mezclan con las del panel', async () => {
    const portal = { 'x-dogpanel-portal': 'public' };
    const staff = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', headers: portal, payload: { username: 'admin', password: ADMIN_PW }, remoteAddress: '10.4.0.1' });
    expect(staff.statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'GET', url: '/api/accounts', headers: { ...portal, cookie: admin.cookie.replace('dp_session', 'dp_portal') } })).statusCode).toBe(401);
    const client = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', headers: portal, payload: { username: 'maria', password: PW }, remoteAddress: '10.4.0.2' });
    expect(client.statusCode).toBe(200);
    expect(client.cookies.map((c) => c.name)).toContain('dp_portal');
  });

  it('el administrador ve la cuenta pendiente y puede activarla a mano', async () => {
    const r = await signup({ planId: paidPlan, username: 'pedro', email: 'pedro@ejemplo.com' }, '10.0.0.5');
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
    for (let i = 0; i < 7; i++) codes.push((await signup({ planId: freePlan, username: `bot${i}x`, email: `bot${i}@ejemplo.com` }, '10.9.9.9')).statusCode);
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
