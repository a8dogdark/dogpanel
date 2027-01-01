import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  cronCommandSchema,
  isValidCron,
  nextCronRun,
  servicePasswordSchema,
  unixUserSchema,
  type BackupDTO,
  type BackupScheduleDTO,
  type CronJobDTO,
  type SftpAccountDTO,
} from '@dogpanel/shared';
import { applyRetention, makeRoomForScheduled, performBackup } from '../lib/backup-runner.js';
import { badRequest, conflict, HttpError, notFound, parse } from '../lib/errors.js';
import { randomServicePassword } from '../lib/password.js';
import { can } from '@dogpanel/shared';
import { audit, iso, runTask } from '../lib/services.js';
import { requireFeature } from '../lib/hosting.js';
import { accountPrefix, enforceLimit, withAccountLock } from '../lib/accounts.js';
import { syncSftpGuard } from '../lib/storage.js';
import { actor, ensureOwned, getSite, router, scopeOf, siteFor, uuidParam } from './helpers.js';

const cronExpr = z.string().trim().max(100).refine(isValidCron, 'Expresión cron inválida');
const nextRun = (expr: string) => {
  try {
    return nextCronRun(expr)?.toISOString() ?? null;
  } catch {
    return null;
  }
};

export async function opsRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  // ───────────── SFTP ─────────────

  /** Cuenta SFTP existente; un cliente solo alcanza las de sus sitios. */
  async function sftpFor(req: FastifyRequest, id: string): Promise<{ username: string }> {
    const a = (
      await db.query<{ username: string; account_id: string | null }>(
        'SELECT a.username, s.account_id FROM sftp_accounts a JOIN sites s ON s.id = a.site_id WHERE a.id = $1',
        [id],
      )
    ).rows[0];
    if (!a) throw notFound('Cuenta');
    ensureOwned(req, a.account_id, 'Cuenta');
    return a;
  }

  r.get('/sftp', 'sftp:read', async (req): Promise<SftpAccountDTO[]> => {
    const res = await db.query<{ id: string; username: string; site_id: string; domain: string; enabled: boolean; created_at: Date }>(
      'SELECT a.id, a.username, a.site_id, s.domain, a.enabled, a.created_at FROM sftp_accounts a JOIN sites s ON s.id = a.site_id WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY a.username',
      [scopeOf(req)],
    );
    return res.rows.map((a) => ({ id: a.id, username: a.username, siteId: a.site_id, siteDomain: a.domain, enabled: a.enabled, createdAt: iso(a.created_at)! }));
  });

  r.post('/sftp', 'sftp:write', async (req, reply) => {
    const b = parse(
      z.object({
        username: z.string(),
        siteId: z.string().uuid(),
        password: servicePasswordSchema.optional(),
        generate: z.boolean().default(false),
      }),
      req.body,
    );
    const site = await siteFor(db, req, b.siteId);
    const scope = scopeOf(req);
    let username = b.username;
    if (scope) {
      if (!/^[a-z0-9_-]{1,22}$/.test(b.username)) throw badRequest('Usuario inválido: use minúsculas, números, _ y - (máx. 22 caracteres)');
      username = `${await accountPrefix(db, scope)}_${b.username}`;
    }
    parse(unixUserSchema.refine((u) => !u.startsWith('dp_'), 'El prefijo dp_ está reservado'), username);
    const password = b.password ?? (b.generate ? randomServicePassword() : null);
    if (!password) throw badRequest('Indique una contraseña o solicite generarla');
    await withAccountLock(scope, async () => {
      if (scope) await requireFeature(db, scope, 'sftp');
      if (scope) await enforceLimit(db, scope, 'sftp');
      if ((await db.query('SELECT 1 FROM sftp_accounts WHERE username = $1', [username])).rows.length) throw conflict('La cuenta ya existe');
      await app.agent.call('sftp.create', { username, slug: site.slug, password }, { actor: actor(req) });
      await db.query('INSERT INTO sftp_accounts (username, site_id) VALUES ($1,$2)', [username, b.siteId]);
    });
    // Antes de que el cliente se conecte: la cuota se aplica desde la primera sesión.
    await syncSftpGuard(app);
    await audit(db, req, 'sftp.create', username, true, { site: site.domain });
    return reply.status(201).send({ ok: true, generatedPassword: b.password ? null : password, username });
  });

  r.post('/sftp/:id/password', 'sftp:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ password: servicePasswordSchema.optional(), generate: z.boolean().default(false) }), req.body ?? {});
    const a = await sftpFor(req, id);
    const password = b.password ?? (b.generate ? randomServicePassword() : null);
    if (!password) throw badRequest('Indique una contraseña o solicite generarla');
    await app.agent.call('sftp.password', { username: a.username, password }, { actor: actor(req) });
    await audit(db, req, 'sftp.password', a.username);
    return { ok: true, generatedPassword: b.password ? null : password };
  });

  r.post('/sftp/:id/:state', 'sftp:write', async (req) => {
    const id = uuidParam(req);
    const state = parse(z.enum(['enable', 'disable']), (req.params as { state: string }).state);
    const a = await sftpFor(req, id);
    await app.agent.call('sftp.setEnabled', { username: a.username, enabled: state === 'enable' }, { actor: actor(req) });
    await db.query('UPDATE sftp_accounts SET enabled = $2 WHERE id = $1', [id, state === 'enable']);
    await audit(db, req, `sftp.${state}`, a.username);
    return { ok: true };
  });

  r.del('/sftp/:id', 'sftp:write', async (req) => {
    const id = uuidParam(req);
    const a = await sftpFor(req, id);
    await app.agent.call('sftp.delete', { username: a.username }, { actor: actor(req) });
    await db.query('DELETE FROM sftp_accounts WHERE id = $1', [id]);
    await audit(db, req, 'sftp.delete', a.username);
    return { ok: true };
  });

  // ───────────── Backups ─────────────

  const backupDTO = (b: Record<string, unknown>): BackupDTO => ({
    id: String(b.id),
    siteId: (b.site_id as string) ?? null,
    siteDomain: (b.site_domain as string) ?? null,
    kind: b.kind as BackupDTO['kind'],
    status: b.status as BackupDTO['status'],
    filePath: (b.file_path as string) ?? null,
    sizeBytes: b.size_bytes === null ? null : Number(b.size_bytes),
    sha256: (b.sha256 as string) ?? null,
    includeFiles: Boolean(b.include_files),
    databases: (b.databases as BackupDTO['databases']) ?? [],
    verifiedAt: iso(b.verified_at),
    error: (b.error as string) ?? null,
    createdAt: iso(b.created_at)!,
  });

  r.get('/backups', 'backups:read', async (req) => {
    const res = await db.query('SELECT * FROM backups WHERE ($1::uuid IS NULL OR account_id = $1) ORDER BY created_at DESC LIMIT 500', [scopeOf(req)]);
    return res.rows.map(backupDTO);
  });

  r.post('/backups', 'backups:write', async (req) => {
    const b = parse(
      z.object({
        siteId: z.string().uuid().nullable(),
        includeFiles: z.boolean().default(true),
        databaseIds: z.array(z.string().uuid()).max(50).default([]),
      }),
      req.body,
    );
    if (!b.siteId && b.databaseIds.length === 0) throw badRequest('Seleccione un sitio o al menos una base de datos');
    if (b.siteId) await siteFor(db, req, b.siteId);
    const scope = scopeOf(req);
    if (scope) {
      if (b.databaseIds.length) {
        const own = await db.query('SELECT 1 FROM databases WHERE id = ANY($1::uuid[]) AND account_id = $2', [b.databaseIds, scope]);
        if (own.rows.length !== new Set(b.databaseIds).size) throw notFound('Base de datos');
      }
    }
    await audit(db, req, 'backups.create', b.siteId ?? 'databases', true, { databases: b.databaseIds.length });
    // El límite se comprueba con el candado tomado hasta que el backup queda registrado.
    return withAccountLock(scope, async () => {
      if (scope) await requireFeature(db, scope, 'backups');
      if (scope) await enforceLimit(db, scope, 'backups');
      let registered!: () => void;
      const onRegistered = new Promise<void>((resolve) => (registered = resolve));
      const taskId = await runTask(db, { type: 'backup.create', title: 'Crear backup', createdBy: actor(req) }, async () => {
        try {
          return await performBackup(db, app.agent, { ...b, kind: 'manual', accountId: scope, actor: actor(req), onRegistered: registered });
        } finally {
          registered();
        }
      });
      await onRegistered;
      return { taskId };
    });
  });

  r.post('/backups/:id/verify', 'backups:read', async (req) => {
    const id = uuidParam(req);
    const b = (await db.query<{ sha256: string | null; status: string; account_id: string | null }>('SELECT sha256, status, account_id FROM backups WHERE id = $1', [id])).rows[0];
    if (!b) throw notFound('Backup');
    ensureOwned(req, b.account_id, 'Backup');
    if (!b.sha256) throw badRequest('El backup no está completo');
    const out = await app.agent.call<{ ok: boolean; reason?: string }>('backup.verify', { id, sha256: b.sha256 }, { timeoutMs: 3600_000 });
    if (out.ok) await db.query('UPDATE backups SET verified_at = now() WHERE id = $1', [id]);
    await audit(db, req, 'backups.verify', id, out.ok, out.reason ? { reason: out.reason } : null);
    return out;
  });

  r.post('/backups/:id/restore', 'backups:write', async (req) => {
    const id = uuidParam(req);
    const body = parse(z.object({ restoreFiles: z.boolean(), restoreDatabases: z.boolean(), confirm: z.literal('RESTAURAR') }), req.body);
    const b = (
      await db.query<{ sha256: string | null; site_id: string | null; account_id: string | null }>('SELECT sha256, site_id, account_id FROM backups WHERE id = $1', [id])
    ).rows[0];
    if (!b?.sha256) throw notFound('Backup');
    const scope = scopeOf(req);
    if (scope) {
      // Los archivos se extraen con el usuario del sitio y las bases con un usuario limitado a ellas.
      ensureOwned(req, b.account_id, 'Backup');
      if (b.site_id) await siteFor(db, req, b.site_id);
    } else if (!(can(req.user!.role, 'backups:restore') || req.user!.adminPermissions.includes('backups.restore'))) {
      throw new HttpError(403, 'FORBIDDEN', 'No tiene permisos para esta acción');
    }
    const slug = b.site_id ? (await getSite(db, b.site_id)).slug : null;
    if (body.restoreFiles && !slug) throw badRequest('El sitio original ya no existe; no se pueden restaurar archivos');
    await audit(db, req, 'backups.restore', id, true, body);
    // Cada base PostgreSQL se restaura con los permisos de su usuario, no como superusuario.
    const owners = Object.fromEntries(
      (
        await db.query<{ name: string; username: string }>(
          "SELECT d.name, u.username FROM database_grants g JOIN databases d ON d.id = g.database_id JOIN database_users u ON u.id = g.user_id WHERE g.privileges = 'all' AND d.engine = 'postgresql' AND ($1::uuid IS NULL OR d.account_id = $1) ORDER BY u.username DESC",
          [scope],
        )
      ).rows.map((x) => [x.name, x.username]),
    );
    const taskId = await runTask(db, { type: 'backup.restore', title: 'Restaurar backup', createdBy: actor(req) }, () =>
      app.agent.call(
        'backup.restore',
        { id, sha256: b.sha256!, slug, restoreFiles: body.restoreFiles, restoreDatabases: body.restoreDatabases, owners, restricted: Boolean(scope) },
        { timeoutMs: 6 * 3600_000, actor: actor(req) },
      ),
    );
    return { taskId };
  });

  r.del('/backups/:id', 'backups:write', async (req) => {
    const id = uuidParam(req);
    const b = (await db.query<{ id: string; account_id: string | null }>('SELECT id, account_id FROM backups WHERE id = $1', [id])).rows[0];
    if (!b) throw notFound('Backup');
    ensureOwned(req, b.account_id, 'Backup');
    await app.agent.call('backup.delete', { id }, { actor: actor(req) });
    await db.query('DELETE FROM backups WHERE id = $1', [id]);
    await audit(db, req, 'backups.delete', id);
    return { ok: true };
  });

  const scheduleBody = z.object({
    siteId: z.string().uuid(),
    schedule: cronExpr,
    retention: z.coerce.number().int().min(1).max(365),
    includeDatabases: z.boolean().default(true),
    enabled: z.boolean().default(true),
  });

  /** Programación existente; un cliente solo alcanza las de sus sitios. */
  async function scheduleFor(req: FastifyRequest, id: string): Promise<Record<string, unknown>> {
    const row = (
      await db.query<Record<string, unknown>>(
        'SELECT b.*, s.account_id FROM backup_schedules b LEFT JOIN sites s ON s.id = b.site_id WHERE b.id = $1',
        [id],
      )
    ).rows[0];
    if (!row) throw notFound('Programación');
    ensureOwned(req, row.account_id as string | null, 'Programación');
    return row;
  }

  r.get('/backups/schedules', 'backups:read', async (req): Promise<BackupScheduleDTO[]> => {
    const res = await db.query<Record<string, unknown>>(
      'SELECT b.*, s.domain FROM backup_schedules b LEFT JOIN sites s ON s.id = b.site_id WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY b.created_at',
      [scopeOf(req)],
    );
    return res.rows.map((s) => ({
      id: String(s.id),
      siteId: (s.site_id as string) ?? null,
      siteDomain: (s.domain as string) ?? null,
      schedule: String(s.schedule),
      retention: Number(s.retention),
      includeDatabases: Boolean(s.include_databases),
      enabled: Boolean(s.enabled),
      lastRunAt: iso(s.last_run_at),
      nextRunAt: s.enabled ? nextRun(String(s.schedule)) : null,
    }));
  });

  r.post('/backups/schedules', 'backups:write', async (req, reply) => {
    const b = parse(scheduleBody, req.body);
    const site = await siteFor(db, req, b.siteId);
    await db.query('INSERT INTO backup_schedules (site_id, schedule, retention, include_databases, enabled) VALUES ($1,$2,$3,$4,$5)', [
      b.siteId,
      b.schedule,
      b.retention,
      b.includeDatabases,
      b.enabled,
    ]);
    await audit(db, req, 'backups.schedule_create', site.domain, true, { schedule: b.schedule, retention: b.retention });
    return reply.status(201).send({ ok: true });
  });

  r.patch('/backups/schedules/:id', 'backups:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(scheduleBody.partial().omit({ siteId: true }), req.body);
    await scheduleFor(req, id);
    const res = await db.query(
      `UPDATE backup_schedules SET schedule = COALESCE($2, schedule), retention = COALESCE($3, retention),
        include_databases = COALESCE($4, include_databases), enabled = COALESCE($5, enabled) WHERE id = $1 RETURNING id`,
      [id, b.schedule ?? null, b.retention ?? null, b.includeDatabases ?? null, b.enabled ?? null],
    );
    if (!res.rows[0]) throw notFound('Programación');
    await audit(db, req, 'backups.schedule_update', id, true, b);
    return { ok: true };
  });

  r.del('/backups/schedules/:id', 'backups:write', async (req) => {
    const id = uuidParam(req);
    await scheduleFor(req, id);
    const res = await db.query('DELETE FROM backup_schedules WHERE id = $1 RETURNING id', [id]);
    if (!res.rows[0]) throw notFound('Programación');
    await audit(db, req, 'backups.schedule_delete', id);
    return { ok: true };
  });

  r.post('/backups/schedules/:id/run', 'backups:write', async (req) => {
    const id = uuidParam(req);
    const s = (await scheduleFor(req, id)) as unknown as { site_id: string; retention: number; include_databases: boolean };
    const dbIds = s.include_databases ? (await db.query<{ id: string }>('SELECT id FROM databases WHERE site_id = $1', [s.site_id])).rows.map((x) => x.id) : [];
    await audit(db, req, 'backups.schedule_run', id);
    const taskId = await runTask(db, { type: 'backup.create', title: 'Backup programado (ejecución manual)', createdBy: actor(req) }, async () => {
      await makeRoomForScheduled(db, app.agent, s.site_id, id);
      const out = await performBackup(db, app.agent, { siteId: s.site_id, databaseIds: dbIds, includeFiles: true, kind: 'scheduled', scheduleId: id, actor: actor(req) });
      await db.query('UPDATE backup_schedules SET last_run_at = now() WHERE id = $1', [id]);
      await applyRetention(db, app.agent, id, s.retention);
      return out;
    });
    return { taskId };
  });

  // ───────────── Cron ─────────────

  const cronDTO = (c: Record<string, unknown>): CronJobDTO => ({
    id: String(c.id),
    siteId: String(c.site_id),
    siteDomain: String(c.domain),
    schedule: String(c.schedule),
    command: String(c.command),
    description: (c.description as string) ?? null,
    enabled: Boolean(c.enabled),
    nextRunAt: c.enabled ? nextRun(String(c.schedule)) : null,
    createdAt: iso(c.created_at)!,
    updatedAt: iso(c.updated_at)!,
  });

  /** Tarea cron existente; un cliente solo alcanza las de sus sitios. */
  async function cronFor(req: FastifyRequest, id: string): Promise<Record<string, unknown>> {
    const row = (
      await db.query<Record<string, unknown>>('SELECT c.*, s.account_id FROM cron_jobs c JOIN sites s ON s.id = c.site_id WHERE c.id = $1', [id])
    ).rows[0];
    if (!row) throw notFound('Tarea');
    ensureOwned(req, row.account_id as string | null, 'Tarea');
    return row;
  }

  r.get('/cron', 'cron:read', async (req) => {
    const res = await db.query('SELECT c.*, s.domain FROM cron_jobs c JOIN sites s ON s.id = c.site_id WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY s.domain, c.created_at', [scopeOf(req)]);
    return res.rows.map(cronDTO);
  });

  const cronBody = z.object({
    siteId: z.string().uuid(),
    schedule: cronExpr,
    command: cronCommandSchema,
    description: z.string().trim().max(200).nullable().optional(),
    enabled: z.boolean().default(true),
  });

  r.post('/cron', 'cron:write', async (req, reply) => {
    const b = parse(cronBody, req.body);
    const site = await siteFor(db, req, b.siteId);
    const scope = scopeOf(req);
    if (scope) await requireFeature(db, scope, 'cron');
    if (scope) await enforceLimit(db, scope, 'cron');
    const res = await db.query<{ id: string }>(
      'INSERT INTO cron_jobs (site_id, schedule, command, description, enabled) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [b.siteId, b.schedule, b.command, b.description ?? null, b.enabled],
    );
    try {
      await app.syncCron(req);
    } catch (e) {
      await db.query('DELETE FROM cron_jobs WHERE id = $1', [res.rows[0]!.id]);
      throw e;
    }
    await audit(db, req, 'cron.create', site.domain, true, { schedule: b.schedule, command: b.command });
    return reply.status(201).send({ id: res.rows[0]!.id });
  });

  r.patch('/cron/:id', 'cron:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(cronBody.partial().omit({ siteId: true }), req.body);
    const prev = await cronFor(req, id);
    await db.query(
      `UPDATE cron_jobs SET schedule = COALESCE($2, schedule), command = COALESCE($3, command),
         description = CASE WHEN $4::boolean THEN $5 ELSE description END, enabled = COALESCE($6, enabled), updated_at = now() WHERE id = $1`,
      [id, b.schedule ?? null, b.command ?? null, b.description !== undefined, b.description ?? null, b.enabled ?? null],
    );
    try {
      await app.syncCron(req);
    } catch (e) {
      await db.query('UPDATE cron_jobs SET schedule=$2, command=$3, description=$4, enabled=$5 WHERE id=$1', [
        id,
        prev.schedule,
        prev.command,
        prev.description,
        prev.enabled,
      ]);
      throw e;
    }
    await audit(db, req, 'cron.update', id, true, b);
    return { ok: true };
  });

  r.del('/cron/:id', 'cron:write', async (req) => {
    const id = uuidParam(req);
    await cronFor(req, id);
    const res = await db.query('DELETE FROM cron_jobs WHERE id = $1 RETURNING id', [id]);
    if (!res.rows[0]) throw notFound('Tarea');
    await app.syncCron(req);
    await audit(db, req, 'cron.delete', id);
    return { ok: true };
  });

  r.get('/cron/:id/history', 'cron:read', async (req) => {
    const id = uuidParam(req);
    await cronFor(req, id);
    return app.agent.call('cron.history', { id, lines: 50 });
  });
}
