import type { FastifyInstance } from 'fastify';
import type { AccountUsage, PlanLimits } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { HttpError, notFound } from './errors.js';

/** Columnas de límites de un plan (alias p.). */
export const PLAN_LIMIT_COLS = 'p.disk_mb, p.max_sites, p.max_subdomains, p.max_databases, p.max_sftp, p.max_cron, p.max_backups';

export interface PlanLimitRow {
  disk_mb: number | null;
  max_sites: number | null;
  max_subdomains: number | null;
  max_databases: number | null;
  max_sftp: number | null;
  max_cron: number | null;
  max_backups: number | null;
}

export const limitsDTO = (r: PlanLimitRow): PlanLimits => ({
  diskMb: r.disk_mb,
  maxSites: r.max_sites,
  maxSubdomains: r.max_subdomains,
  maxDatabases: r.max_databases,
  maxSftp: r.max_sftp,
  maxCron: r.max_cron,
  maxBackups: r.max_backups,
});

export type LimitKind = 'sites' | 'subdomains' | 'databases' | 'sftp' | 'cron' | 'backups';

const LIMIT_COL: Record<LimitKind, keyof PlanLimitRow> = {
  sites: 'max_sites',
  subdomains: 'max_subdomains',
  databases: 'max_databases',
  sftp: 'max_sftp',
  cron: 'max_cron',
  backups: 'max_backups',
};

const LIMIT_LABEL: Record<LimitKind, string> = {
  sites: 'sitios web',
  subdomains: 'subdominios y alias',
  databases: 'bases de datos',
  sftp: 'cuentas SFTP',
  cron: 'tareas cron',
  backups: 'backups',
};

export async function accountUsage(db: Db, accountId: string): Promise<AccountUsage> {
  const r = await db.query<{
    sites: number;
    subdomains: number;
    databases: number;
    sftp: number;
    cron: number;
    backups: number;
    disk_used_bytes: string | number;
    usage_checked_at: Date | null;
  }>(
    `SELECT (SELECT count(*) FROM sites WHERE account_id = a.id)::int AS sites,
            (SELECT count(*) FROM domains d JOIN sites s ON s.id = d.site_id WHERE s.account_id = a.id)::int AS subdomains,
            (SELECT count(*) FROM databases WHERE account_id = a.id)::int AS databases,
            (SELECT count(*) FROM sftp_accounts f JOIN sites s ON s.id = f.site_id WHERE s.account_id = a.id)::int AS sftp,
            (SELECT count(*) FROM cron_jobs c JOIN sites s ON s.id = c.site_id WHERE s.account_id = a.id)::int AS cron,
            (SELECT count(*) FROM backups WHERE account_id = a.id)::int AS backups,
            a.disk_used_bytes, a.usage_checked_at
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
    diskBytes: Number(u.disk_used_bytes),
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
  const limit = (await planOf(db, accountId))[LIMIT_COL[kind]];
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
