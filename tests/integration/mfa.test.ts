/** Doble factor obligatorio: alta, bloqueo de rutas, reutilización, recuperación y restablecimiento. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, matchTotp, otpauthUri, qrDataUri, stepAt, totpAt, base32Encode } from '../../apps/api/src/lib/totp';
import { ADMIN_PW, authed, login, passwordStep, scanQr, startApi, type Session } from './helpers';

let ctx: Awaited<ReturnType<typeof startApi>>;
beforeAll(async () => {
  ctx = await startApi();
});
afterAll(() => ctx.close());

const PW = 'Clave-Segura-2026!';
let n = 0;
const ip = () => `10.${(n >> 8) & 255}.${n & 255}.${(n++ % 250) + 1}`;
const req = (method: 'GET' | 'POST' | 'PATCH', url: string, s: Session | null, payload?: object) =>
  // Cada petición desde una IP distinta: aquí se prueban los límites por cuenta, no los de IP.
  ctx.app.inject({ method, url: `/api${url}`, headers: { ...(s ? authed(s) : {}), 'x-forwarded-for': ip() }, ...(payload ? { payload } : {}) });
const cookieOf = (r: { cookies: Array<{ name: string; value: string }>; json: () => { csrfToken: string } }): Session => ({
  cookie: `dp_session=${r.cookies.find((c) => c.name === 'dp_session')!.value}`,
  csrf: r.json().csrfToken,
});
const secretOf = (qr: string) => new URL(scanQr(qr)).searchParams.get('secret')!;
const now = (secret: string, d = 0) => totpAt(secret, stepAt(Date.now()) + d);
/** Como si hubieran pasado 30 s: permite usar otra vez el paso actual. */
const nextPeriod = () => ctx.db.query('UPDATE users SET totp_last_step = NULL');
const unlock = () => ctx.db.query('UPDATE users SET mfa_failed = 0, failed_attempts = 0, locked_until = NULL');

describe('TOTP (RFC 6238)', () => {
  it('coincide con los vectores del estándar y tolera solo ±30 s', () => {
    const secret = base32Encode(Buffer.from('12345678901234567890'));
    expect(totpAt(secret, stepAt(59_000), 8)).toBe('94287082');
    expect(totpAt(secret, stepAt(1_111_111_109_000), 8)).toBe('07081804');
    expect(totpAt(secret, stepAt(20_000_000_000_000), 8)).toBe('65353130');
    const t = 1_700_000_000_000;
    for (const d of [-1, 0, 1]) expect(matchTotp(secret, totpAt(secret, stepAt(t) + d), t)).toBe(stepAt(t) + d);
    for (const d of [-2, 2]) expect(matchTotp(secret, totpAt(secret, stepAt(t) + d), t)).toBeNull();
    expect(matchTotp(secret, 'abcdef', t)).toBeNull();
  });

  it('el QR contiene una URI otpauth estándar y el cifrado está ligado al usuario', () => {
    const uri = otpauthUri('ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 'ana.p');
    expect(scanQr(qrDataUri(uri))).toBe(uri);
    expect(uri).toBe('otpauth://totp/DogPanel:ana.p?secret=ABCDEFGHIJKLMNOPQRSTUVWXYZ234567&issuer=DogPanel&algorithm=SHA1&digits=6&period=30');
    const key = Buffer.alloc(32, 7);
    const stored = encryptSecret(key, 'u1', 'SECRETO');
    expect(stored).not.toContain('SECRETO');
    expect(decryptSecret(key, 'u1', stored)).toBe('SECRETO');
    expect(() => decryptSecret(key, 'u2', stored)).toThrow();
  });
});

describe('doble factor obligatorio', () => {
  const PRIVATE = ['/sites', '/admins', '/tasks', '/databases', '/software', '/settings', '/mfa/users', '/auth/sessions', '/auth/mfa/status', '/files/list'];
  let recovery: string[];
  let secret: string;
  let admin: Session;

  it('sin configurar el 2FA no hay acceso a nada y el QR es obligatorio', async () => {
    const s = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    expect(s.mfa).toBe('setup');
    for (const url of PRIVATE) {
      const r = await req('GET', url, s);
      expect([url, r.statusCode, r.json().error?.code]).toEqual([url, 403, 'MFA_SETUP_REQUIRED']);
    }
    expect((await req('POST', '/auth/change-password', s, { currentPassword: ADMIN_PW, newPassword: 'Otra-Clave-2026!' })).statusCode).toBe(403);
    const me = (await req('GET', '/auth/me', s)).json();
    expect(me).toMatchObject({ mfa: 'setup', permissions: [] });
    // Sin token CSRF no se puede ni empezar.
    expect((await ctx.app.inject({ method: 'POST', url: '/api/auth/mfa/setup', headers: { cookie: s.cookie } })).json().error.code).toBe('CSRF');

    const setup = await req('POST', '/auth/mfa/setup', s);
    expect(Object.keys(setup.json()).sort()).toEqual(['account', 'issuer', 'qr']);
    secret = secretOf(setup.json().qr);
    expect(secretOf((await req('POST', '/auth/mfa/setup', s)).json().qr)).toBe(secret);
    expect((await req('POST', '/auth/mfa/enable', s, { code: now(secret, 5) })).json().error.code).toBe('INVALID_CODE');

    const done = await req('POST', '/auth/mfa/enable', s, { code: now(secret) });
    expect(done.statusCode, done.body).toBe(200);
    recovery = done.json().recoveryCodes;
    expect(new Set(recovery).size).toBe(10);
    admin = cookieOf(done);
    expect(admin.cookie).not.toBe(s.cookie);
    expect((await req('GET', '/admins', admin)).statusCode).toBe(200);
    expect((await req('GET', '/admins', s)).statusCode).toBe(401);
  });

  it('la base de datos y la API no exponen secretos ni códigos', async () => {
    const dump = JSON.stringify([
      (await ctx.db.query('SELECT * FROM users')).rows,
      (await ctx.db.query('SELECT * FROM sessions')).rows,
      (await ctx.db.query('SELECT * FROM recovery_codes')).rows,
      (await ctx.db.query('SELECT * FROM audit_log')).rows,
      (await req('GET', '/mfa/users', admin)).json(),
      (await req('GET', '/admins', admin)).json(),
      (await req('GET', '/auth/me', admin)).json(),
    ]);
    expect(dump).not.toContain(secret);
    for (const c of recovery) {
      expect(dump).not.toContain(c);
      expect(dump).not.toContain(c.replace(/-/g, ''));
    }
  });

  it('cada inicio de sesión pide el código, y un código no sirve dos veces', async () => {
    await nextPeriod();
    const s = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    expect(s.mfa).toBe('verify');
    expect((await req('GET', '/sites', s)).json().error.code).toBe('MFA_REQUIRED');
    expect((await req('POST', '/auth/mfa/setup', s)).statusCode).toBe(409);
    const code = now(secret);
    expect((await req('POST', '/auth/mfa/verify', s, { code })).statusCode).toBe(200);
    const again = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    expect((await req('POST', '/auth/mfa/verify', again, { code })).json().error.code).toBe('INVALID_CODE');
    await unlock();
  });

  it('cada código de recuperación sirve una sola vez', async () => {
    const a = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    expect((await req('POST', '/auth/mfa/verify', a, { recoveryCode: recovery[0]!.toLowerCase() })).statusCode).toBe(200);
    const b = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    expect((await req('POST', '/auth/mfa/verify', b, { recoveryCode: recovery[0]! })).statusCode).toBe(400);
    const ok = await req('POST', '/auth/mfa/verify', b, { recoveryCode: recovery[1]! });
    admin = cookieOf(ok);
    expect((await req('GET', '/auth/mfa/status', admin)).json().recoveryRemaining).toBe(8);
    expect((await req('GET', '/auth/me', admin)).json().notices[0].message).toContain('código de recuperación');
  });

  it('regenerar exige contraseña y código, e invalida los anteriores', async () => {
    await nextPeriod();
    expect((await req('POST', '/auth/mfa/recovery-codes', admin, { password: 'mala', code: now(secret) })).json().error.code).toBe('INVALID_PASSWORD');
    const r = await req('POST', '/auth/mfa/recovery-codes', admin, { password: ADMIN_PW, code: now(secret) });
    expect(r.statusCode, r.body).toBe(200);
    const s = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    expect((await req('POST', '/auth/mfa/verify', s, { recoveryCode: recovery[5]! })).statusCode).toBe(400);
    recovery = r.json().recoveryCodes;
    await unlock();
  });

  it('limita los intentos, también en paralelo, y bloquea la cuenta', async () => {
    const s = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    const bad = now(secret, 9);
    const all = await Promise.all(Array.from({ length: 9 }, () => req('POST', '/auth/mfa/verify', s, { code: bad })));
    const codes = all.map((r) => r.statusCode).sort();
    expect(codes.filter((c) => c === 400).length).toBe(8);
    expect(codes).toContain(429);
    await nextPeriod();
    expect((await req('POST', '/auth/mfa/verify', s, { code: now(secret) })).statusCode).toBe(429);
    expect((await req('POST', '/auth/login', null, { username: 'admin', password: ADMIN_PW })).statusCode).toBe(429);
    await unlock();
  });

  it('además limita por dirección IP', async () => {
    const s = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    let last = 0;
    for (let i = 0; i < 11; i++) {
      await unlock();
      last = (await ctx.app.inject({ method: 'POST', url: '/api/auth/mfa/verify', headers: { ...authed(s), 'x-forwarded-for': '192.0.2.9' }, payload: { code: now(secret, 9) } })).statusCode;
    }
    expect(last).toBe(429);
    await unlock();
  });

  it('las sesiones provisionales y las completas caducan', async () => {
    const s = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    const left = await ctx.db.query<{ m: number }>('SELECT round(extract(epoch FROM expires_at - now()) / 60)::int AS m FROM sessions WHERE NOT mfa_ok ORDER BY created_at DESC LIMIT 1');
    expect(left.rows[0]!.m).toBeLessThanOrEqual(10);
    await ctx.db.query("UPDATE sessions SET expires_at = now() - interval '1 second'");
    expect((await req('GET', '/auth/me', s)).statusCode).toBe(401);
    expect((await req('GET', '/admins', admin)).statusCode).toBe(401);
    await nextPeriod();
    const p = await passwordStep(ctx.app, 'admin', ADMIN_PW);
    admin = cookieOf(await req('POST', '/auth/mfa/verify', p, { code: now(secret) }));
  });

  it('usuarios nuevos y clientes quedan pendientes; el restablecimiento es controlado y auditado', async () => {
    expect((await req('POST', '/admins', admin, { firstName: 'Opera', username: 'opera', email: 'opera@example.com', password: PW, passwordConfirm: PW, permissions: ['domains.view'], mustChangePassword: false, currentPassword: ADMIN_PW })).statusCode).toBe(201);
    const plan = (await req('POST', '/plans', admin, { name: 'Básico', diskMb: null, maxSites: 1, maxSubdomains: 1, maxDatabases: 1, maxSftp: 1, maxCron: 1, maxBackups: 1 })).json();
    expect((await req('POST', '/accounts', admin, { username: 'cliente', password: PW, planId: plan.id })).statusCode).toBeLessThan(300);
    for (const u of ['opera', 'cliente']) {
      const s = await passwordStep(ctx.app, u, PW);
      expect(s.mfa).toBe('setup');
      expect((await req('GET', '/sites', s)).json().error.code).toBe('MFA_SETUP_REQUIRED');
    }
    const client = await login(ctx.app, 'cliente', PW);
    // El cliente no administra el 2FA de nadie.
    expect((await req('GET', '/mfa/users', client)).statusCode).toBe(403);
    const list = (await req('GET', '/mfa/users', admin)).json() as Array<{ id: string; username: string; enabledAt: string | null }>;
    expect(list.map((u) => u.username).sort()).toEqual(['admin', 'cliente', 'opera']);
    const target = list.find((u) => u.username === 'cliente')!;
    expect(target.enabledAt).toBeTruthy();
    const url = `/mfa/users/${target.id}/reset`;
    await nextPeriod();
    expect((await req('POST', url, client, { password: PW, code: '000000', reason: 'intruso' })).statusCode).toBe(403);
    expect((await req('POST', url, admin, { password: ADMIN_PW, code: now(secret, 9), reason: 'perdió el móvil' })).statusCode).toBe(400);
    expect((await req('POST', url, admin, { password: ADMIN_PW, code: now(secret), reason: 'perdió el móvil' })).statusCode).toBe(200);
    expect((await req('GET', '/auth/me', client)).statusCode).toBe(401);
    expect((await passwordStep(ctx.app, 'cliente', PW)).mfa).toBe('setup');
    expect((await ctx.db.query("SELECT 1 FROM audit_log WHERE action = 'mfa.admin_reset' AND username = 'admin' AND target = 'cliente'")).rows).toHaveLength(1);
    expect((await ctx.db.query("SELECT message FROM user_notices WHERE user_id = $1", [target.id])).rows).toHaveLength(1);
    const self = list.find((u) => u.username === 'admin')!;
    await nextPeriod();
    expect((await req('POST', `/mfa/users/${self.id}/reset`, admin, { password: ADMIN_PW, code: now(secret), reason: 'yo mismo' })).statusCode).toBe(409);
  });

  it('revocar el propio autenticador cierra las sesiones y obliga a registrar otro', async () => {
    await nextPeriod();
    expect((await req('POST', '/auth/mfa/revoke', admin, { password: ADMIN_PW, code: now(secret) })).statusCode).toBe(200);
    expect((await req('GET', '/admins', admin)).statusCode).toBe(401);
    expect((await passwordStep(ctx.app, 'admin', ADMIN_PW)).mfa).toBe('setup');
  });
});
