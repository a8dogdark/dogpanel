#!/usr/bin/env node
// Pila completa para pruebas E2E: agente (sandbox) + API (PGlite efímero) + web (vite preview).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'dp-e2e-'));
const secretFile = path.join(tmp, 'agent.secret');
writeFileSync(secretFile, randomBytes(32).toString('hex'), { mode: 0o600 });

const env = {
  ...process.env,
  NODE_ENV: 'development',
  DOGPANEL_AGENT_MODE: 'sandbox',
  DOGPANEL_SANDBOX_DIR: path.join(tmp, 'sandbox'),
  DOGPANEL_AGENT_SOCKET: path.join(tmp, 'agent.sock'),
  DOGPANEL_AGENT_SECRET_FILE: secretFile,
  DATABASE_URL: `pglite:${path.join(tmp, 'pg')}`,
  DOGPANEL_MIGRATIONS_DIR: path.join(root, 'database/migrations'),
  DOGPANEL_API_PORT: process.env.E2E_API_PORT ?? '3199',
  DOGPANEL_API_URL: `http://127.0.0.1:${process.env.E2E_API_PORT ?? '3199'}`,
  DOGPANEL_DEV_ADMIN_PASSWORD: 'E2e-Prueba-Segura-1!',
  DOGPANEL_SCHEDULER: 'false',
};
const tsx = path.join(root, 'node_modules/.bin/tsx');
const r = spawnSync(tsx, ['apps/api/src/cli.ts', 'seed-dev'], { cwd: root, env, stdio: 'inherit' });
if (r.status !== 0) process.exit(1);

const kids = [
  spawn(tsx, ['apps/agent/src/main.ts'], { cwd: root, env, stdio: 'inherit' }),
  spawn(tsx, ['apps/api/src/main.ts'], { cwd: root, env, stdio: 'inherit' }),
  spawn(path.join(root, 'node_modules/.bin/vite'), ['preview', '--port', process.env.E2E_WEB_PORT ?? '4173', '--strictPort'], {
    cwd: path.join(root, 'apps/web'),
    env,
    stdio: 'inherit',
  }),
];
const stop = () => {
  for (const k of kids) k.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
