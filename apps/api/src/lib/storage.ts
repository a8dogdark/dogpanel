import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { HttpError } from './errors.js';
import { refreshDisk, withAccountLock } from './accounts.js';

/**
 * Cuota de almacenamiento del plan (plans.disk_mb; NULL = ilimitado) aplicada a todo lo que
 * escribe desde el panel. No tiene relación con los límites de PHP (plans.max_upload_mb).
 */
export interface StorageSite {
  id: string;
  slug: string;
  account_id: string | null;
}

export type ReservationKind = 'upload' | 'extract' | 'copy';

/** Margen del disco del servidor que no se reparte. */
const DISK_SHARE = 0.95;
/** Una subida sin actividad deja de guardar su hueco si otra operación lo necesita… */
const IDLE_MINUTES = 15;
/** …y se descarta del todo pasado este tiempo (hasta entonces se puede reanudar). */
const EXPIRE_HOURS = 24;

const mb = (bytes: number) => Math.floor(bytes / 1048576);

export async function diskQuotaBytes(app: FastifyInstance, accountId: string): Promise<number | null> {
  const r = await app.db.query<{ disk_mb: number | null }>('SELECT p.disk_mb FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = $1', [accountId]);
  const diskMb = r.rows[0]?.disk_mb ?? null;
  return diskMb === null ? null : diskMb * 1024 * 1024;
}

/** Bytes apartados que todavía no están en el disco. */
async function pending(app: FastifyInstance, accountId?: string, except = ''): Promise<number> {
  const r = await app.db.query<{ n: string | number }>(
    'SELECT COALESCE(sum(size - received), 0) AS n FROM disk_reservations WHERE ($1::uuid IS NULL OR account_id = $1::uuid) AND id <> $2',
    [accountId ?? null, except],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** Todas las comprobaciones y reservas van en fila: la API es un único proceso. */
export const withDiskLock = <T>(fn: () => Promise<T>) => withAccountLock('disk', fn);

/**
 * Comprueba que `bytes` nuevos quepan en la cuota de la cuenta y en el servidor. Debe llamarse
 * dentro de withDiskLock. Devuelve lo que aún puede ocupar la cuenta (null = sin cuota).
 */
export async function assertRoom(
  app: FastifyInstance,
  site: StorageSite,
  path: string,
  bytes: number,
  opts: { overwrite?: boolean; except?: string } = {},
): Promise<number | null> {
  const disk = await app.agent.call<{ size: number; free: number }>('files.probe', { slug: site.slug, path });
  const except = opts.except ?? '';
  const check = async () => {
    if (bytes > 0 && (await pending(app, undefined, except)) + bytes > disk.free * DISK_SHARE) {
      throw new HttpError(507, 'NO_SPACE', 'No hay espacio libre suficiente en el servidor para esta operación');
    }
    const quota = site.account_id ? await diskQuotaBytes(app, site.account_id) : null;
    if (quota === null) return null;
    const used = await refreshDisk(app, site.account_id!, { force: true, strict: true });
    // El archivo que se va a reemplazar dejará de ocupar sitio.
    const replaced = opts.overwrite ? disk.size : 0;
    const remaining = Math.max(0, quota - used + replaced - (await pending(app, site.account_id!, except)));
    if (bytes > remaining) {
      throw new HttpError(
        403,
        'QUOTA_EXCEEDED',
        `No hay espacio suficiente en su plan: se necesitan ${Math.ceil(bytes / 1048576)} MB y quedan ${mb(remaining)} MB libres de ${mb(quota)} MB`,
      );
    }
    return remaining;
  };
  try {
    return await check();
  } catch (e) {
    if (!(e instanceof HttpError) || !(await dropUploads(app, IDLE_MINUTES, site.account_id))) throw e;
    return check();
  }
}

export async function addReservation(
  app: FastifyInstance,
  r: { site: StorageSite; kind: ReservationKind; path: string; size: number; userId: string | null; overwrite?: boolean; fingerprint?: string },
): Promise<string> {
  const id = randomBytes(16).toString('hex');
  await app.db.query(
    'INSERT INTO disk_reservations (id, account_id, site_id, user_id, kind, path, size, overwrite, fingerprint) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [id, r.site.account_id, r.site.id, r.userId, r.kind, r.path, r.size, r.overwrite ?? false, r.fingerprint ?? ''],
  );
  return id;
}

export const dropReservation = (app: FastifyInstance, id: string) => app.db.query('DELETE FROM disk_reservations WHERE id = $1', [id]);

/** Aparta espacio mientras dura una operación (extraer, copiar, subida en una sola petición). */
export async function withReservation<T>(
  app: FastifyInstance,
  r: { site: StorageSite; kind: ReservationKind; path: string; size: number; userId: string | null; overwrite?: boolean },
  fn: (id: string) => Promise<T>,
): Promise<T> {
  const id = await withDiskLock(async () => {
    await assertRoom(app, r.site, r.path, r.size, { overwrite: r.overwrite });
    return addReservation(app, r);
  });
  await syncSftpGuard(app);
  try {
    return await fn(id);
  } finally {
    await dropReservation(app, id);
    await syncSftpGuard(app);
  }
}

/** Descarta las subidas sin actividad y su temporal. */
export async function dropUploads(app: FastifyInstance, idleMinutes: number, accountId?: string | null): Promise<number> {
  const r = await app.db.query<{ id: string; path: string; slug: string }>(
    `SELECT r.id, r.path, s.slug FROM disk_reservations r JOIN sites s ON s.id = r.site_id
      WHERE r.kind = 'upload' AND r.updated_at < now() - ($1::int * interval '1 minute') AND ($2::uuid IS NULL OR r.account_id = $2::uuid)`,
    [idleMinutes, accountId ?? null],
  );
  for (const u of r.rows) await discardUpload(app, u);
  return r.rows.length;
}

export async function discardUpload(app: FastifyInstance, u: { id: string; path: string; slug: string }): Promise<void> {
  await app.agent
    .call('files.write', { slug: u.slug, path: u.path, contentBase64: '', overwrite: true, part: { id: u.id, done: false, abort: true } })
    .catch(() => undefined);
  await dropReservation(app, u.id);
}

/**
 * Indica al agente qué cuentas con cuota tienen SFTP y cuánto pueden ocupar. El agente aplica
 * el límite durante las sesiones, que escriben sin pasar por el panel.
 */
export async function syncSftpGuard(app: FastifyInstance): Promise<void> {
  const rows = await app.db.query<{ id: string; disk_mb: number; slug: string; username: string }>(
    `SELECT a.id, p.disk_mb, s.slug, f.username FROM accounts a
       JOIN plans p ON p.id = a.plan_id AND p.disk_mb IS NOT NULL
       JOIN sites s ON s.account_id = a.id
       JOIN sites fs ON fs.account_id = a.id
       JOIN sftp_accounts f ON f.site_id = fs.id
      ORDER BY a.id, s.slug, f.username`,
  );
  const accounts = new Map<string, { diskMb: number; slugs: Set<string>; users: Set<string> }>();
  for (const r of rows.rows) {
    const a = accounts.get(r.id) ?? { diskMb: r.disk_mb, slugs: new Set<string>(), users: new Set<string>() };
    accounts.set(r.id, a);
    a.slugs.add(r.slug);
    a.users.add(r.username);
  }
  const out = [];
  for (const [id, a] of accounts) {
    out.push({ id, quotaBytes: Math.max(0, a.diskMb * 1024 * 1024 - (await pending(app, id))), slugs: [...a.slugs], users: [...a.users] });
  }
  await app.agent.call('sftp.guard', { accounts: out }).catch((e: unknown) => app.log.warn(`Vigilancia SFTP: ${e instanceof Error ? e.message : e}`));
}

/** Mantenimiento de cada minuto. */
export async function storageTick(app: FastifyInstance): Promise<void> {
  await dropUploads(app, EXPIRE_HOURS * 60);
  await syncSftpGuard(app);
}

/** Al arrancar: las extracciones y copias que quedaron apartadas ya no están en curso. */
export async function resetReservations(app: FastifyInstance): Promise<void> {
  await app.db.query("DELETE FROM disk_reservations WHERE kind <> 'upload'");
}
