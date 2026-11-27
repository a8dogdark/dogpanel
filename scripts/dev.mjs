#!/usr/bin/env node
// Entorno de desarrollo local: agente (sandbox) + API (PGlite) + web (Vite).
// No requiere root, PostgreSQL ni Nginx. Nada se ejecuta fuera de ./.dev
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const dev = path.join(root, '.dev');
mkdirSync(dev, { recursive: true });

// Cargar .env si existe (sin dependencias).
const envFile = path.join(root, '.env');
const fileEnv = {};
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) fileEnv[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const secretFile = path.join(dev, 'agent.secret');
if (!existsSync(secretFile)) {
  writeFileSync(secretFile, randomBytes(32).toString('hex'), { mode: 0o600 });
  chmodSync(secretFile, 0o600);
}

const env = {
  ...process.env,
  NODE_ENV: 'development',
  DOGPANEL_AGENT_MODE: 'sandbox',
  DOGPANEL_SANDBOX_DIR: path.join(dev, 'sandbox'),
  DOGPANEL_AGENT_SOCKET: path.join(dev, 'run/agent.sock'),
  DOGPANEL_AGENT_SECRET_FILE: secretFile,
  DATABASE_URL: `pglite:${path.join(dev, 'pgdata')}`,
  DOGPANEL_MIGRATIONS_DIR: path.join(root, 'database/migrations'),
  ...fileEnv,
};

const tsx = path.join(root, 'node_modules/.bin/tsx');
const seed = spawnSync(tsx, ['apps/api/src/cli.ts', 'seed-dev'], { cwd: root, env, stdio: 'inherit' });
if (seed.status !== 0) process.exit(seed.status ?? 1);

const procs = [
  ['agent', tsx, ['watch', 'apps/agent/src/main.ts']],
  ['api', tsx, ['watch', 'apps/api/src/main.ts']],
  ['web', path.join(root, 'node_modules/.bin/pnpm'), ['--filter', '@dogpanel/web', 'dev']],
];
const colors = { agent: 35, api: 36, web: 32 };
const children = procs.map(([name, cmd, args]) => {
  const c = spawn(existsSync(cmd) ? cmd : path.basename(cmd), args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = (d) => {
    for (const l of d.toString().split('\n').filter(Boolean)) console.log(`\x1b[${colors[name]}m[${name}]\x1b[0m ${l}`);
  };
  c.stdout.on('data', out);
  c.stderr.on('data', out);
  c.on('exit', (code) => console.log(`[${name}] terminó (${code})`));
  return c;
});

console.log('\nDOGPANEL dev → http://127.0.0.1:5173  (Ctrl+C para salir)\n');
const stop = () => {
  for (const c of children) c.kill('SIGTERM');
  setTimeout(() => process.exit(0), 500);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
