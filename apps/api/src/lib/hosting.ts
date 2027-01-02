import { syncSftpGuard } from './storage.js';
import type { FastifyInstance } from 'fastify';
import { PLAN_FEATURE_LABEL, PLAN_OPT_IN, sliceName, type AccountLimits, type PlanFeature, type PlanOptIn } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { buildSpec, getSite } from '../routes/helpers.js';
import { HttpError } from './errors.js';

/** Procesos e hilos que puede tener a la vez una cuenta (evita bombas de procesos). */
const ACCOUNT_TASKS = 512;

export const accountLimits = (accountId: string, cpuPercent: number | null, memoryMb: number | null): AccountLimits => ({
  slice: sliceName(accountId),
  cpuPercent,
  memoryMb,
  tasks: ACCOUNT_TASKS,
});

export interface Features {
  disabled: PlanFeature[];
  phpVersions: string[];
}

export async function planFeatures(db: Db, accountId: string): Promise<Features> {
  const r = await db.query<{ disabled_features: PlanFeature[]; enabled_features: PlanOptIn[]; php_versions: string[] }>(
    'SELECT p.disabled_features, p.enabled_features, p.php_versions FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = $1',
    [accountId],
  );
  const enabled = r.rows[0]?.enabled_features ?? [];
  const disabled = [...(r.rows[0]?.disabled_features ?? []), ...PLAN_OPT_IN.filter((f) => !enabled.includes(f))];
  return { disabled, phpVersions: r.rows[0]?.php_versions ?? [] };
}

/** Rechaza la operación si el plan de la cuenta no incluye la función. Sin cuenta: personal del servidor. */
export async function requireFeature(db: Db, accountId: string | null | undefined, feature: PlanFeature): Promise<void> {
  if (!accountId) return;
  if ((await planFeatures(db, accountId)).disabled.includes(feature)) {
    throw new HttpError(403, 'NOT_IN_PLAN', `Su plan no incluye: ${PLAN_FEATURE_LABEL[feature]}`);
  }
}

/** Aplica la configuración de un sitio en el servidor y actualiza su estado. */
export async function applySiteById(app: FastifyInstance, id: string, actor: string): Promise<void> {
  const db = app.db;
  const site = await getSite(db, id);
  try {
    const applied = await app.agent.call<{ inHome?: boolean }>('sites.apply', { spec: buildSpec(site), welcome: site.welcome_pending }, { timeoutMs: 120_000, actor });
    if (applied?.inHome !== undefined) await db.query('UPDATE sites SET in_home = $2 WHERE id = $1', [id, applied.inHome]);
    await db.query("UPDATE sites SET status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END, last_error = NULL, updated_at = now() WHERE id = $1", [id]);
    if (site.welcome_pending) await db.query('UPDATE sites SET welcome_pending = false WHERE id = $1', [id]);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await db.query("UPDATE sites SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1", [id, msg.slice(0, 2000)]);
    throw e;
  }
}

/** Sincroniza todas las tareas cron con los límites y permisos vigentes de cada cuenta. */
export async function syncAllCron(app: FastifyInstance, actor: string): Promise<void> {
  const rows = await app.db.query<{
    id: string; slug: string; schedule: string; command: string; enabled: boolean;
    account_id: string | null; cpu_percent: number | null; ram_mb: number | null; over_quota: boolean | null;
  }>(
    `SELECT c.id, s.slug, c.schedule, c.command,
            (c.enabled AND NOT s.suspended AND NOT COALESCE('cron' = ANY(p.disabled_features), false)) AS enabled,
            s.account_id, p.cpu_percent, p.ram_mb, a.over_quota
       FROM cron_jobs c JOIN sites s ON s.id = c.site_id
       LEFT JOIN accounts a ON a.id = s.account_id LEFT JOIN plans p ON p.id = a.plan_id
      ORDER BY c.created_at`,
  );
  const jobs = rows.rows.map((r) => ({
    id: r.id,
    slug: r.slug,
    schedule: r.schedule,
    command: r.command,
    enabled: r.enabled,
    account: r.account_id ? accountLimits(r.account_id, r.cpu_percent, r.ram_mb) : null,
    readOnly: Boolean(r.over_quota),
  }));
  await app.agent.call('cron.sync', { jobs }, { actor });
}

/** Envía al agente el conjunto completo de zonas (las de cuentas sin DNS en su plan no se sirven). */
export async function syncDns(app: FastifyInstance, actor: string): Promise<{ zones: number; errors: string[] }> {
  const rows = await app.db.query<{ zone: string; name: string; type: string; value: string; ttl: number; priority: number | null }>(
    'SELECT zone, name, type, value, ttl, priority FROM dns_records ORDER BY zone, name, type, value',
  );
  const zones = new Map<string, Array<Record<string, unknown>>>();
  for (const { zone, ...record } of rows.rows) zones.set(zone, [...(zones.get(zone) ?? []), record]);
  return app.agent.call('dns.sync', { zones: [...zones].map(([name, records]) => ({ name, records })) as never }, { actor });
}

/** Buzones activos (se excluyen las cuentas suspendidas: no reciben ni envían). */
export async function syncMail(app: FastifyInstance, actor: string): Promise<{ dkim: Record<string, string> }> {
  const rows = await app.db.query<{ address: string; password_hash: string; quota_mb: number }>(
    "SELECT m.address, m.password_hash, m.quota_mb FROM mailboxes m LEFT JOIN accounts a ON a.id = m.account_id WHERE a.status IS DISTINCT FROM 'suspended' ORDER BY m.address",
  );
  return app.agent.call('mail.sync', { mailboxes: rows.rows.map((r) => ({ address: r.address, hash: r.password_hash, quotaMb: r.quota_mb })) }, { actor });
}

/**
 * Vuelve a aplicar todo lo de una cuenta tras cambiar su plan o su estado: límites de CPU y
 * memoria, sitios, cron y SFTP. Los fallos se devuelven; el cambio no se revierte.
 */
export async function reapplyAccount(app: FastifyInstance, accountId: string, actor: string): Promise<string[]> {
  const db = app.db;
  const failed: string[] = [];
  const fail = (e: unknown) => failed.push(e instanceof Error ? e.message : String(e));
  const acc = (
    await db.query<{ status: string; over_quota: boolean; cpu_percent: number | null; ram_mb: number | null; disabled_features: string[] }>(
      `SELECT a.status, a.over_quota, p.cpu_percent, p.ram_mb, p.disabled_features FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = $1`,
      [accountId],
    )
  ).rows[0];
  if (!acc) return failed;
  await app.agent.call('account.apply', { account: accountLimits(accountId, acc.cpu_percent, acc.ram_mb) }, { actor }).catch(fail);
  const sites = await db.query<{ id: string }>('SELECT id FROM sites WHERE account_id = $1', [accountId]);
  for (const s of sites.rows) await applySiteById(app, s.id, actor).catch(fail);
  await syncAllCron(app, actor).catch(fail);
  const hasMail = (await db.query('SELECT 1 FROM mailboxes WHERE account_id = $1 LIMIT 1', [accountId])).rows.length > 0;
  if (hasMail) await syncMail(app, actor).catch(fail);
  // SFTP escribe sin pasar por el panel: se corta si la cuenta no puede escribir.
  const allowed = acc.status === 'active' && !acc.over_quota && !acc.disabled_features.includes('sftp');
  const sftp = await db.query<{ username: string; enabled: boolean }>(
    'SELECT f.username, f.enabled FROM sftp_accounts f JOIN sites s ON s.id = f.site_id WHERE s.account_id = $1',
    [accountId],
  );
  for (const u of sftp.rows) {
    await app.agent.call('sftp.setEnabled', { username: u.username, enabled: allowed && u.enabled }, { actor }).catch(fail);
  }
  await syncSftpGuard(app).catch(fail);
  return failed;
}

/**
 * Mide disco y tráfico de cada cuenta con límite y actúa al cruzarlo (o al volver por debajo):
 *  - disco: los sitios quedan en solo lectura y se cierra SFTP;
 *  - tráfico: los sitios responden 509 hasta el mes siguiente.
 */
export async function enforceUsage(app: FastifyInstance, log: (msg: string) => void): Promise<void> {
  const db = app.db;
  const accounts = await db.query<{ id: string; disk_mb: number | null; traffic_gb: number | null; over_quota: boolean; over_traffic: boolean }>(
    'SELECT a.id, p.disk_mb, p.traffic_gb, a.over_quota, a.over_traffic FROM accounts a JOIN plans p ON p.id = a.plan_id',
  );
  for (const a of accounts.rows) {
    const sites = await db.query<{ id: string; slug: string }>('SELECT id, slug FROM sites WHERE account_id = $1', [a.id]);
    let disk = 0;
    let traffic = 0;
    for (const s of sites.rows) {
      try {
        if (a.disk_mb !== null) disk += (await app.agent.call<{ bytes: number }>('sites.usage', { slug: s.slug })).bytes;
        const t = await app.agent.call<{ month: string; bytes: number }>('sites.traffic', { slug: s.slug });
        traffic += t.bytes;
        await db.query('UPDATE sites SET traffic_bytes = $2, traffic_month = $3 WHERE id = $1', [s.id, t.bytes, t.month]);
      } catch (e) {
        log(`Consumo de ${s.slug}: ${e instanceof Error ? e.message : e}`);
      }
    }
    const overQuota = a.disk_mb !== null && disk >= a.disk_mb * 1024 * 1024;
    const overTraffic = a.traffic_gb !== null && traffic >= a.traffic_gb * 1024 ** 3;
    await db.query(
      `UPDATE accounts SET traffic_bytes = $2, over_quota = $3, over_traffic = $4,
         disk_used_bytes = CASE WHEN $5::boolean THEN $6::bigint ELSE disk_used_bytes END,
         usage_checked_at = CASE WHEN $5::boolean THEN now() ELSE usage_checked_at END WHERE id = $1`,
      [a.id, traffic, overQuota, overTraffic, a.disk_mb !== null, disk],
    );
    if (overQuota !== a.over_quota || overTraffic !== a.over_traffic) {
      const failed = await reapplyAccount(app, a.id, 'scheduler');
      log(`Cuenta ${a.id}: disco ${overQuota ? 'superado' : 'correcto'}, tráfico ${overTraffic ? 'superado' : 'correcto'}${failed.length ? ` (${failed.join('; ')})` : ''}`);
    }
  }
}

/** Cambia cuando la forma de ejecutar los sitios en el servidor cambia entre versiones. */
const SPEC_VERSION = 5;

/**
 * Tras una actualización, vuelve a aplicar todos los sitios para que pasen a la nueva forma de
 * ejecutarse (PHP propio, límites por cuenta, reglas de red, cron aislado). Se hace una vez.
 */
export async function upgradeSites(app: FastifyInstance, log: (msg: string) => void): Promise<void> {
  const db = app.db;
  const done = (await db.query<{ value: number }>("SELECT value FROM settings WHERE key = 'spec_version'")).rows[0]?.value;
  if (Number(done ?? 1) >= SPEC_VERSION) return;
  const sites = await db.query<{ id: string; domain: string }>("SELECT id, domain FROM sites WHERE status <> 'pending'");
  let failed = 0;
  for (const s of sites.rows) {
    try {
      await applySiteById(app, s.id, 'upgrade');
    } catch (e) {
      failed++;
      log(`Actualización de ${s.domain}: ${e instanceof Error ? e.message : e}`);
    }
  }
  if (sites.rows.length) await syncAllCron(app, 'upgrade');
  await db.query("INSERT INTO settings (key, value) VALUES ('spec_version', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [String(SPEC_VERSION)]);
  if (sites.rows.length) log(`Sitios actualizados: ${sites.rows.length - failed} de ${sites.rows.length}`);
}
