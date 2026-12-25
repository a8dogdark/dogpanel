import { randomUUID } from 'node:crypto';
import type { Db } from '../db.js';
import type { AgentClient } from './agent-client.js';

/**
 * Crea un backup (archivos del sitio + BD asociadas o elegidas) y lo registra.
 * Usado por la API (manual) y por el programador (programado).
 */
export async function performBackup(
  db: Db,
  agent: AgentClient,
  opts: {
    siteId: string | null;
    databaseIds: string[];
    includeFiles: boolean;
    kind: 'manual' | 'scheduled';
    scheduleId?: string | null;
    /** Cuenta propietaria; si se omite se hereda del sitio. */
    accountId?: string | null;
    actor: string;
    /** Se llama cuando el backup ya cuenta para el límite del plan. */
    onRegistered?: () => void;
  },
): Promise<{ backupId: string; result: unknown }> {
  const site = opts.siteId
    ? (await db.query<{ slug: string; domain: string; account_id: string | null }>('SELECT slug, domain, account_id FROM sites WHERE id = $1', [opts.siteId])).rows[0]
    : null;
  if (opts.siteId && !site) throw new Error('Sitio no encontrado');
  const dbs = opts.databaseIds.length
    ? (await db.query<{ engine: 'mariadb' | 'postgresql'; name: string }>('SELECT engine, name FROM databases WHERE id = ANY($1::uuid[])', [opts.databaseIds])).rows
    : [];
  const id = randomUUID();
  await db.query(
    `INSERT INTO backups (id, site_id, site_domain, kind, status, include_files, databases, schedule_id, account_id)
     VALUES ($1,$2,$3,$4,'running',$5,$6,$7,$8)`,
    [id, opts.siteId, site?.domain ?? null, opts.kind, Boolean(site) && opts.includeFiles, JSON.stringify(dbs), opts.scheduleId ?? null, opts.accountId ?? site?.account_id ?? null],
  );
  opts.onRegistered?.();
  try {
    const res = await agent.call<{ filePath: string; sizeBytes: number; sha256: string; databases: unknown[]; warnings: string[] }>(
      'backup.create',
      { id, slug: site?.slug ?? null, databases: dbs, includeFiles: Boolean(site) && opts.includeFiles },
      { timeoutMs: 6 * 3600_000, actor: opts.actor },
    );
    await db.query(
      "UPDATE backups SET status='completed', file_path=$2, size_bytes=$3, sha256=$4, databases=$5, verified_at=now() WHERE id=$1",
      [id, res.filePath, res.sizeBytes, res.sha256, JSON.stringify(res.databases)],
    );
    return { backupId: id, result: res };
  } catch (e) {
    await db.query("UPDATE backups SET status='failed', error=$2 WHERE id=$1", [id, (e instanceof Error ? e.message : String(e)).slice(0, 2000)]);
    throw e;
  }
}

/** Elimina los backups programados más antiguos que excedan la retención. */
export async function applyRetention(db: Db, agent: AgentClient, scheduleId: string, retention: number): Promise<number> {
  const old = await db.query<{ id: string }>(
    "SELECT id FROM backups WHERE schedule_id = $1 AND status = 'completed' ORDER BY created_at DESC OFFSET $2",
    [scheduleId, retention],
  );
  for (const b of old.rows) {
    await agent.call('backup.delete', { id: b.id }, { actor: 'scheduler' });
    await db.query('DELETE FROM backups WHERE id = $1', [b.id]);
  }
  return old.rows.length;
}

/**
 * Los backups programados también cuentan para el límite del plan: se descartan los más
 * antiguos de esa programación y, si aun así no cabe otro, no se crea.
 */
export async function makeRoomForScheduled(db: Db, agent: AgentClient, siteId: string, scheduleId: string): Promise<void> {
  const site = (await db.query<{ account_id: string | null }>('SELECT account_id FROM sites WHERE id = $1', [siteId])).rows[0];
  if (!site?.account_id) return;
  const limit = (
    await db.query<{ max_backups: number | null }>('SELECT p.max_backups FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = $1', [site.account_id])
  ).rows[0]?.max_backups;
  if (limit === null || limit === undefined) return;
  const count = async () =>
    (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM backups WHERE account_id = $1', [site.account_id])).rows[0]!.n;
  const excess = (await count()) - limit + 1;
  if (excess > 0 && limit > 0) {
    const mine = await db.query<{ id: string }>(
      "SELECT id FROM backups WHERE schedule_id = $1 AND status <> 'running' ORDER BY created_at LIMIT $2",
      [scheduleId, excess],
    );
    for (const b of mine.rows) {
      await agent.call('backup.delete', { id: b.id }, { actor: 'scheduler' });
      await db.query('DELETE FROM backups WHERE id = $1', [b.id]);
    }
  }
  if ((await count()) >= limit) throw new Error(`La cuenta alcanzó el límite de ${limit} backups de su plan`);
}
