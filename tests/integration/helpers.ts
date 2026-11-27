import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentConfig } from '../../apps/agent/src/config';
import { Executor } from '../../apps/agent/src/exec';
import { detectPlatform } from '../../apps/agent/src/platform';
import { createAgentServer, listenOnSocket } from '../../apps/agent/src/server';
import { buildApp } from '../../apps/api/src/app';
import { loadConfig } from '../../apps/api/src/config';
import { createDb, migrate, type Db } from '../../apps/api/src/db';
import { createAgentClient } from '../../apps/api/src/lib/agent-client';
import { hashPassword } from '../../apps/api/src/lib/password';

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
  });
  await migrate(db, config.migrationsDir);
  await db.query("INSERT INTO users (username, role, password_hash) VALUES ('admin', 'admin', $1)", [await hashPassword(ADMIN_PW)]);
  process.env.DOGPANEL_SITES_ROOT = agent.config.sitesRoot;
  const app = await buildApp({ config, db, agent: agent.client, logger: process.env.DP_TEST_LOG ? { level: 'error' } : false });
  return {
    app,
    db,
    agent,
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

export async function login(app: Awaited<ReturnType<typeof buildApp>>, username: string, password: string): Promise<Session> {
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
  if (r.statusCode !== 200) throw new Error(`login ${r.statusCode}: ${r.body}`);
  const c = r.cookies.find((x) => x.name === 'dp_session')!;
  const cookie = `dp_session=${c.value}`;
  const me = await app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie } });
  return { cookie, csrf: me.json().csrfToken };
}

export function authed(s: Session) {
  return { cookie: s.cookie, 'x-csrf-token': s.csrf };
}
