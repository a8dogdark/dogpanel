import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOGPANEL_VERSION, type HostFacts } from '@dogpanel/shared';

export interface ApiConfig {
  env: 'production' | 'development' | 'test';
  host: string;
  port: number;
  databaseUrl: string;
  agentSocket: string;
  agentSecret: string;
  sessionTtlHours: number;
  sessionIdleMinutes: number;
  cookieSecure: boolean;
  trustProxy: boolean | string;
  migrationsDir: string;
  logLevel: string;
  maxUploadMb: number;
  /** Tiempo mínimo para rellenar el registro; más rápido es un envío automático. */
  publicUrl: string | null;
  schedulerEnabled: boolean;
  /** Clave (32 bytes) que cifra los secretos del doble factor. No está en la base de datos. */
  mfaKey: Buffer;
  /** Solo para pruebas: sustituye la comunicación con la API de Cloudflare. */
  cloudflareFetch?: typeof fetch;
  /** Versión instalada del panel. */
  version: string;
  /** Solo para pruebas: sustituyen la consulta de versiones publicadas y los datos del servidor. */
  releaseFetch?: typeof fetch;
  hostFacts?: HostFacts;
}

function env(name: string, def?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (def === undefined) throw new Error(`Falta la variable de entorno ${name}`);
    return def;
  }
  return v;
}

function defaultMigrationsDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../database/migrations');
}

export function loadSecret(): string {
  const file = process.env.DOGPANEL_AGENT_SECRET_FILE;
  const s = file ? readFileSync(file, 'utf8').trim() : (process.env.DOGPANEL_AGENT_SECRET ?? '').trim();
  if (s.length < 32) throw new Error('Secreto del agente ausente o demasiado corto (DOGPANEL_AGENT_SECRET_FILE / DOGPANEL_AGENT_SECRET)');
  return s;
}

/** En producción la crea el instalador; en desarrollo se genera una en .dev/ la primera vez. */
export function loadMfaKey(production: boolean): Buffer {
  let file = process.env.DOGPANEL_MFA_KEY_FILE;
  if (!file) {
    if (production) throw new Error('Falta DOGPANEL_MFA_KEY_FILE');
    file = path.resolve('.dev/mfa.key');
    if (!existsSync(file)) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600 });
    }
  }
  const hex = readFileSync(file, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('La clave del doble factor debe tener 64 caracteres hexadecimales');
  return Buffer.from(hex, 'hex');
}

export function loadConfig(overrides: Partial<ApiConfig> = {}): ApiConfig {
  const nodeEnv = (process.env.NODE_ENV ?? 'development') as ApiConfig['env'];
  const base: ApiConfig = {
    env: nodeEnv,
    version: env('DOGPANEL_VERSION', DOGPANEL_VERSION),
    host: env('DOGPANEL_API_HOST', '127.0.0.1'),
    port: Number(env('DOGPANEL_API_PORT', '3100')),
    databaseUrl: env('DATABASE_URL', nodeEnv === 'production' ? undefined : 'pglite:.dev/pgdata'),
    agentSocket: path.resolve(env('DOGPANEL_AGENT_SOCKET', nodeEnv === 'production' ? '/run/dogpanel/agent.sock' : '.dev/run/agent.sock')),
    agentSecret: overrides.agentSecret ?? loadSecret(),
    sessionTtlHours: Number(env('DOGPANEL_SESSION_TTL_HOURS', '12')),
    sessionIdleMinutes: Number(env('DOGPANEL_SESSION_IDLE_MINUTES', '60')),
    cookieSecure: env('DOGPANEL_COOKIE_SECURE', nodeEnv === 'production' ? 'true' : 'false') === 'true',
    trustProxy: env('DOGPANEL_TRUST_PROXY', '127.0.0.1'),
    migrationsDir: env('DOGPANEL_MIGRATIONS_DIR', defaultMigrationsDir()),
    logLevel: env('DOGPANEL_LOG_LEVEL', 'info'),
    maxUploadMb: Number(env('DOGPANEL_MAX_UPLOAD_MB', '50')),
    publicUrl: process.env.DOGPANEL_PUBLIC_URL || null,
    schedulerEnabled: env('DOGPANEL_SCHEDULER', 'true') === 'true',
    mfaKey: overrides.mfaKey ?? loadMfaKey(nodeEnv === 'production'),
  };
  return { ...base, ...overrides };
}
