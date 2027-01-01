import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { inflateSync } from 'node:zlib';
import jsQR from 'jsqr';
import type { AgentConfig } from '../../apps/agent/src/config';
import { Executor } from '../../apps/agent/src/exec';
import { detectPlatform } from '../../apps/agent/src/platform';
import { createAgentServer, listenOnSocket } from '../../apps/agent/src/server';
import { buildApp } from '../../apps/api/src/app';
import { loadConfig } from '../../apps/api/src/config';
import { createDb, migrate, type Db } from '../../apps/api/src/db';
import { createAgentClient } from '../../apps/api/src/lib/agent-client';
import { hashPassword } from '../../apps/api/src/lib/password';
import { stepAt, totpAt } from '../../apps/api/src/lib/totp';

export const ADMIN_PW = 'Admin-Prueba-2026!';

export async function startAgent() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'dpag-'));
  const sb = path.join(base, 'sb');
  const secret = randomBytes(32).toString('hex');
  const config: AgentConfig = {
    mode: 'sandbox',
    socketPath: path.join(base, 'a.sock'),
    socketGroup: null,
    secret,
    sandboxDir: sb,
    sitesRoot: path.join(sb, 'var/www/dogpanel'),
    homesRoot: path.join(sb, 'home'),
    backupDir: path.join(sb, 'var/backups/dogpanel'),
    logDir: path.join(sb, 'var/log/dogpanel'),
    stateDir: path.join(sb, 'var/lib/dogpanel'),
    panelPort: 8443,
    maxUploadBytes: 5 * 1024 * 1024,
    phpMaxChildren: 5,
    appMemoryMb: 512,
  };
  for (const d of [config.sitesRoot, config.backupDir, config.logDir, config.stateDir]) await mkdir(d, { recursive: true });
  const exec = new Executor(true);
  const server = createAgentServer({ config, exec, platform: await detectPlatform(), log: () => {} });
  await listenOnSocket(server, config.socketPath);
  return {
    config,
    exec,
    client: createAgentClient(config.socketPath, secret),
    close: async () => {
      await new Promise((r) => server.close(r));
      await rm(base, { recursive: true, force: true });
    },
  };
}

export async function startApi() {
  const agent = await startAgent();
  const db: Db = await createDb('pglite:memory');
  const config = loadConfig({
    env: 'test',
    databaseUrl: 'pglite:memory',
    agentSocket: agent.config.socketPath,
    agentSecret: agent.config.secret,
    migrationsDir: path.resolve(import.meta.dirname, '../../database/migrations'),
    cookieSecure: false,
    schedulerEnabled: false,
    mfaKey: randomBytes(32),
  });
  await migrate(db, config.migrationsDir);
  await db.query("INSERT INTO users (username, role, password_hash) VALUES ('admin', 'admin', $1)", [await hashPassword(ADMIN_PW)]);
  process.env.DOGPANEL_SITES_ROOT = agent.config.sitesRoot;
  // Software «instalado» en el servidor simulado: el equipo que ejecuta las pruebas no lo tiene. Cada prueba puede cambiarlo.
  const software = { php: ['8.2', '8.3'], dotnet: ['8', '10'], python: '3.11.9' as string | null, node: ['22'], apache: undefined as boolean | undefined, mariadb: true };
  type Status = { node: object; apache: boolean; mariadb: object; postgresql: object };
  const real = agent.client.call.bind(agent.client);
  agent.client.call = (async (...args: Parameters<typeof real>) => {
    const out = await real<Status>(...args);
    if (args[0] === 'versions.status') {
      return { ...out, php: software.php, dotnet: software.dotnet, python: software.python, node: { ...out.node, installed: software.node }, apache: software.apache ?? out.apache };
    }
    if (args[0] === 'db.status') return { mariadb: { ...out.mariadb, installed: software.mariadb }, postgresql: { ...out.postgresql, installed: true } };
    return out;
  }) as typeof agent.client.call;
  const app = await buildApp({ config, db, agent: agent.client, logger: process.env.DP_TEST_LOG ? { level: 'error' } : false });
  return {
    app,
    db,
    agent,
    software,
    close: async () => {
      await app.close();
      await db.close();
      await agent.close();
    },
  };
}

export interface Session {
  cookie: string;
  csrf: string;
}

type App = Awaited<ReturnType<typeof buildApp>>;

let addresses = 0;
const testIp = () => `172.16.${(addresses >> 8) & 255}.${addresses++ & 255}`;

/** Secretos que las pruebas han "registrado en su teléfono", por aplicación y usuario. */
const phones = new WeakMap<App, Map<string, string>>();

/** Lee el QR que entrega la API, igual que una aplicación autenticadora. */
export function scanQr(dataUri: string): string {
  const png = Buffer.from(dataUri.split(',')[1]!, 'base64');
  const width = png.readUInt32BE(16);
  const idat = png.subarray(png.indexOf('IDAT') + 4, png.indexOf('IEND') - 8);
  const raw = inflateSync(idat);
  const rgba = new Uint8ClampedArray(width * width * 4);
  for (let y = 0; y < width; y++) {
    for (let x = 0; x < width; x++) {
      const v = raw[y * (width + 1) + 1 + x]!;
      rgba.set([v, v, v, 255], (y * width + x) * 4);
    }
  }
  const found = jsQR(rgba, width, width);
  if (!found) throw new Error('QR ilegible');
  return found.data;
}

export async function passwordStep(app: App, username: string, password: string): Promise<Session & { mfa: 'setup' | 'verify' }> {
  // Cada inicio de sesión de las pruebas parte de una IP distinta (el límite por IP se prueba aparte).
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-forwarded-for': testIp() }, payload: { username, password } });
  if (r.statusCode !== 200) throw new Error(`login ${r.statusCode}: ${r.body}`);
  const c = r.cookies.find((x) => x.name === 'dp_session')!;
  return { cookie: `dp_session=${c.value}`, csrf: r.json().csrfToken, mfa: r.json().mfa };
}

function full(r: { statusCode: number; body: string; cookies: Array<{ name: string; value: string }>; json: () => { csrfToken: string } }): Session {
  if (r.statusCode !== 200) throw new Error(`2FA ${r.statusCode}: ${r.body}`);
  return { cookie: `dp_session=${r.cookies.find((x) => x.name === 'dp_session')!.value}`, csrf: r.json().csrfToken };
}

export async function login(app: App, username: string, password: string): Promise<Session> {
  const s = await passwordStep(app, username, password);
  const mine = phones.get(app) ?? new Map<string, string>();
  phones.set(app, mine);
  const ip = testIp();
  const post = (url: string, payload: object) => app.inject({ method: 'POST', url: `/api${url}`, headers: { ...authed(s), 'x-forwarded-for': ip }, payload });
  if (s.mfa === 'setup') {
    const qr = (await post('/auth/mfa/setup', {})).json().qr as string;
    const secret = new URL(scanQr(qr)).searchParams.get('secret')!;
    mine.set(username.toLowerCase(), secret);
    return full(await post('/auth/mfa/enable', { code: totpAt(secret, stepAt(Date.now())) }));
  }
  // Las pruebas entran varias veces en los mismos 30 s: se olvida el último código usado.
  await app.db.query('UPDATE users SET totp_last_step = NULL WHERE lower(username) = lower($1)', [username]);
  return full(await post('/auth/mfa/verify', { code: totpAt(mine.get(username.toLowerCase())!, stepAt(Date.now())) }));
}

export function authed(s: Session) {
  return { cookie: s.cookie, 'x-csrf-token': s.csrf };
}

/** La contraseña inicial de un cliente es temporal: estas pruebas no tratan de ese paso. */
export async function passwordAccepted(app: App, ...usernames: string[]): Promise<void> {
  for (const u of usernames) await app.db.query('UPDATE users SET must_change_password = false WHERE username = $1', [u]);
}

/** Alta de una cuenta y, aparte, de un dominio suyo (crear la cuenta ya no crea ninguno). */
export async function accountWithDomain(app: App, admin: Session, account: object, domain: string): Promise<{ account: { id: string; userId: string } }> {
  const post = async (url: string, payload: object) => {
    const r = await app.inject({ method: 'POST', url: `/api${url}`, headers: authed(admin), payload });
    if (r.statusCode !== 201) throw new Error(`POST ${url} → ${r.statusCode}: ${r.body}`);
    return r.json();
  };
  const made = await post('/accounts', account);
  await post('/sites', { domain, type: 'php', accountId: made.account.id });
  return made;
}

/** Usuario propietario para los dominios que crea el administrador. */
export async function ownerAccount(app: App, admin: Session): Promise<string> {
  const post = async (url: string, payload: object) => {
    const r = await app.inject({ method: 'POST', url: `/api${url}`, headers: authed(admin), payload });
    if (r.statusCode !== 201) throw new Error(`POST ${url} → ${r.statusCode}: ${r.body}`);
    return r.json();
  };
  const plan = await post('/plans', { name: 'Del administrador', maxSites: 20, maxSubdomains: 20, maxApps: 20, diskMb: 4096, enabledFeatures: ['aspnet'] });
  return (await post('/accounts', { username: 'propietario', password: 'Clave-Segura-Larga-26!', planId: plan.id })).account.id;
}
