import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Fail2banState, UpdateCheck } from '@dogpanel/shared';
import { parseAttackLog, parseBanTimes, parseFail2banLog } from '../../apps/agent/src/handlers/security-bans';
import { WELCOME_HTML } from '../../apps/agent/src/welcome';
import { applySiteById } from '../../apps/api/src/lib/hosting';
import { checkRelease } from '../../apps/api/src/lib/panel-release';
import { dailyUpdateCheck, OS_CHECK_EVERY_MS } from '../../apps/api/src/lib/system-updates';
import { ADMIN_PW, accountWithDomain, authed, login, passwordAccepted, startApi, type Session } from './helpers';

/** Bienvenida, PHP, bloqueos, limpieza de historiales, reinicio y comprobaciones periódicas. */
let ctx: Awaited<ReturnType<typeof startApi>>;
let admin: Session;
let ana: Session;
const PW = 'Clave-Cliente-26!';
const call = (s: Session, method: string, url: string, payload?: unknown) =>
  ctx.app.inject({ method: method as 'GET', url: `/api${url}`, headers: authed(s), payload: payload as object });
const ok = async <T = Record<string, unknown>>(s: Session, method: string, url: string, payload?: unknown): Promise<T> => {
  const r = await call(s, method, url, payload);
  expect(r.statusCode, `${method} ${url} → ${r.body}`).toBeLessThan(300);
  return r.json() as T;
};
const sandbox = (p: string) => path.join(ctx.agent.config.sandboxDir, p);
const anaSite = async () => (await ok<Array<{ id: string; slug: string; domain: string }>>(ana, 'GET', '/sites'))[0]!;
const docRoot = async () => (await ctx.db.query<{ p: string }>('SELECT doc_root AS p FROM sites WHERE domain = $1', ['ana.test'])).rows[0]!.p;

/** Respuestas del agente que en el equipo de pruebas no existen (Fail2ban, gestor de paquetes). */
const fake: Record<string, (params: unknown) => unknown> = {};

beforeAll(async () => {
  ctx = await startApi();
  const real = ctx.agent.client.call;
  ctx.agent.client.call = (async (...args: Parameters<typeof real>) => (fake[args[0]] ? fake[args[0]]!(args[1]) : real(...args))) as typeof real;
  mkdirSync(sandbox('etc/nginx/conf.d'), { recursive: true });
  writeFileSync(sandbox('etc/nginx/conf.d/dogpanel-guard.conf'), 'map $request_uri $dp_attack { default ""; }\n');
  admin = await login(ctx.app, 'admin', ADMIN_PW);
  const plan = await ok<{ id: string }>(admin, 'POST', '/plans', { name: 'Hosting', maxSites: 3, diskMb: 20_480 });
  await accountWithDomain(ctx.app, admin, { username: 'ana', password: PW, planId: plan.id }, 'ana.test');
  await passwordAccepted(ctx.app, 'ana');
  ana = await login(ctx.app, 'ana', PW);
}, 60_000);
afterAll(async () => ctx?.close?.());

describe('dominio nuevo', () => {
  const siteDir = async () => path.join(ctx.agent.config.sitesRoot, (await anaSite()).slug);
  const webDir = async () => {
    const s = await anaSite();
    const list = await ok<{ entries: Array<{ name: string }> }>(ana, 'GET', `/files/list?siteId=${s.id}&path=${await docRoot()}`);
    return list.entries.map((e) => e.name);
  };

  it('trae la página de bienvenida exacta y ninguna carpeta de más', async () => {
    const s = await anaSite();
    const read = await ok<{ content: string }>(ana, 'GET', `/files/read?siteId=${s.id}&path=${await docRoot()}/index.html`);
    expect(read.content).toBe(WELCOME_HTML);
    expect(read.content).toContain('¡Tu sitio está listo para comenzar!');
    const root = await ok<{ entries: Array<{ name: string }> }>(ana, 'GET', `/files/list?siteId=${s.id}&path=`);
    const names = root.entries.map((e) => e.name);
    expect(names).toContain('public_html');
    for (const n of ['deploy', 'app', 'process']) expect(names).not.toContain(n);
    expect((await ctx.db.query('SELECT 1 FROM sites WHERE welcome_pending')).rows).toHaveLength(0);
    expect(readdirSync(await siteDir()).length).toBeGreaterThan(0);
  });

  it('no se repone si el usuario la borra ni pisa la suya', async () => {
    const s = await anaSite();
    const index = `${await docRoot()}/index.html`;
    await ok(ana, 'POST', '/files/delete', { siteId: s.id, path: index });
    await applySiteById(ctx.app, s.id, 'test');
    expect(await webDir()).not.toContain('index.html');
    await ok(ana, 'PUT', '/files/write', { siteId: s.id, path: index, content: '<h1>mio</h1>' });
    await applySiteById(ctx.app, s.id, 'test');
    expect((await ok<{ content: string }>(ana, 'GET', `/files/read?siteId=${s.id}&path=${index}`)).content).toBe('<h1>mio</h1>');
  });

  it('su PHP arranca con 1 GB de subida y POST, y su Nginx reconoce ataques', async () => {
    const s = await anaSite();
    const pool = readFileSync(sandbox(`etc/dogpanel/php/${s.slug}.conf`), 'utf8');
    expect(pool).toMatch(/upload_max_filesize\]?\s*=\s*1024M/);
    const mb = (k: string) => Number(new RegExp(`${k}\\]?\\s*=\\s*(\\d+)M`).exec(pool)![1]);
    expect(mb('post_max_size')).toBeGreaterThanOrEqual(mb('upload_max_filesize'));
    expect(mb('memory_limit')).toBe(256);
    const vhost = readFileSync(sandbox(`etc/nginx/dogpanel/sites/${s.slug}.conf`), 'utf8');
    expect(vhost).toContain('return 302 https://www.google.com/');
    expect(Number(/client_max_body_size (\d+)m/.exec(vhost)![1])).toBeGreaterThanOrEqual(1024);
  });
});

describe('inicio de sesión del panel', () => {
  let n = 0;
  const attempt = (password: string) =>
    ctx.app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-forwarded-for': `192.0.2.${++n}` }, payload: { username: 'ana', password } });
  const locked = () => ok<Array<{ id: string; username: string; reason: string }>>(admin, 'GET', '/security/locked-users');

  it('admite tres fallos, bloquea al cuarto y el administrador puede desbloquear', async () => {
    for (let i = 0; i < 3; i++) expect((await attempt('mala')).statusCode).toBe(401);
    expect(await locked()).toHaveLength(0);
    // Un acceso completo (con su segundo factor) borra la cuenta de fallos.
    ana = await login(ctx.app, 'ana', PW);
    for (let i = 0; i < 3; i++) await attempt('mala');
    ana = await login(ctx.app, 'ana', PW);
    for (let i = 0; i < 4; i++) await attempt('mala');
    const list = await locked();
    expect(list.map((u) => u.username)).toEqual(['ana']);
    expect(list[0]!.reason).toContain('contraseña');
    expect((await attempt(PW)).statusCode).not.toBe(200);
    expect((await call(ana, 'POST', `/security/locked-users/${list[0]!.id}/unlock`)).statusCode).toBeGreaterThanOrEqual(401);
    await ok(admin, 'POST', `/security/locked-users/${list[0]!.id}/unlock`);
    expect((await attempt(PW)).statusCode).toBe(200);
    ana = await login(ctx.app, 'ana', PW);
  });
});

describe('bloqueos de Fail2ban', () => {
  it('lee los formatos reales de Fail2ban y de Nginx', () => {
    expect(parseBanTimes('198.51.100.9 \t2027-01-02 12:19:24 + 86400 = 2027-01-03 12:19:24')[0]).toMatchObject({ ip: '198.51.100.9', expiresAt: new Date('2027-01-03T12:19:24').toISOString() });
    const log = parseFail2banLog(
      [
        '2027-01-02 12:19:35,306 fail2ban.filter         [17994]: INFO    [dogpanel-web] Found 198.51.100.9 - 2027-01-02 12:19:24',
        '2027-01-02 12:19:35,495 fail2ban.actions        [17994]: NOTICE  [dogpanel-web] Ban 198.51.100.9',
        '2027-01-02 12:20:23,145 fail2ban.actions        [18237]: NOTICE  [dogpanel-web] Restore Ban 198.51.100.9',
        '2027-01-02 12:20:30,354 fail2ban.actions        [18237]: NOTICE  [dogpanel-web] Unban 198.51.100.9',
      ].join('\n'),
    );
    expect(log.map((e) => e.type)).toEqual(['Found', 'Ban', 'Unban']);
    expect(parseAttackLog('198.51.100.9 [02/Jan/2027:12:19:24 -0300] dp-attack probe 302 GET "h.test" "/.env"', 'dogpanel-web')[0]).toMatchObject({
      rule: 'probe',
      status: 302,
      request: 'GET h.test/.env',
      at: '2027-01-02T15:19:24.000Z',
    });
  });

  const now = () => new Date().toISOString();
  let jails: Record<string, string[]> = { sshd: ['203.0.113.7'], 'dogpanel-web': ['203.0.113.7', '198.51.100.9'] };
  const banned = new Map<string, string>();
  const state = (): Fail2banState => ({
    installed: true,
    running: true,
    trusted: [],
    events: [{ at: now(), jail: 'dogpanel-web', type: 'Attack', ip: '198.51.100.9', rule: 'sqli-union', status: 302, request: 'GET h/x' }],
    jails: Object.entries(jails).map(([name, ips]) => ({
      name,
      currentlyFailed: 0,
      totalFailed: 3,
      currentlyBanned: ips.length,
      totalBanned: ips.length,
      banned: ips.map((ip) => {
        const at = banned.get(name + ip) ?? now();
        banned.set(name + ip, at);
        return { ip, bannedAt: at, expiresAt: null };
      }),
    })),
  });
  type Bans = { active: Array<{ ip: string; jail: string; service: string; reason: string; events: number; manual: boolean }>; history: Array<{ ip: string; jail: string; endedBy: string | null }> };

  it('lista cada IP con su servicio y motivo, desbloquea y guarda el historial', async () => {
    fake['security.fail2ban'] = state;
    fake['security.blocks'] = (p) => ({ jails: Object.keys(jails).filter((j) => jails[j]!.includes((p as { ip: string }).ip)), firewall: [] });
    fake['security.unban'] = (p) => {
      const { jail, ip } = p as { jail: string; ip: string };
      jails = { ...jails, [jail]: jails[jail]!.filter((x) => x !== ip) };
      return { unbanned: true };
    };
    const first = await ok<Bans>(admin, 'GET', '/security/bans');
    expect(first.active).toHaveLength(3);
    expect(first.active.find((b) => b.jail === 'sshd')).toMatchObject({ service: 'SSH', manual: false });
    expect(first.active.find((b) => b.ip === '198.51.100.9')).toMatchObject({ service: 'Servidor web', reason: 'Solicitud HTTP maliciosa: sqli-union', events: 1 });
    const out = await ok<{ unbanned: string[]; remaining: { jails: string[] } }>(admin, 'POST', '/security/bans/unban', { ip: '203.0.113.7', jail: 'sshd' });
    // Sigue bloqueada por la otra jail: se dice.
    expect(out.remaining.jails).toEqual(['dogpanel-web']);
    const after = await ok<Bans>(admin, 'GET', '/security/bans');
    expect(after.active).toHaveLength(2);
    expect(after.history).toEqual([expect.objectContaining({ ip: '203.0.113.7', jail: 'sshd', endedBy: 'admin' })]);
    await ok(admin, 'POST', '/security/bans/unban', { ip: '203.0.113.7', jail: 'dogpanel-web', all: true });
    expect((await ctx.db.query("SELECT 1 FROM audit_log WHERE action = 'security.ip_unban'")).rows.length).toBe(2);
    expect((await call(ana, 'GET', '/security/bans')).statusCode).toBe(403);
    expect((await call(admin, 'POST', '/security/bans', { ip: 'no-es-ip', jail: 'sshd' })).statusCode).toBe(422);
  });
});

describe('limpieza de historiales', () => {
  it('borra tareas terminadas y nunca las que están en curso', async () => {
    await ctx.db.query("INSERT INTO tasks (type, title, status, created_by) VALUES ('software.install','a','succeeded','admin'), ('updates.check','b','failed','admin'), ('software.install','c','running','admin')");
    const ids = (await ctx.db.query<{ id: string }>("SELECT id FROM tasks WHERE title IN ('a','b','c') ORDER BY title")).rows.map((r) => r.id);
    expect((await call(ana, 'DELETE', '/tasks', { all: true })).statusCode).toBe(403);
    expect(await ok(admin, 'DELETE', '/tasks', { ids: [ids[1], ids[2]] })).toEqual({ deleted: 1, skipped: 1 });
    await ok(admin, 'DELETE', '/tasks', { all: true, installsOnly: true });
    expect((await ctx.db.query<{ title: string }>("SELECT title FROM tasks WHERE title IN ('a','b','c')")).rows).toEqual([{ title: 'c' }]);
  });

  it('borra auditoría por selección o completa y deja una sola anotación', async () => {
    const rows = await ok<Array<{ id: number }>>(admin, 'GET', '/audit?limit=5');
    expect(await ok(admin, 'DELETE', '/audit', { ids: [rows[0]!.id, rows[1]!.id] })).toEqual({ deleted: 2 });
    expect((await call(ana, 'DELETE', '/audit', { all: true })).statusCode).toBe(403);
    await ctx.db.query('DELETE FROM audit_log WHERE action = $1', ['auth.forbidden']);
    await ok(admin, 'DELETE', '/audit', { all: true });
    expect((await ctx.db.query<{ action: string }>('SELECT action FROM audit_log')).rows).toEqual([{ action: 'audit.purge' }]);
  });

  it('vacía un log y borra líneas, solo en las fuentes permitidas', async () => {
    const file = sandbox('var/log/nginx/dogpanel-attacks.log');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'uno\ndos\ntres\n');
    writeFileSync(`${file}.1`, 'vieja\n');
    expect(await ok(admin, 'POST', '/logs/delete-lines', { source: 'nginx:attacks', lines: ['dos', 'no-está'] })).toEqual({ deleted: 1, notFound: 1 });
    expect(readFileSync(file, 'utf8')).toBe('uno\ntres\n');
    // El servicio sigue escribiendo en el mismo archivo.
    appendFileSync(file, 'cuatro\n');
    expect(await ok(admin, 'POST', '/logs/truncate', { source: 'nginx:attacks', rotated: true })).toMatchObject({ rotatedRemoved: 1 });
    expect(readFileSync(file, 'utf8')).toBe('');
    rmSync(file);
    for (const source of ['../../etc/passwd', 'unit:nginx.service', 'inventada']) {
      expect((await call(admin, 'POST', '/logs/truncate', { source })).statusCode, source).toBeGreaterThanOrEqual(400);
    }
    expect((await call(ana, 'POST', '/logs/truncate', { source: 'nginx:attacks' })).statusCode).toBe(403);
  });
});

describe('reinicio del servidor', () => {
  it('exige confirmación y permiso, se niega con tareas en curso y usa systemd', async () => {
    expect((await call(ana, 'POST', '/system/reboot', { confirm: 'REINICIAR' })).statusCode).toBe(403);
    expect((await call(admin, 'POST', '/system/reboot', {})).statusCode).toBe(422);
    await ctx.db.query("INSERT INTO tasks (type, title, status, created_by) VALUES ('backup.create','copia','running','admin')");
    expect((await call(admin, 'POST', '/system/reboot', { confirm: 'REINICIAR' })).statusCode).toBe(409);
    await ctx.db.query("DELETE FROM tasks WHERE status = 'running'");
    const before = await ok<{ bootId: string; bootedAt: string }>(admin, 'GET', '/system/boot');
    const r = await call(admin, 'POST', '/system/reboot', { confirm: 'REINICIAR' });
    expect(r.statusCode, r.body).toBe(202);
    expect(r.json().bootId).toBe(before.bootId);
    const run = ctx.agent.exec.log.find((l) => l.cmd === 'systemd-run' && l.args.includes('reboot'))!;
    expect(run.args).toEqual(expect.arrayContaining(['--unit=dogpanel-reboot', '--on-active=5s', '--', '/usr/bin/systemctl', 'reboot']));
  });
});

describe('comprobaciones periódicas', () => {
  it('busca actualizaciones una vez al día, sin solaparse, y avisa de las pendientes', async () => {
    let calls = 0;
    const check = { distro: 'Debian', manager: 'apt', checkedAt: new Date().toISOString(), rebootRequired: false, packages: [{ name: 'a' }, { name: 'b' }], components: [] };
    fake['updates.check'] = async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 50));
      return check as unknown as UpdateCheck;
    };
    expect((await Promise.all([dailyUpdateCheck(ctx.app), dailyUpdateCheck(ctx.app)])).sort()).toEqual([false, true]);
    expect(calls).toBe(1);
    expect(await dailyUpdateCheck(ctx.app)).toBe(false);
    expect(await dailyUpdateCheck(ctx.app, new Date(Date.now() + OS_CHECK_EVERY_MS + 1000))).toBe(true);
    expect(calls).toBe(2);
    expect(await ok(admin, 'GET', '/updates/notice')).toEqual({ pending: 2 });
    // Un fallo no hace desaparecer el aviso.
    fake['updates.check'] = () => Promise.reject(new Error('sin red'));
    await dailyUpdateCheck(ctx.app, new Date(Date.now() + 2 * OS_CHECK_EVERY_MS));
    expect(await ok(admin, 'GET', '/updates/notice')).toEqual({ pending: 2 });
    expect((await ok<{ lastError: string }>(admin, 'GET', '/updates')).lastError).toContain('sin red');
  });

  it('varias sesiones a la vez hacen una sola consulta a GitHub', async () => {
    let calls = 0;
    const slow = (async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 50));
      return new Response('{}', { status: 403 });
    }) as typeof fetch;
    const [a, b] = await Promise.all([checkRelease(ctx.db, slow), checkRelease(ctx.db, slow)]);
    expect(a).toBe(b);
    expect(calls).toBe(1);
  });
});
