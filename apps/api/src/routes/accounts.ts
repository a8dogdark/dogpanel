import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { APP_IDS, extensionNameSchema, UPLOAD_SIZES_MB,
  checkPasswordPolicy,
  domainSchema,
  PANEL_USER_RE,
  PLAN_FEATURES,
  PLAN_OPT_IN,
  type AccountDTO,
  type AccountUsage,
  type MyOverviewDTO,
  type PlanDTO,
  type MyServicesDTO,
  type OrderDTO,
  type ServiceDTO,
  type ClientDTO,
} from '@dogpanel/shared';
import { accountUsage, limitsDTO, PLAN_LIMIT_COLS, prefixFromUsername, refreshDisk, type PlanLimitRow } from '../lib/accounts.js';
import { reapplyAccount, syncDns, syncMail } from '../lib/hosting.js';
import { badRequest, conflict, isUniqueViolation, notFound, parse } from '../lib/errors.js';
import { hashPassword } from '../lib/password.js';
import { audit, iso } from '../lib/services.js';
import { activateAccount, temporaryPassword } from '../lib/clients.js';
import { actor, router, uuidParam } from './helpers.js';

const limit = z.number().int().min(0).max(1_000_000).nullable();
const disk = z.number().int().min(1).max(100_000_000).nullable();
const cpu = z.number().int().min(5).max(6400).nullable();
const ram = z.number().int().min(64).max(1_048_576).nullable();
const traffic = z.number().int().min(1).max(10_000_000).nullable();
const features = z.array(z.enum(PLAN_FEATURES)).max(PLAN_FEATURES.length);
const optIn = z.array(z.enum(PLAN_OPT_IN)).max(PLAN_OPT_IN.length);
const phpList = z.array(z.string().regex(/^8\.\d$/)).max(10);
const planName = z.string().trim().min(2).max(60);
const planDesc = z.string().trim().max(300).nullable();

const priceCents = z.number().int().min(0).max(100_000_000);
const currency = z.string().regex(/^[A-Z]{3}$/, 'Moneda de 3 letras (USD, CLP, EUR…)');
const period = z.enum(['monthly', 'yearly']);

const uploadSize = z.coerce.number().int().refine((n) => (UPLOAD_SIZES_MB as readonly number[]).includes(n), 'Use 128, 256, 512 o 1024 MB');
const nameList = z.array(extensionNameSchema).max(100);

const planCreate = z.object({
  active: z.boolean().default(true),
  name: planName,
  description: planDesc.optional(),
  priceCents: priceCents.default(0),
  currency: currency.default('USD'),
  billingPeriod: period.default('monthly'),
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
  enabledFeatures: optIn.default([]),
  phpVersions: phpList.default([]),
  maxMailboxes: limit.default(10),
  maxUploadMb: uploadSize.default(128),
  disabledExtensions: nameList.default([]),
  disabledApps: z.array(z.enum(APP_IDS)).max(20).default([]),
});

const planUpdate = z.object({
  active: z.boolean().optional(),
  name: planName.optional(),
  description: planDesc.optional(),
  priceCents: priceCents.optional(),
  currency: currency.optional(),
  billingPeriod: period.optional(),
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
  enabledFeatures: optIn.optional(),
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
  expires_at: Date | null;
  full_name: string | null;
  username: string;
  email: string | null;
  last_login_at: Date | null;
  plan_id: string;
  plan_name: string;
  domains: string[];
}

const ACCOUNT_SQL = `SELECT a.id, a.user_id, a.prefix, a.status, a.suspended_reason, a.notes, a.created_at, a.expires_at, u.full_name,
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
  expiresAt: iso(r.expires_at),
  fullName: r.full_name,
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
    active: Boolean(p.active),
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
                            price_cents, currency, billing_period, active, max_apps, app_memory_mb,
                            cpu_percent, ram_mb, traffic_gb, disabled_features, php_versions, max_mailboxes,
                            max_upload_mb, disabled_extensions, disabled_apps, enabled_features)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING id`,
        [b.name, b.description ?? null, b.diskMb, b.maxSites, b.maxSubdomains, b.maxDatabases, b.maxSftp, b.maxCron, b.maxBackups, b.priceCents, b.currency, b.billingPeriod, b.active, b.maxApps, b.appMemoryMb, b.cpuPercent, b.ramMb, b.trafficGb, b.disabledFeatures, b.phpVersions, b.maxMailboxes, b.maxUploadMb, b.disabledExtensions, b.disabledApps, b.enabledFeatures],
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
    if (b.active !== undefined) cols.push(['active', b.active]);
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
    if (b.enabledFeatures !== undefined) cols.push(['enabled_features', b.enabledFeatures]);
    if (b.phpVersions !== undefined) cols.push(['php_versions', b.phpVersions]);
    if (b.maxMailboxes !== undefined) cols.push(['max_mailboxes', b.maxMailboxes]);
    if (b.maxUploadMb !== undefined) cols.push(['max_upload_mb', b.maxUploadMb]);
    if (b.disabledExtensions !== undefined) cols.push(['disabled_extensions', b.disabledExtensions]);
    if (b.disabledApps !== undefined) cols.push(['disabled_apps', b.disabledApps]);
    if (b.priceCents !== undefined) cols.push(['price_cents', b.priceCents]);
    if (b.currency !== undefined) cols.push(['currency', b.currency]);
    if (b.billingPeriod !== undefined) cols.push(['billing_period', b.billingPeriod]);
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
    const system = [b.appMemoryMb, b.cpuPercent, b.ramMb, b.diskMb, b.trafficGb, b.disabledFeatures, b.enabledFeatures, b.phpVersions, b.maxUploadMb, b.disabledExtensions];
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

  /** Un plan desactivado no admite servicios nuevos. */
  async function assignablePlan(planId: string): Promise<void> {
    const p = (await db.query<{ name: string; active: boolean }>('SELECT name, active FROM plans WHERE id = $1', [planId])).rows[0];
    if (!p) throw notFound('Plan');
    if (!p.active) throw conflict(`El plan ${p.name} está desactivado: actívelo o elija otro`);
  }

  async function assertDomainFree(domain: string | undefined): Promise<void> {
    if (!domain) return;
    const taken = await db.query('SELECT 1 FROM sites WHERE domain = $1 UNION SELECT 1 FROM domains WHERE name = $1', [domain]);
    if (taken.rows.length) throw conflict('El dominio ya está en uso');
  }

  async function freePrefix(username: string): Promise<string> {
    let prefix = prefixFromUsername(username);
    for (let i = 1; (await db.query('SELECT 1 FROM accounts WHERE prefix = $1', [prefix])).rows.length; i++) {
      prefix = `${prefixFromUsername(username).slice(0, 8 - String(i).length)}${i}`;
    }
    return prefix;
  }

  /** Como en WHM, el dominio principal se crea junto con el servicio. Si falla, el servicio se conserva. */
  async function firstSite(req: FastifyRequest, accountId: string, domain: string | undefined, type: (typeof SITE_TYPES_CLIENT)[number]): Promise<string | null> {
    if (!domain) return null;
    try {
      await app.createSite(req, { domain, type }, accountId);
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  const serviceFields = {
    planId: z.string().uuid('Elija un plan'),
    domain: domainSchema.optional(),
    siteType: z.enum(SITE_TYPES_CLIENT).default('php'),
    notes: z.string().trim().max(500).nullable().optional(),
  };
  const fullName = z.string().trim().max(100).regex(/^[^\x00-\x1f<>]*$/, 'El nombre contiene caracteres no permitidos').nullable();

  const accountCreate = z.object({
    ...serviceFields,
    username: z.string().regex(PANEL_USER_RE, 'Usuario inválido (3-32, letras, números, . _ -)'),
    fullName: fullName.optional(),
    email: z.string().email().max(200).nullable().optional(),
    /** Sin indicar, la genera el servidor y se muestra una sola vez. */
    password: z.string().max(256).optional(),
  });

  /** Alta de un cliente con su primer servicio. La contraseña inicial siempre es temporal. */
  r.post('/accounts', 'accounts:write', async (req, reply) => {
    const b = parse(accountCreate, req.body);
    const password = b.password || temporaryPassword(b.username);
    const policy = checkPasswordPolicy(password, b.username);
    if (!policy.ok) throw badRequest(policy.errors.join('. '));
    await assignablePlan(b.planId);
    await assertDomainFree(b.domain);
    const prefix = await freePrefix(b.username);

    let accountId: string;
    try {
      accountId = await db.transaction(async (tx) => {
        const u = await tx.query<{ id: string }>(
          "INSERT INTO users (username, email, role, password_hash, must_change_password, full_name) VALUES ($1,$2,'client',$3,true,$4) RETURNING id",
          [b.username, b.email ?? null, await hashPassword(password), b.fullName || null],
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
    const siteError = await firstSite(req, accountId, b.domain, b.siteType);
    return reply.status(201).send({ account: await loadAccount(accountId), siteError, temporaryPassword: b.password ? null : password });
  });

  // ───────────── Clientes ─────────────

  const client = async (id: string) => {
    const u = (await db.query<{ id: string; username: string; is_active: boolean }>("SELECT id, username, is_active FROM users WHERE id = $1 AND role = 'client'", [id])).rows[0];
    if (!u) throw notFound('Cliente');
    return u;
  };

  r.get('/clients', 'accounts:read', async (): Promise<ClientDTO[]> => {
    const res = await db.query<{
      id: string; username: string; full_name: string | null; email: string | null; is_active: boolean; must_change_password: boolean;
      mfa: boolean; created_at: Date; last_login_at: Date | null; sessions: number;
    }>(
      `SELECT u.id, u.username, u.full_name, u.email, u.is_active, u.must_change_password, u.totp_enabled_at IS NOT NULL AS mfa, u.created_at, u.last_login_at,
              (SELECT count(*)::int FROM sessions s WHERE s.user_id = u.id AND s.expires_at > now()) AS sessions
         FROM users u WHERE u.role = 'client' ORDER BY lower(u.username)`,
    );
    return res.rows.map((u) => ({
      id: u.id, username: u.username, fullName: u.full_name, email: u.email, active: u.is_active, mustChangePassword: u.must_change_password,
      mfaEnabled: u.mfa, createdAt: iso(u.created_at)!, lastLoginAt: iso(u.last_login_at), sessions: u.sessions,
    }));
  });

  r.patch('/clients/:id', 'accounts:write', async (req) => {
    const u = await client(uuidParam(req));
    const b = parse(z.object({ fullName: fullName.optional(), email: z.string().email().max(200).nullable().optional() }).strict(), req.body);
    await db.query(
      `UPDATE users SET full_name = CASE WHEN $2::boolean THEN $3::text ELSE full_name END,
         email = CASE WHEN $4::boolean THEN $5::text ELSE email END, updated_at = now() WHERE id = $1`,
      [u.id, b.fullName !== undefined, b.fullName || null, b.email !== undefined, b.email || null],
    );
    await audit(db, req, 'clients.update', u.username, true, b);
    return { ok: true };
  });

  r.post('/clients/:id/services', 'accounts:write', async (req, reply) => {
    const u = await client(uuidParam(req));
    const b = parse(z.object(serviceFields).strict(), req.body);
    await assignablePlan(b.planId);
    await assertDomainFree(b.domain);
    const a = await db.query<{ id: string }>('INSERT INTO accounts (user_id, plan_id, prefix, notes) VALUES ($1,$2,$3,$4) RETURNING id', [u.id, b.planId, await freePrefix(u.username), b.notes ?? null]);
    const accountId = a.rows[0]!.id;
    await audit(db, req, 'services.assign', u.username, true, { plan: b.planId, domain: b.domain ?? null });
    const siteError = await firstSite(req, accountId, b.domain, b.siteType);
    return reply.status(201).send({ account: await loadAccount(accountId), siteError });
  });

  /** Contraseña temporal nueva: cierra las sesiones y obliga a cambiarla al entrar. */
  r.post('/clients/:id/password', 'accounts:write', async (req) => {
    const u = await client(uuidParam(req));
    const b = parse(z.object({ password: z.string().max(256).optional() }).strict(), req.body ?? {});
    const password = b.password || temporaryPassword(u.username);
    const policy = checkPasswordPolicy(password, u.username);
    if (!policy.ok) throw badRequest(policy.errors.join('. '));
    await db.query('UPDATE users SET password_hash = $2, must_change_password = true, failed_attempts = 0, locked_until = NULL, updated_at = now() WHERE id = $1', [u.id, await hashPassword(password)]);
    await db.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
    await audit(db, req, 'clients.password_reset', u.username);
    return { temporaryPassword: b.password ? null : password };
  });

  r.del('/clients/:id/sessions', 'accounts:write', async (req) => {
    const u = await client(uuidParam(req));
    await db.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
    await audit(db, req, 'clients.sessions_revoked', u.username);
    return { ok: true };
  });

  /**
   * Bloquea o devuelve el acceso de un cliente (portal y SFTP). Con «stopSites» suspende además sus
   * servicios, que se reactivan uno a uno.
   */
  r.post('/clients/:id/access', 'accounts:write', async (req) => {
    const u = await client(uuidParam(req));
    const b = parse(z.object({ active: z.boolean(), stopSites: z.boolean().default(false), reason: z.string().trim().max(200).nullable().optional() }).strict(), req.body);
    await db.query('UPDATE users SET is_active = $2, failed_attempts = 0, locked_until = NULL, updated_at = now() WHERE id = $1', [u.id, b.active]);
    if (!b.active) await db.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
    const services = await db.query<{ id: string; status: string }>('SELECT id, status FROM accounts WHERE user_id = $1', [u.id]);
    const warnings: string[] = [];
    for (const s of services.rows) {
      if (!b.active && b.stopSites && s.status === 'active') await suspend(req, s.id, b.reason ?? null, warnings);
      else if (s.status === 'active') await setAccountAccess(req, s.id, b.active, warnings);
    }
    await audit(db, req, b.active ? 'clients.enable' : 'clients.block', u.username, warnings.length === 0, { stopSites: b.stopSites, reason: b.reason ?? null });
    return { ok: true, warnings };
  });

  r.patch('/accounts/:id', 'accounts:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(
      z.object({
        planId: z.string().uuid().optional(),
        email: z.string().email().max(200).nullable().optional(),
        notes: z.string().trim().max(500).nullable().optional(),
        password: z.string().max(256).optional(),
        expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
      }),
      req.body,
    );
    const cur = (await db.query<{ user_id: string; username: string }>('SELECT a.user_id, u.username FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.id = $1', [id])).rows[0];
    if (!cur) throw notFound('Cuenta');
    // Conservar el plan que ya tiene está permitido aunque se haya desactivado.
    if (b.planId && !(await db.query('SELECT 1 FROM accounts WHERE id = $1 AND plan_id = $2', [id, b.planId])).rows.length) await assignablePlan(b.planId);
    let hash: string | null = null;
    if (b.password) {
      const policy = checkPasswordPolicy(b.password, cur.username);
      if (!policy.ok) throw badRequest(policy.errors.join('. '));
      hash = await hashPassword(b.password);
    }
    if (b.expiresAt !== undefined) await db.query('UPDATE accounts SET expires_at = $2::timestamptz WHERE id = $1', [id, b.expiresAt]);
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
  async function setAccountAccess(req: FastifyRequest, id: string, wanted: boolean, failed: string[]): Promise<void> {
    // Un cliente bloqueado no recupera el SFTP al reactivar uno de sus servicios.
    const enabled = wanted && (await db.query('SELECT 1 FROM accounts a JOIN users u ON u.id = a.user_id WHERE a.id = $1 AND u.is_active', [id])).rows.length > 0;
    const sftp = await db.query<{ username: string }>(
      'SELECT f.username FROM sftp_accounts f JOIN sites s ON s.id = f.site_id WHERE s.account_id = $1 AND f.enabled',
      [id],
    );
    const fail = (e: unknown) => failed.push(e instanceof Error ? e.message : String(e));
    for (const a of sftp.rows) await app.agent.call('sftp.setEnabled', { username: a.username, enabled }, { actor: actor(req) }).catch(fail);
    await app.syncCron(req).catch(fail);
  }

  async function suspend(req: FastifyRequest, id: string, reason: string | null, failed: string[]): Promise<void> {
    await db.query("UPDATE accounts SET status = 'suspended', suspended_reason = $2, updated_at = now() WHERE id = $1", [id, reason]);
    // Los sitios activos se desactivan y se marcan para reactivarlos al levantar la suspensión.
    const sites = await db.query<{ id: string }>('UPDATE sites SET suspended = true, enabled = false WHERE account_id = $1 AND enabled RETURNING id', [id]);
    for (const s of sites.rows) await app.applySite(req, s.id).catch((e: unknown) => failed.push(e instanceof Error ? e.message : String(e)));
    await setAccountAccess(req, id, false, failed);
  }

  r.post('/accounts/:id/suspend', 'accounts:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ reason: z.string().trim().max(200).nullable().optional() }), req.body ?? {});
    const acc = await loadAccount(id);
    if (acc.status === 'suspended') throw conflict('La cuenta ya está suspendida');
    if (acc.status === 'pending_payment') throw conflict('La cuenta aún no está activa (pago pendiente)');
    const failed: string[] = [];
    await suspend(req, id, b.reason ?? null, failed);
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
    // El usuario se conserva mientras le queden otros servicios.
    await db.query('DELETE FROM users WHERE id = $1 AND NOT EXISTS (SELECT 1 FROM accounts WHERE user_id = $1)', [acc.userId]);
    await audit(db, req, 'accounts.delete', acc.username);
    return { ok: true };
  });

  // ───────────── Solicitudes pendientes del antiguo registro público ─────────────

  r.get('/orders', 'accounts:read', async (): Promise<OrderDTO[]> => {
    const res = await db.query<{
      id: string; account_id: string; status: OrderDTO['status']; amount_cents: number; currency: string; domain: string | null;
      plan_name: string; billing_period: 'monthly' | 'yearly'; username: string; full_name: string | null; email: string | null; created_at: Date; decided_at: Date | null;
    }>(
      `SELECT o.id, o.account_id, o.status, o.amount_cents, o.currency, o.domain, p.name AS plan_name, p.billing_period, u.username, u.full_name, u.email, o.created_at, o.decided_at
         FROM orders o JOIN plans p ON p.id = o.plan_id JOIN accounts a ON a.id = o.account_id JOIN users u ON u.id = a.user_id
        WHERE o.amount_cents > 0 ORDER BY (o.status = 'pending') DESC, o.created_at DESC LIMIT 200`,
    );
    return res.rows.map((o) => ({
      id: o.id, accountId: o.account_id, status: o.status, amountCents: o.amount_cents, currency: o.currency, domain: o.domain,
      planName: o.plan_name, billingPeriod: o.billing_period, username: o.username, fullName: o.full_name, email: o.email,
      createdAt: iso(o.created_at)!, decidedAt: iso(o.decided_at),
    }));
  });

  const pendingOrder = async (id: string) => {
    const o = (await db.query<{ account_id: string; user_id: string; username: string; plan_name: string }>(
      `SELECT o.account_id, a.user_id, u.username, p.name AS plan_name FROM orders o JOIN accounts a ON a.id = o.account_id JOIN users u ON u.id = a.user_id JOIN plans p ON p.id = o.plan_id
        WHERE o.id = $1 AND o.status = 'pending'`,
      [id],
    )).rows[0];
    if (!o) throw conflict('La solicitud no existe o ya se resolvió');
    return o;
  };

  r.post('/orders/:id/approve', 'accounts:write', async (req) => {
    const o = await pendingOrder(uuidParam(req));
    const { siteError } = await activateAccount(app, req, o.account_id, 'manual');
    await audit(db, req, 'orders.approve', o.username, true, { plan: o.plan_name });
    return { ok: true, siteError };
  });

  r.post('/orders/:id/reject', 'accounts:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ reason: z.string().trim().max(200).optional() }), req.body ?? {});
    const o = await pendingOrder(id);
    await db.query("UPDATE orders SET status = 'cancelled', decided_at = now() WHERE id = $1", [id]);
    await db.query('INSERT INTO user_notices (user_id, message) VALUES ($1, $2)', [o.user_id, `Su solicitud del plan ${o.plan_name} fue rechazada.${b.reason ? ` Motivo: ${b.reason}` : ''}`]);
    await audit(db, req, 'orders.reject', o.username, true, { plan: o.plan_name, reason: b.reason });
    return { ok: true };
  });

  // ───────────── Servicios del cliente ─────────────

  r.get('/my/services', 'my:use', async (req): Promise<MyServicesDTO> => {
    const u = (await db.query<{ username: string; full_name: string | null; email: string | null; created_at: Date }>('SELECT username, full_name, email, created_at FROM users WHERE id = $1', [req.user!.id])).rows[0]!;
    const res = await db.query<{
      id: string; plan_id: string; plan_name: string; status: ServiceDTO['status']; suspended_reason: string | null; price_cents: number; currency: string;
      billing_period: 'monthly' | 'yearly'; created_at: Date; expires_at: Date | null; domains: string[];
      order_status: 'pending' | 'paid' | 'cancelled' | null; order_at: Date | null; order_amount: number | null;
    }>(
      `SELECT a.id, p.id AS plan_id, p.name AS plan_name, a.status, a.suspended_reason, p.price_cents, p.currency, p.billing_period, a.created_at, a.expires_at,
              COALESCE((SELECT array_agg(s.domain ORDER BY s.domain) FROM sites s WHERE s.account_id = a.id), '{}') AS domains,
              o.status AS order_status, o.created_at AS order_at, o.amount_cents AS order_amount
         FROM accounts a JOIN plans p ON p.id = a.plan_id
         LEFT JOIN LATERAL (SELECT status, created_at, amount_cents FROM orders WHERE account_id = a.id ORDER BY created_at DESC LIMIT 1) o ON true
        WHERE a.user_id = $1 ORDER BY a.created_at`,
      [req.user!.id],
    );
    return {
      account: { username: u.username, fullName: u.full_name, email: u.email, createdAt: iso(u.created_at)! },
      services: res.rows.map((s) => ({
        id: s.id, planId: s.plan_id, planName: s.plan_name, status: s.status, suspendedReason: s.suspended_reason, domains: s.domains ?? [],
        priceCents: s.price_cents, currency: s.currency, billingPeriod: s.billing_period, contractedAt: iso(s.created_at)!, expiresAt: iso(s.expires_at),
        order: s.order_status ? { status: s.order_status, createdAt: iso(s.order_at!)!, amountCents: s.order_amount! } : null,
        current: s.id === req.user!.accountId,
      })),
    };
  });

  r.post('/my/services/:id/select', 'my:use', async (req) => {
    const id = uuidParam(req);
    if (!(await db.query('SELECT 1 FROM accounts WHERE id = $1 AND user_id = $2', [id, req.user!.id])).rows.length) throw notFound('Servicio');
    await db.query('UPDATE sessions SET account_id = $2 WHERE id = $1', [req.session!.id, id]);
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
    return {
      account: { id: acc.id, username: acc.username, email: acc.email, prefix: acc.prefix, status: acc.status, suspendedReason: acc.suspendedReason },
      plan: acc.plan,
      usage: acc.usage,
      sites: sites.rows.map((s) => ({ id: s.id, domain: s.domain, type: s.type, enabled: s.enabled, status: s.status, sslEnabled: s.ssl_enabled })),
    };
  });
}
