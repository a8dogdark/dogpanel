import { readFileSync } from 'node:fs';
import path from 'node:path';

export type AgentMode = 'production' | 'sandbox';

export interface AgentConfig {
  mode: AgentMode;
  socketPath: string;
  socketGroup: string | null;
  secret: string;
  /** En modo sandbox, todas las rutas del sistema se reubican bajo este directorio. */
  sandboxDir: string;
  sitesRoot: string;
  /** Raíz de las carpetas personales de las cuentas (/home). */
  homesRoot: string;
  backupDir: string;
  logDir: string;
  stateDir: string;
  panelPort: number;
  maxUploadBytes: number;
  /** Ajustes según el perfil de instalación (LITE/STANDARD/PERFORMANCE). */
  phpMaxChildren: number;
  appMemoryMb: number;
}

function env(name: string, def?: string): string {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (def === undefined) throw new Error(`Falta la variable de entorno ${name}`);
    return def;
  }
  return v;
}

function loadSecret(): string {
  const file = process.env.DOGPANEL_AGENT_SECRET_FILE;
  const raw = file ? readFileSync(file, 'utf8').trim() : (process.env.DOGPANEL_AGENT_SECRET ?? '').trim();
  if (raw.length < 32) {
    throw new Error('El secreto del agente debe tener al menos 32 caracteres (DOGPANEL_AGENT_SECRET_FILE o DOGPANEL_AGENT_SECRET)');
  }
  return raw;
}

export function loadConfig(): AgentConfig {
  const mode = env('DOGPANEL_AGENT_MODE', 'production') as AgentMode;
  if (mode !== 'production' && mode !== 'sandbox') throw new Error('DOGPANEL_AGENT_MODE debe ser production o sandbox');
  const sandboxDir = path.resolve(env('DOGPANEL_SANDBOX_DIR', '.dev/sandbox'));
  const inSandbox = (p: string) => (mode === 'sandbox' ? path.join(sandboxDir, p) : p);
  return {
    mode,
    socketPath: path.resolve(env('DOGPANEL_AGENT_SOCKET', mode === 'sandbox' ? '.dev/run/agent.sock' : '/run/dogpanel/agent.sock')),
    socketGroup: process.env.DOGPANEL_AGENT_SOCKET_GROUP || (mode === 'production' ? 'dogpanel' : null),
    secret: loadSecret(),
    sandboxDir,
    sitesRoot: inSandbox(env('DOGPANEL_SITES_ROOT', '/var/www/dogpanel')),
    homesRoot: inSandbox(env('DOGPANEL_HOMES_ROOT', '/home')),
    backupDir: inSandbox(env('DOGPANEL_BACKUP_DIR', '/var/backups/dogpanel')),
    logDir: inSandbox(env('DOGPANEL_LOG_DIR', '/var/log/dogpanel')),
    stateDir: inSandbox(env('DOGPANEL_STATE_DIR', '/var/lib/dogpanel')),
    panelPort: Number(env('DOGPANEL_PANEL_PORT', '8443')),
    maxUploadBytes: Number(env('DOGPANEL_MAX_UPLOAD_MB', '50')) * 1024 * 1024,
    phpMaxChildren: Number(env('DOGPANEL_PHP_MAX_CHILDREN', '5')),
    appMemoryMb: Number(env('DOGPANEL_APP_MEMORY_MB', '512')),
  };
}
