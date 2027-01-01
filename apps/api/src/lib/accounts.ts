import type { FastifyInstance } from 'fastify';
import type { AccountUsage, PlanFeature, PlanLimits, PlanOptIn } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { HttpError, notFound } from './errors.js';

/** Columnas de límites de un plan (alias p.). */
export const PLAN_LIMIT_COLS = 'p.disk_mb, p.max_sites, p.max_subdomains, p.max_databases, p.max_sftp, p.max_cron, p.max_backups, p.max_apps, p.app_memory_mb, p.cpu_percent, p.ram_mb, p.traffic_gb, p.disabled_features, p.enabled_features, p.php_versions, p.max_mailboxes, p.max_upload_mb, p.disabled_extensions, p.disabled_apps';

export interface PlanLimitRow {
  disk_mb: number | null;
  max_sites: number | null;
  max_subdomains: number | null;
  max_databases: number | null;
  max_sftp: number | null;
  max_cron: number | null;
  max_backups: number | null;
  max_apps: number | null;
  app_memory_mb: number | null;
  cpu_percent: number | null;
  ram_mb: number | null;
  traffic_gb: number | null;
  disabled_features: PlanFeature[];
  enabled_features: PlanOptIn[];
  php_versions: string[];
  max_mailboxes: number | null;
  max_upload_mb: number;
  disabled_extensions: string[];
  disabled_apps: string[];
}

export const limitsDTO = (r: PlanLimitRow): PlanLimits => ({
  diskMb: r.disk_mb,
  maxSites: r.max_sites,
  maxSubdomains: r.max_subdomains,
  maxDatabases: r.max_databases,
  maxSftp: r.max_sftp,
  maxCron: r.max_cron,
  maxBackups: r.max_backups,
  maxApps: r.max_apps,
  appMemoryMb: r.app_memory_mb,
  cpuPercent: r.cpu_percent,
  ramMb: r.ram_mb,
  trafficGb: r.traffic_gb,
  disabledFeatures: r.disabled_features ?? [],
  enabledFeatures: r.enabled_features ?? [],
  phpVersions: r.php_versions ?? [],
  maxMailboxes: r.max_mailboxes,
  maxUploadMb: r.max_upload_mb,
  disabledExtensions: r.disabled_extensions ?? [],
  disabledApps: r.disabled_apps ?? [],
});

export type LimitKind = 'sites' | 'subdomains' | 'databases' | 'sftp' | 'cron' | 'backups' | 'apps';

const LIMIT_COL: Record<LimitKind, keyof PlanLimitRow> = {
  sites: 'max_sites',
  subdomains: 'max_subdomains',
  databases: 'max_databases',
  sftp: 'max_sftp',
  cron: 'max_cron',
  backups: 'max_backups',
  apps: 'max_apps',
};

const LIMIT_LABEL: Record<LimitKind, string> = {
  sites: 'sitios web',
  subdomains: 'subdominios y alias',
  databases: 'bases de datos',
  sftp: 'cuentas SFTP',
  cron: 'tareas cron',
  backups: 'backups',
  apps: 'aplicaciones Node.js/Python',
};

export async function accountUsage(db: Db, accountId: string): Promise<AccountUsage> {
  const r = await db.query<{
    sites: number;
    subdomains: number;
    databases: number;
    sftp: number;
    cron: number;
    backups: number;
    apps: number;
    disk_used_bytes: string | number;
    usage_checked_at: Date | null;
    traffic_bytes: string | number;
  }>(
    `SELECT (SELECT count(*) FROM sites WHERE account_id = a.id AND kind <> 'subdomain')::int AS sites,
            ((SELECT count(*) FROM domains d JOIN sites s ON s.id = d.site_id WHERE s.account_id = a.id)
              + (SELECT count(*) FROM sites WHERE account_id = a.id AND kind = 'subdomain'))::int AS subdomains,
            (SELECT count(*) FROM databases WHERE account_id = a.id)::int AS databases,
            (SELECT count(*) FROM sftp_accounts f JOIN sites s ON s.id = f.site_id WHERE s.account_id = a.id)::int AS sftp,
            (SELECT count(*) FROM cron_jobs c JOIN sites s ON s.id = c.site_id WHERE s.account_id = a.id)::int AS cron,
            (SELECT count(*) FROM backups WHERE account_id = a.id)::int AS backups,
            (SELECT count(*) FROM sites WHERE account_id = a.id AND type IN ('node', 'python', 'aspnet'))::int AS apps,
            a.disk_used_bytes, a.usage_checked_at, a.traffic_bytes
       FROM accounts a WHERE a.id = $1`,
    [accountId],
  );
  const u = r.rows[0];
  if (!u) throw notFound('Cuenta');
  return {
    sites: u.sites,
    subdomains: u.subdomains,
    databases: u.databases,
    sftp: u.sftp,
    cron: u.cron,
    backups: u.backups,
    apps: u.apps,
    diskBytes: Number(u.disk_used_bytes),
    trafficBytes: Number(u.traffic_bytes),
    diskCheckedAt: u.usage_checked_at ? new Date(u.usage_checked_at).toISOString() : null,
  };
}

async function planOf(db: Db, accountId: string): Promise<PlanLimitRow> {
  const r = await db.query<PlanLimitRow>(
    `SELECT ${PLAN_LIMIT_COLS} FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = $1`,
    [accountId],
  );
  if (!r.rows[0]) throw notFound('Cuenta');
  return r.rows[0];
}

/** Rechaza la operación si la cuenta ya alcanzó el límite de su plan para ese recurso. */
export async function enforceLimit(db: Db, accountId: string, kind: LimitKind): Promise<void> {
  const limit = (await planOf(db, accountId))[LIMIT_COL[kind]] as number | null;
  if (limit === null) return;
  const used = (await accountUsage(db, accountId))[kind];
  if (used >= limit) {
    throw new HttpError(403, 'LIMIT_REACHED', `Su plan permite hasta ${limit} ${LIMIT_LABEL[kind]}. Elimine alguno o solicite un plan superior.`);
  }
}

/** Recalcula el disco usado por los sitios de la cuenta (con caché por defecto de 5 minutos). */
export async function refreshDisk(app: FastifyInstance, accountId: string, opts: { force?: boolean; maxAgeMs?: number } = {}): Promise<number> {
  const db = app.db;
  const cur = await db.query<{ disk_used_bytes: string | number; usage_checked_at: Date | null }>(
    'SELECT disk_used_bytes, usage_checked_at FROM accounts WHERE id = $1',
    [accountId],
  );
  const row = cur.rows[0];
  if (!row) throw notFound('Cuenta');
  const maxAge = opts.maxAgeMs ?? 300_000;
  if (!opts.force && row.usage_checked_at && Date.now() - new Date(row.usage_checked_at).getTime() < maxAge) {
    return Number(row.disk_used_bytes);
  }
  const sites = await db.query<{ slug: string }>('SELECT slug FROM sites WHERE account_id = $1', [accountId]);
  let total = 0;
  for (const s of sites.rows) {
    try {
      total += (await app.agent.call<{ bytes: number }>('sites.usage', { slug: s.slug })).bytes;
    } catch {
      /* directorio aún inexistente o agente no disponible: se cuenta como 0 */
    }
  }
  await db.query('UPDATE accounts SET disk_used_bytes = $2, usage_checked_at = now() WHERE id = $1', [accountId, total]);
  return total;
}

/** Bloquea escrituras nuevas cuando la cuenta superó su cuota de disco. */
export async function ensureDiskAvailable(app: FastifyInstance, accountId: string): Promise<void> {
  const { disk_mb } = await planOf(app.db, accountId);
  if (disk_mb === null) return;
  const used = await refreshDisk(app, accountId);
  if (used >= disk_mb * 1024 * 1024) {
    throw new HttpError(403, 'QUOTA_EXCEEDED', `Ha superado la cuota de disco de su plan (${disk_mb} MB). Libere espacio o solicite un plan superior.`);
  }
}

/** Bytes que la cuenta aún puede ocupar, medidos ahora; null si su plan no limita el disco. */
export async function remainingDiskBytes(app: FastifyInstance, accountId: string): Promise<number | null> {
  const { disk_mb } = await planOf(app.db, accountId);
  if (disk_mb === null) return null;
  return Math.max(0, disk_mb * 1024 * 1024 - (await refreshDisk(app, accountId, { force: true })));
}

export async function accountPrefix(db: Db, accountId: string): Promise<string> {
  const r = await db.query<{ prefix: string }>('SELECT prefix FROM accounts WHERE id = $1', [accountId]);
  if (!r.rows[0]) throw notFound('Cuenta');
  return r.rows[0].prefix;
}

/** Prefijo de cuenta (como cPanel): minúsculas y números, empieza con letra, 3-8 caracteres. */
export function prefixFromUsername(username: string): string {
  let p = username.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!/^[a-z]/.test(p)) p = `u${p}`;
  p = p.slice(0, 8);
  while (p.length < 3) p += 'x';
  return p;
}

/** Suma bytes recién escritos al uso en caché, para que la cuota se aplique entre mediciones. */
export async function addDiskUsage(db: Db, accountId: string, bytes: number): Promise<void> {
  await db.query('UPDATE accounts SET disk_used_bytes = disk_used_bytes + $2 WHERE id = $1', [accountId, Math.max(0, Math.floor(bytes))]);
}

const locks = new Map<string, Promise<unknown>>();

/**
 * Serializa las altas de una misma cuenta: sin esto, varias peticiones simultáneas pasan
 * todas la comprobación del límite antes de que ninguna se haya guardado. La API es un
 * único proceso. Sin cuenta (personal del servidor) no hay límite que proteger.
 */
export async function withAccountLock<T>(accountId: string | null, fn: () => Promise<T>): Promise<T> {
  if (!accountId) return fn();
  const prev = locks.get(accountId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const settled = next.catch(() => {});
  locks.set(accountId, settled);
  try {
    return await next;
  } finally {
    if (locks.get(accountId) === settled) locks.delete(accountId);
  }
}

/**
 * Un cliente no puede tomar un subdominio (ni el dominio superior) de un nombre que ya
 * aloja otro: se quedaría con su tráfico y podría pedir certificados en su nombre.
 * `sharedSuffix` es el dominio de prueba que el registro reparte entre los clientes.
 */
export async function ensureDomainNotForeign(db: Db, name: string, accountId: string, sharedSuffix: string): Promise<void> {
  const r = await db.query(
    `SELECT 1 FROM (
        SELECT domain AS d, account_id FROM sites
        UNION ALL SELECT x.name, s.account_id FROM domains x JOIN sites s ON s.id = x.site_id
      ) q
      WHERE q.account_id IS DISTINCT FROM $2::uuid AND q.d <> $3
        AND ($1::text LIKE '%.' || q.d OR q.d LIKE '%.' || $1::text)`,
    [name, accountId, sharedSuffix],
  );
  if (r.rows.length) throw new HttpError(409, 'CONFLICT', 'Ese dominio depende de un dominio alojado por otra cuenta');
}
