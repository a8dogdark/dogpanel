import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { APP_IDS, extensionNameSchema, UPLOAD_SIZES_MB,
  checkPasswordPolicy,
  domainSchema,
  PANEL_USER_RE,
  PLAN_FEATURES,
  type AccountDTO,
  type AccountUsage,
  type MyOverviewDTO,
  type PlanDTO,
  type SignupSettings,
} from '@dogpanel/shared';
import { accountUsage, limitsDTO, PLAN_LIMIT_COLS, prefixFromUsername, refreshDisk, type PlanLimitRow } from '../lib/accounts.js';
import { reapplyAccount, syncDns, syncMail } from '../lib/hosting.js';
import { badRequest, conflict, isUniqueViolation, notFound, parse } from '../lib/errors.js';
import { hashPassword } from '../lib/password.js';
import { audit, iso } from '../lib/services.js';
import { activateAccount, getSignupSettings, saveSignupSettings } from '../lib/signup.js';
import { actor, router, uuidParam } from './helpers.js';

const limit = z.number().int().min(0).max(1_000_000).nullable();
const disk = z.number().int().min(1).max(100_000_000).nullable();
const cpu = z.number().int().min(5).max(6400).nullable();
const ram = z.number().int().min(64).max(1_048_576).nullable();
const traffic = z.number().int().min(1).max(10_000_000).nullable();
const features = z.array(z.enum(PLAN_FEATURES)).max(PLAN_FEATURES.length);
const phpList = z.array(z.string().regex(/^8\.\d$/)).max(10);
const planName = z.string().trim().min(2).max(60);
const planDesc = z.string().trim().max(300).nullable();

const priceCents = z.number().int().min(0).max(100_000_000);
const currency = z.string().regex(/^[A-Z]{3}$/, 'Moneda de 3 letras (USD, CLP, EUR…)');
const period = z.enum(['monthly', 'yearly']);

const uploadSize = z.coerce.number().int().refine((n) => (UPLOAD_SIZES_MB as readonly number[]).includes(n), 'Use 128, 256, 512 o 1024 MB');
const nameList = z.array(extensionNameSchema).max(100);

const planCreate = z.object({
  name: planName,
  description: planDesc.optional(),
  priceCents: priceCents.default(0),
  currency: currency.default('USD'),
  billingPeriod: period.default('monthly'),
  public: z.boolean().default(false),
  diskMb: disk.default(null),
  maxSites: limit.default(null),
  maxSubdomains: limit.default(null),
  maxDatabases: limit.default(null),
  maxSftp: limit.default(null),
  maxCron: limit.default(null),
  maxBackups: limit.default(null),
  maxApps: limit.default(0),
  appMemoryMb: z.coerce.number().int().min(64).max(65536).nullable().default(null),
  cpuPercent: cpu.default(null),
  ramMb: ram.default(null),
  trafficGb: traffic.default(null),
  disabledFeatures: features.default([]),
  phpVersions: phpList.default([]),
  maxMailboxes: limit.default(10),
  maxUploadMb: uploadSize.default(128),
  disabledExtensions: nameList.default([]),
  disabledApps: z.array(z.enum(APP_IDS)).max(20).default([]),
});

const planUpdate = z.object({
  name: planName.optional(),
  description: planDesc.optional(),
  priceCents: priceCents.optional(),
  currency: currency.optional(),
  billingPeriod: period.optional(),
  public: z.boolean().optional(),
  diskMb: disk.optional(),
  maxSites: limit.optional(),
  maxSubdomains: limit.optional(),
  maxDatabases: limit.optional(),
  maxSftp: limit.optional(),
  maxCron: limit.optional(),
  maxBackups: limit.optional(),
  maxApps: limit.optional(),
  appMemoryMb: z.coerce.number().int().min(64).max(65536).nullable().optional(),
  cpuPercent: cpu.optional(),
  ramMb: ram.optional(),
  trafficGb: traffic.optional(),
  disabledFeatures: features.optional(),
  phpVersions: phpList.optional(),
  maxMailboxes: limit.optional(),
  maxUploadMb: uploadSize.optional(),
  disabledExtensions: nameList.optional(),
  disabledApps: z.array(z.enum(APP_IDS)).max(20).optional(),
});

const SITE_TYPES_CLIENT = ['static', 'react', 'php', 'wordpress', 'laravel'] as const;

interface AccountRow extends PlanLimitRow {
  id: string;
  user_id: string;
  prefix: string;
  status: 'active' | 'suspended';
  suspended_reason: string | null;
  notes: string | null;
  created_at: Date;
  username: string;
  email: string | null;
  last_login_at: Date | null;
  plan_id: string;
  plan_name: string;
  domains: string[];
}

const ACCOUNT_SQL = `SELECT a.id, a.user_id, a.prefix, a.status, a.suspended_reason, a.notes, a.created_at,
    u.username, u.email, u.last_login_at, p.id AS plan_id, p.name AS plan_name, ${PLAN_LIMIT_COLS},
    COALESCE((SELECT array_agg(s.domain ORDER BY s.domain) FROM sites s WHERE s.account_id = a.id), '{}') AS domains
  FROM accounts a JOIN users u ON u.id = a.user_id JOIN plans p ON p.id = a.plan_id`;

const accountDTO = (r: AccountRow, usage: AccountUsage): AccountDTO => ({
  id: r.id,
  userId: r.user_id,
  username: r.username,
  email: r.email,
  prefix: r.prefix,
  status: r.status,
  suspendedReason: r.suspended_reason,
  notes: r.notes,
  plan: { id: r.plan_id, name: r.plan_name, ...limitsDTO(r) },
  usage,
  domains: r.domains ?? [],
  createdAt: iso(r.created_at)!,
  lastLoginAt: iso(r.last_login_at),
});

export async function accountRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  // ───────────── Planes ─────────────

  const planDTO = (p: Record<string, unknown>): PlanDTO => ({
    id: String(p.id),
    name: String(p.name),
    description: (p.description as string) ?? null,
    priceCents: Number(p.price_cents ?? 0),
    currency: String(p.currency ?? 'USD'),
    billingPeriod: (p.billing_period as 'monthly' | 'yearly') ?? 'monthly',
    public: Boolean(p.public),
    ...limitsDTO(p as unknown as PlanLimitRow),
    accounts: Number(p.accounts ?? 0),
    createdAt: iso(p.created_at)!,
  });

  /** Aplica en el servidor los límites vigentes. Un fallo queda en el estado del sitio. */
  async function reapplyPlan(req: FastifyRequest, planId: string): Promise<void> {
    const accounts = await db.query<{ id: string }>('SELECT id FROM accounts WHERE plan_id = $1', [planId]);
    for (const a of accounts.rows) await reapplyAccount(app, a.id, actor(req));
  }

  const PLAN_SQL = 'SELECT p.*, (SELECT count(*) FROM accounts a WHERE a.plan_id = p.id)::int AS accounts FROM plans p';

  r.get('/plans', 'plans:read', async (): Promise<PlanDTO[]> => {
    const res = await db.query(`${PLAN_SQL} ORDER BY lower(p.name)`);
    return res.rows.map(planDTO);
  });

  r.post('/plans', 'plans:write', async (req, reply) => {
    const b = parse(planCreate, req.body);
    try {
      const res = await db.query<{ id: string }>(
        `INSERT INTO plans (name, description, disk_mb, max_sites, max_subdomains, max_databases, max_sftp, max_cron, max_backups,
                            price_cents, currency, billing_period, public, max_apps, app_memory_mb,
                            cpu_percent, ram_mb, traffic_gb, disabled_features, php_versions, max_mailboxes,
                            max_upload_mb, disabled_extensions, disabled_apps)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING id`,
        [b.name, b.description ?? null, b.diskMb, b.maxSites, b.maxSubdomains, b.maxDatabases, b.maxSftp, b.maxCron, b.maxBackups, b.priceCents, b.currency, b.billingPeriod, b.public, b.maxApps, b.appMemoryMb, b.cpuPercent, b.ramMb, b.trafficGb, b.disabledFeatures, b.phpVersions, b.maxMailboxes, b.maxUploadMb, b.disabledExtensions, b.disabledApps],
      );
      await audit(db, req, 'plans.create', b.name);
      const p = await db.query(`${PLAN_SQL} WHERE p.id = $1`, [res.rows[0]!.id]);
      return reply.status(201).send(planDTO(p.rows[0]!));
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('Ya existe un plan con ese nombre');
      throw e;
    }
  });

  r.patch('/plans/:id', 'plans:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(planUpdate, req.body);
    const cols: Array<[string, unknown]> = [];
    if (b.name !== undefined) cols.push(['name', b.name]);
    if (b.description !== undefined) cols.push(['description', b.description]);
    if (b.diskMb !== undefined) cols.push(['disk_mb', b.diskMb]);
    if (b.maxSites !== undefined) cols.push(['max_sites', b.maxSites]);
    if (b.maxSubdomains !== undefined) cols.push(['max_subdomains', b.maxSubdomains]);
    if (b.maxDatabases !== undefined) cols.push(['max_databases', b.maxDatabases]);
    if (b.maxSftp !== undefined) cols.push(['max_sftp', b.maxSftp]);
    if (b.maxCron !== undefined) cols.push(['max_cron', b.maxCron]);
    if (b.maxBackups !== undefined) cols.push(['max_backups', b.maxBackups]);
    if (b.maxApps !== undefined) cols.push(['max_apps', b.maxApps]);
    if (b.appMemoryMb !== undefined) cols.push(['app_memory_mb', b.appMemoryMb]);
    if (b.cpuPercent !== undefined) cols.push(['cpu_percent', b.cpuPercent]);
    if (b.ramMb !== undefined) cols.push(['ram_mb', b.ramMb]);
    if (b.trafficGb !== undefined) cols.push(['traffic_gb', b.trafficGb]);
    if (b.disabledFeatures !== undefined) cols.push(['disabled_features', b.disabledFeatures]);
    if (b.phpVersions !== undefined) cols.push(['php_versions', b.phpVersions]);
    if (b.maxMailboxes !== undefined) cols.push(['max_mailboxes', b.maxMailboxes]);
    if (b.maxUploadMb !== undefined) cols.push(['max_upload_mb', b.maxUploadMb]);
    if (b.disabledExtensions !== undefined) cols.push(['disabled_extensions', b.disabledExtensions]);
    if (b.disabledApps !== undefined) cols.push(['disabled_apps', b.disabledApps]);
    if (b.priceCents !== undefined) cols.push(['price_cents', b.priceCents]);
    if (b.currency !== undefined) cols.push(['currency', b.currency]);
    if (b.billingPeriod !== undefined) cols.push(['billing_period', b.billingPeriod]);
    if (b.public !== undefined) cols.push(['public', b.public]);
    if (!cols.length) throw badRequest('No hay cambios que aplicar');
    try {
      const sets = cols.map(([c], i) => `${c} = $${i + 2}`).join(', ');
      const res = await db.query(`UPDATE plans SET ${sets}, updated_at = now() WHERE id = $1 RETURNING id`, [id, ...cols.map(([, v]) => v)]);
      if (!res.rows[0]) throw notFound('Plan');
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('Ya existe un plan con ese nombre');
      throw e;
    }
    await audit(db, req, 'plans.update', id, true, b);
    // Los límites viven en el sistema (unidades systemd, cron, SFTP): hay que volver a aplicarlos.
    const system = [b.appMemoryMb, b.cpuPercent, b.ramMb, b.diskMb, b.trafficGb, b.disabledFeatures, b.phpVersions, b.maxUploadMb, b.disabledExtensions];
    if (system.some((v) => v !== undefined)) await reapplyPlan(req, id);
    return planDTO((await db.query(`${PLAN_SQL} WHERE p.id = $1`, [id])).rows[0]!);
  });

  r.del('/plans/:id', 'plans:write', async (req) => {
    const id = uuidParam(req);
    const p = (await db.query<{ name: string; accounts: number }>(`${PLAN_SQL} WHERE p.id = $1`, [id])).rows[0];
    if (!p) throw notFound('Plan');
    if (p.accounts > 0) throw conflict(`El plan tiene ${p.accounts} cuenta(s) asignada(s). Cámbieles de plan antes de eliminarlo`);
    await db.query('DELETE FROM plans WHERE id = $1', [id]);
    await audit(db, req, 'plans.delete', p.name);
    return { ok: true };
  });

  // ───────────── Registro público (ajustes) ─────────────

  r.get('/signup-settings', 'plans:read', async (): Promise<SignupSettings> => getSignupSettings(db));

  r.put('/signup-settings', 'plans:write', async (req): Promise<SignupSettings> => {
    const b = parse(
      z.object({
        enabled: z.boolean(),
        freeDomainSuffix: z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/, 'Sufijo de dominio inválido (por ejemplo dogpanel.test)'),
      }),
      req.body,
    );
    const next: SignupSettings = { ...(await getSignupSettings(db)), enabled: b.enabled, freeDomainSuffix: b.freeDomainSuffix };
    await saveSignupSettings(db, next);
    await audit(db, req, 'signup.settings', null, true, { enabled: b.enabled, freeDomainSuffix: b.freeDomainSuffix });
    return next;
  });

  // ───────────── Cuentas de hosting ─────────────

  async function loadAccount(id: string): Promise<AccountDTO> {
    const row = (await db.query<AccountRow>(`${ACCOUNT_SQL} WHERE a.id = $1`, [id])).rows[0];
    if (!row) throw notFound('Cuenta');
    return accountDTO(row, await accountUsage(db, id));
  }

  r.get('/accounts', 'accounts:read', async (): Promise<AccountDTO[]> => {
    const res = await db.query<AccountRow>(`${ACCOUNT_SQL} ORDER BY lower(u.username)`);
    return Promise.all(res.rows.map(async (row) => accountDTO(row, await accountUsage(db, row.id))));
  });

  r.get('/accounts/:id', 'accounts:read', async (req) => loadAccount(uuidParam(req)));

  r.post('/accounts/:id/refresh-usage', 'accounts:read', async (req) => {
    const id = uuidParam(req);
    await loadAccount(id);
    await refreshDisk(app, id, { force: true });
    return loadAccount(id);
  });

  const accountCreate = z.object({
    username: z.string().regex(PANEL_USER_RE, 'Usuario inválido (3-32, letras, números, . _ -)'),
    email: z.string().email().max(200).nullable().optional(),
    password: z.string().max(256),
    planId: z.string().uuid(),
    domain: domainSchema.optional(),
    siteType: z.enum(SITE_TYPES_CLIENT).default('php'),
    notes: z.string().trim().max(500).nullable().optional(),
    mustChangePassword: z.boolean().default(false),
  });

  r.post('/accounts', 'accounts:write', async (req, reply) => {
    const b = parse(accountCreate, req.body);
    const policy = checkPasswordPolicy(b.password, b.username);
    if (!policy.ok) throw badRequest(policy.errors.join('. '));
    if (!(await db.query('SELECT 1 FROM plans WHERE id = $1', [b.planId])).rows.length) throw notFound('Plan');
    if (b.domain) {
      const taken = await db.query('SELECT 1 FROM sites WHERE domain = $1 UNION SELECT 1 FROM domains WHERE name = $1', [b.domain]);
      if (taken.rows.length) throw conflict('El dominio ya está en uso');
    }

    let prefix = prefixFromUsername(b.username);
    for (let i = 1; (await db.query('SELECT 1 FROM accounts WHERE prefix = $1', [prefix])).rows.length; i++) {
      prefix = `${prefixFromUsername(b.username).slice(0, 8 - String(i).length)}${i}`;
    }

    let accountId: string;
    try {
      accountId = await db.transaction(async (tx) => {
        const u = await tx.query<{ id: string }>(
          "INSERT INTO users (username, email, role, password_hash, must_change_password) VALUES ($1,$2,'client',$3,$4) RETURNING id",
          [b.username, b.email ?? null, await hashPassword(b.password), b.mustChangePassword],
        );
        const a = await tx.query<{ id: string }>('INSERT INTO accounts (user_id, plan_id, prefix, notes) VALUES ($1,$2,$3,$4) RETURNING id', [
          u.rows[0]!.id,
          b.planId,
          prefix,
          b.notes ?? null,
        ]);
        return a.rows[0]!.id;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('El usuario ya existe');
      throw e;
    }
    await audit(db, req, 'accounts.create', b.username, true, { plan: b.planId, domain: b.domain ?? null });

    // Como en WHM, el dominio principal se crea junto con la cuenta. Si falla, la cuenta se conserva.
    let siteError: string | null = null;
    if (b.domain) {
      try {
        await app.createSite(req, { domain: b.domain, type: b.siteType }, accountId);
      } catch (e) {
        siteError = e instanceof Error ? e.message : String(e);
      }
    }
    return reply.status(201).send({ account: await loadAccount(accountId), siteError });
  });

  r.patch('/accounts/:id', 'accounts:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(
      z.object({
        planId: z.string().uuid().optional(),
        email: z.string().email().max(200).nullable().optional(),
        notes: z.string().trim().max(500).nullable().optional(),
        password: z.string().max(256).optional(),
      }),
      req.body,
    );
    const cur = (await db.query<{ user_id: string; username: string }>('SELECT a.user_id, u.username FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.id = $1', [id])).rows[0];
    if (!cur) throw notFound('Cuenta');
    if (b.planId && !(await db.query('SELECT 1 FROM plans WHERE id = $1', [b.planId])).rows.length) throw notFound('Plan');
    let hash: string | null = null;
    if (b.password) {
      const policy = checkPasswordPolicy(b.password, cur.username);
      if (!policy.ok) throw badRequest(policy.errors.join('. '));
      hash = await hashPassword(b.password);
    }
    await db.transaction(async (tx) => {
      if (b.planId || b.notes !== undefined) {
        await tx.query(
          'UPDATE accounts SET plan_id = COALESCE($2, plan_id), notes = CASE WHEN $3::boolean THEN $4 ELSE notes END, updated_at = now() WHERE id = $1',
          [id, b.planId ?? null, b.notes !== undefined, b.notes ?? null],
        );
      }
      if (b.email !== undefined || hash) {
        await tx.query(
          `UPDATE users SET email = CASE WHEN $2::boolean THEN $3::text ELSE email END,
             password_hash = COALESCE($4::text, password_hash),
             must_change_password = CASE WHEN $4::text IS NOT NULL THEN true ELSE must_change_password END,
             failed_attempts = CASE WHEN $4::text IS NOT NULL THEN 0 ELSE failed_attempts END,
             locked_until = CASE WHEN $4::text IS NOT NULL THEN NULL ELSE locked_until END,
             updated_at = now() WHERE id = $1`,
          [cur.user_id, b.email !== undefined, b.email ?? null, hash],
        );
      }
    });
    if (hash) await db.query('DELETE FROM sessions WHERE user_id = $1', [cur.user_id]);
    await audit(db, req, 'accounts.update', cur.username, true, { plan: b.planId, passwordReset: Boolean(hash) });
    if (b.planId) await reapplyAccount(app, id, actor(req));
    return loadAccount(id);
  });

  /** Activa a mano una cuenta pendiente de pago (por ejemplo, tras cobrar fuera del panel). */
  r.post('/accounts/:id/activate', 'accounts:write', async (req) => {
    const id = uuidParam(req);
    const acc = await loadAccount(id);
    const { siteError } = await activateAccount(app, req, id, 'manual');
    await audit(db, req, 'accounts.activate', acc.username);
    return { ...(await loadAccount(id)), siteError };
  });

  /** La suspensión también corta lo que no pasa por el panel: SFTP y tareas cron. */
  async function setAccountAccess(req: FastifyRequest, id: string, enabled: boolean, failed: string[]): Promise<void> {
    const sftp = await db.query<{ username: string }>(
      'SELECT f.username FROM sftp_accounts f JOIN sites s ON s.id = f.site_id WHERE s.account_id = $1 AND f.enabled',
      [id],
    );
    const fail = (e: unknown) => failed.push(e instanceof Error ? e.message : String(e));
    for (const a of sftp.rows) await app.agent.call('sftp.setEnabled', { username: a.username, enabled }, { actor: actor(req) }).catch(fail);
    await app.syncCron(req).catch(fail);
  }

  r.post('/accounts/:id/suspend', 'accounts:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ reason: z.string().trim().max(200).nullable().optional() }), req.body ?? {});
    const acc = await loadAccount(id);
    if (acc.status === 'suspended') throw conflict('La cuenta ya está suspendida');
    if (acc.status === 'pending_payment') throw conflict('La cuenta aún no está activa (pago pendiente)');
    await db.query("UPDATE accounts SET status = 'suspended', suspended_reason = $2, updated_at = now() WHERE id = $1", [id, b.reason ?? null]);
    // Los sitios activos se desactivan y se marcan para reactivarlos al levantar la suspensión.
    const sites = await db.query<{ id: string }>('UPDATE sites SET suspended = true, enabled = false WHERE account_id = $1 AND enabled RETURNING id', [id]);
    const failed: string[] = [];
    for (const s of sites.rows) await app.applySite(req, s.id).catch((e: unknown) => failed.push(e instanceof Error ? e.message : String(e)));
    await setAccountAccess(req, id, false, failed);
    await audit(db, req, 'accounts.suspend', acc.username, failed.length === 0, { reason: b.reason ?? null });
    return { ...(await loadAccount(id)), warnings: failed };
  });

  r.post('/accounts/:id/unsuspend', 'accounts:write', async (req) => {
    const id = uuidParam(req);
    const acc = await loadAccount(id);
    if (acc.status !== 'suspended') throw conflict('La cuenta no está suspendida');
    await db.query("UPDATE accounts SET status = 'active', suspended_reason = NULL, updated_at = now() WHERE id = $1", [id]);
    const sites = await db.query<{ id: string }>('UPDATE sites SET suspended = false, enabled = true WHERE account_id = $1 AND suspended RETURNING id', [id]);
    const failed: string[] = [];
    for (const s of sites.rows) await app.applySite(req, s.id).catch((e: unknown) => failed.push(e instanceof Error ? e.message : String(e)));
    await setAccountAccess(req, id, true, failed);
    await audit(db, req, 'accounts.unsuspend', acc.username, failed.length === 0);
    return { ...(await loadAccount(id)), warnings: failed };
  });

  r.del('/accounts/:id', 'accounts:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ confirm: z.string() }), req.body ?? {});
    const acc = await loadAccount(id);
    if (b.confirm !== acc.username) throw badRequest('Debe escribir el nombre de usuario exacto para confirmar la eliminación');

    // 1) Sitios (con sus cuentas SFTP y archivos).
    const sites = await db.query<{ id: string; slug: string }>('SELECT id, slug FROM sites WHERE account_id = $1', [id]);
    for (const s of sites.rows) {
      const sftp = await db.query<{ username: string }>('SELECT username FROM sftp_accounts WHERE site_id = $1', [s.id]);
      for (const a of sftp.rows) await app.agent.call('sftp.delete', { username: a.username }, { actor: actor(req) }).catch(() => {});
      await db.query('DELETE FROM dns_records WHERE zone IN (SELECT domain FROM sites WHERE id = $1 UNION SELECT name FROM domains WHERE site_id = $1)', [s.id]);
      await app.agent.call('sites.remove', { slug: s.slug, deleteFiles: true }, { timeoutMs: 300_000, actor: actor(req) });
      await db.query('DELETE FROM sites WHERE id = $1', [s.id]);
    }
    // 2) Bases de datos y sus usuarios.
    const dbs = await db.query<{ id: string; engine: 'mariadb' | 'postgresql'; name: string }>('SELECT id, engine, name FROM databases WHERE account_id = $1', [id]);
    for (const d of dbs.rows) {
      await app.agent.call('db.drop', { engine: d.engine, name: d.name }, { actor: actor(req), timeoutMs: 120_000 }).catch(() => {});
      await db.query('DELETE FROM databases WHERE id = $1', [d.id]);
    }
    const dbUsers = await db.query<{ id: string; engine: 'mariadb' | 'postgresql'; username: string }>('SELECT id, engine, username FROM database_users WHERE account_id = $1', [id]);
    for (const u of dbUsers.rows) {
      await app.agent.call('db.userDrop', { engine: u.engine, username: u.username }, { actor: actor(req) }).catch(() => {});
      await db.query('DELETE FROM database_users WHERE id = $1', [u.id]);
    }
    // 3) Backups de la cuenta.
    const backups = await db.query<{ id: string }>('SELECT id FROM backups WHERE account_id = $1', [id]);
    for (const bk of backups.rows) {
      await app.agent.call('backup.delete', { id: bk.id }, { actor: actor(req) }).catch(() => {});
      await db.query('DELETE FROM backups WHERE id = $1', [bk.id]);
    }
    await app.syncCron(req).catch(() => {});
    if ((await db.query('DELETE FROM mailboxes WHERE account_id = $1 RETURNING id', [id])).rows.length) await syncMail(app, actor(req)).catch(() => {});
    await syncDns(app, actor(req)).catch(() => {});
    // 4) La cuenta y su usuario.
    await db.query('DELETE FROM accounts WHERE id = $1', [id]);
    await db.query('DELETE FROM users WHERE id = $1', [acc.userId]);
    await audit(db, req, 'accounts.delete', acc.username);
    return { ok: true };
  });

  // ───────────── Resumen para el titular de la cuenta (estilo cPanel) ─────────────

  r.get('/my/overview', 'my:use', async (req): Promise<MyOverviewDTO> => {
    const id = req.user!.accountId!;
    await refreshDisk(app, id).catch(() => {});
    const acc = await loadAccount(id);
    const sites = await db.query<{ id: string; domain: string; type: string; enabled: boolean; status: string; ssl_enabled: boolean }>(
      'SELECT id, domain, type, enabled, status, ssl_enabled FROM sites WHERE account_id = $1 ORDER BY domain',
      [id],
    );
    const pending = (
      await db.query<{ token: string }>("SELECT token FROM orders WHERE account_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1", [id])
    ).rows[0];
    return {
      account: { id: acc.id, username: acc.username, email: acc.email, prefix: acc.prefix, status: acc.status, suspendedReason: acc.suspendedReason },
      pendingOrderToken: pending?.token ?? null,
      plan: acc.plan,
      usage: acc.usage,
      sites: sites.rows.map((s) => ({ id: s.id, domain: s.domain, type: s.type, enabled: s.enabled, status: s.status, sslEnabled: s.ssl_enabled })),
    };
  });
}
