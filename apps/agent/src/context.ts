import path from 'node:path';
import { promises as fs, readlinkSync } from 'node:fs';
import type { AgentConfig } from './config.js';
import type { Executor } from './exec.js';
import type { Platform } from './platform.js';
import { slugSchema, siteSystemUser } from '@dogpanel/shared';

/** PATH de las aplicaciones de clientes: primero el Node.js con el que se ejecuta el panel. */
export const RUNTIME_PATH = `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;

export class AgentError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface Ctx {
  config: AgentConfig;
  exec: Executor;
  platform: Platform;
  /** Mapea una ruta del sistema (/etc/...) a su ubicación real (reubicada en sandbox). */
  sys(p: string): string;
  siteDir(slug: string): string;
  siteUser(slug: string): string;
  actor: string;
  /** Instalación en curso cuyo progreso se está registrando. */
  operation?: import('./operations.js').Operation;
}

export function createCtx(config: AgentConfig, exec: Executor, platform: Platform, actor = 'api'): Ctx {
  return {
    config,
    exec,
    platform,
    actor,
    sys: (p: string) => (config.mode === 'sandbox' ? path.join(config.sandboxDir, p) : p),
    siteDir: (slug: string) => {
      const dir = path.join(config.sitesRoot, slugSchema.parse(slug));
      try {
        // Dominios en /home/<usuario>/dominios/: aquí solo queda un enlace (ver homes.ts).
        const target = readlinkSync(dir);
        if (config.homesRoot && target.startsWith(config.homesRoot + path.sep)) return target;
      } catch {
        /* carpeta normal o todavía inexistente */
      }
      return dir;
    },
    siteUser: (slug: string) => siteSystemUser(slugSchema.parse(slug)),
  };
}

/** Rutas propias de DOGPANEL en el sistema. */
export const PATHS = {
  nginxSitesDir: '/etc/nginx/dogpanel/sites',
  nginxGuardFile: '/etc/nginx/conf.d/dogpanel-guard.conf',
  sshdDropIn: '/etc/ssh/sshd_config.d/50-dogpanel-sftp.conf',
  cronFile: '/etc/cron.d/dogpanel-jobs',
  cronScriptsDir: '/etc/dogpanel/cron',
  systemdDir: '/etc/systemd/system',
  letsencryptLive: '/etc/letsencrypt/live',
  phpDir: '/etc/dogpanel/php',
  netguardFile: '/etc/dogpanel/nft/netguard.nft',
  customSslDir: '/etc/dogpanel/ssl',
  apacheDir: '/etc/dogpanel/apache',
};

export async function ensureDir(p: string, mode = 0o755): Promise<void> {
  await fs.mkdir(p, { recursive: true, mode });
}

/** chown seguro (se omite en sandbox, donde el agente no es root). */
export async function chown(ctx: Ctx, target: string, owner: string, recursive = false): Promise<void> {
  if (ctx.config.mode === 'sandbox') return;
  await ctx.exec.run('chown', [...(recursive ? ['-R', '--no-dereference'] : ['--no-dereference']), owner, target], { mutating: true });
}
