import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  appCommandSchema,
  appPortSchema,
  DNS_RECORD_TYPES,
  docRootSchema,
  domainSchema,
  phpVersionSchema,
  proxyTargetSchema,
  renderNginxVhost,
  SITE_TYPE_INFO,
  SITE_TYPES,
  slugFromDomain,
  type DnsRecordDTO,
  type DomainDTO,
  type SiteDTO,
  type SiteType,
} from '@dogpanel/shared';
import { badRequest, conflict, HttpError, isUniqueViolation, notFound, parse } from '../lib/errors.js';
import { audit, iso, runTask } from '../lib/services.js';
import { enforceLimit, ensureDiskAvailable } from '../lib/accounts.js';
import { actor, buildSpec, getSite, router, scopeOf, siteFor, SITE_COLS, siteDTO, uuidParam, type SiteRow } from './helpers.js';

const siteCreate = z
  .object({
    domain: domainSchema,
    type: z.enum(SITE_TYPES),
    docRoot: docRootSchema.optional(),
    phpVersion: phpVersionSchema.nullable().optional(),
    appPort: appPortSchema.nullable().optional(),
    appCommand: appCommandSchema.nullable().optional(),
    proxyTarget: proxyTargetSchema.nullable().optional(),
    forceHttps: z.boolean().optional(),
    /** Solo personal: asigna el sitio a una cuenta de hosting. */
    accountId: z.string().uuid().nullable().optional(),
  })
  .superRefine((v, ctx) => {
    const rt = SITE_TYPE_INFO[v.type].runtime;
    if (rt === 'process') {
      if (!v.appPort) ctx.addIssue({ code: 'custom', path: ['appPort'], message: 'Requerido para aplicaciones Node/Python' });
      if (!v.appCommand) ctx.addIssue({ code: 'custom', path: ['appCommand'], message: 'Requerido para aplicaciones Node/Python' });
    }
    if (rt === 'proxy' && !v.proxyTarget) ctx.addIssue({ code: 'custom', path: ['proxyTarget'], message: 'Requerido para proxy inverso' });
  });

const siteUpdate = z.object({
  docRoot: docRootSchema.optional(),
  phpVersion: phpVersionSchema.nullable().optional(),
  appPort: appPortSchema.nullable().optional(),
  appCommand: appCommandSchema.nullable().optional(),
  proxyTarget: proxyTargetSchema.nullable().optional(),
  forceHttps: z.boolean().optional(),
});

export async function siteRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;
  const sitesRoot = process.env.DOGPANEL_SITES_ROOT ?? '/var/www/dogpanel';

  /** Aplica la configuración del sitio en el servidor y actualiza su estado. */
  async function applySite(req: FastifyRequest, id: string) {
    const site = await getSite(db, id);
    try {
      await app.agent.call('sites.apply', { spec: buildSpec(site) }, { timeoutMs: 120_000, actor: actor(req) });
      await db.query("UPDATE sites SET status = CASE WHEN enabled THEN 'active' ELSE 'disabled' END, last_error = NULL, updated_at = now() WHERE id = $1", [id]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await db.query("UPDATE sites SET status = 'error', last_error = $2, updated_at = now() WHERE id = $1", [id, msg.slice(0, 2000)]);
      throw e;
    }
    return siteDTO(await getSite(db, id), sitesRoot);
  }

  async function syncCron(req: FastifyRequest) {
    const jobs = await db.query<{ id: string; slug: string; schedule: string; command: string; enabled: boolean }>(
      'SELECT c.id, s.slug, c.schedule, c.command, c.enabled FROM cron_jobs c JOIN sites s ON s.id = c.site_id ORDER BY c.created_at',
    );
    await app.agent.call('cron.sync', { jobs: jobs.rows }, { actor: actor(req) });
  }

  r.get('/sites', 'sites:read', async (req) => {
    const res = await db.query<SiteRow>(`SELECT ${SITE_COLS} FROM sites s WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY s.domain`, [scopeOf(req)]);
    return res.rows.map((s) => siteDTO(s, sitesRoot));
  });

  r.get('/sites/:id', 'sites:read', async (req) => siteDTO(await siteFor(db, req, uuidParam(req)), sitesRoot));

  type SiteCreateInput = z.infer<typeof siteCreate>;

  /** Registra el sitio (propiedad de `accountId`) y lo aplica en el servidor. */
  async function createSite(req: FastifyRequest, b: SiteCreateInput, accountId: string | null) {
    const taken = await db.query('SELECT 1 FROM sites WHERE domain = $1 UNION SELECT 1 FROM domains WHERE name = $1', [b.domain]);
    if (taken.rows.length) throw conflict('El dominio ya está en uso');
    let slug = slugFromDomain(b.domain);
    for (let i = 2; (await db.query('SELECT 1 FROM sites WHERE slug = $1', [slug])).rows.length; i++) {
      slug = `${slugFromDomain(b.domain).slice(0, 28)}-${i}`;
    }
    const rt = SITE_TYPE_INFO[b.type].runtime;
    let id: string;
    try {
      const res = await db.query<{ id: string }>(
        `INSERT INTO sites (domain, slug, type, doc_root, php_version, app_port, app_command, proxy_target, force_https, account_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
        [
          b.domain,
          slug,
          b.type,
          b.docRoot ?? SITE_TYPE_INFO[b.type].defaultDocRoot,
          rt === 'php' ? (b.phpVersion ?? null) : null,
          rt === 'process' ? (b.appPort ?? null) : null,
          rt === 'process' ? (b.appCommand ?? null) : null,
          rt === 'proxy' ? (b.proxyTarget ?? null) : null,
          b.forceHttps ?? true,
          accountId,
        ],
      );
      id = res.rows[0]!.id;
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('Dominio o puerto de aplicación ya en uso');
      throw e;
    }
    await audit(db, req, 'sites.create', b.domain, true, { type: b.type, accountId });
    try {
      return await applySite(req, id);
    } catch (e) {
      // El registro se conserva en estado "error" para poder reintentar o eliminar.
      if (e instanceof HttpError) throw new HttpError(e.status, e.code, `Sitio registrado pero no aplicado: ${e.message}`);
      throw e;
    }
  }

  r.post('/sites', 'sites:write', async (req, reply) => {
    const b = parse(siteCreate, req.body);
    const scope = scopeOf(req);
    let accountId: string | null = null;
    if (scope) {
      // Un cliente solo crea sitios estáticos o PHP; las aplicaciones de proceso y los proxies son del personal.
      if (!['nginx', 'php'].includes(SITE_TYPE_INFO[b.type].runtime)) {
        throw new HttpError(403, 'NOT_ALLOWED', 'Su cuenta solo puede crear sitios estáticos o PHP');
      }
      await enforceLimit(db, scope, 'sites');
      await ensureDiskAvailable(app, scope);
      accountId = scope;
    } else if (b.accountId) {
      if (!(await db.query('SELECT 1 FROM accounts WHERE id = $1', [b.accountId])).rows.length) throw notFound('Cuenta');
      accountId = b.accountId;
    }
    return reply.status(201).send(await createSite(req, b, accountId));
  });

  r.patch('/sites/:id', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(siteUpdate, req.body);
    const s = await siteFor(db, req, id);
    const rt = SITE_TYPE_INFO[s.type].runtime;
    try {
      await db.query(
        `UPDATE sites SET doc_root = COALESCE($2, doc_root),
           php_version = CASE WHEN $3::boolean THEN $4 ELSE php_version END,
           app_port = CASE WHEN $5::boolean THEN $6::int ELSE app_port END,
           app_command = CASE WHEN $5::boolean THEN $7 ELSE app_command END,
           proxy_target = CASE WHEN $8::boolean THEN $9 ELSE proxy_target END,
           force_https = COALESCE($10, force_https), updated_at = now()
         WHERE id = $1`,
        [
          id,
          b.docRoot ?? null,
          rt === 'php' && b.phpVersion !== undefined,
          b.phpVersion ?? null,
          rt === 'process' && (b.appPort !== undefined || b.appCommand !== undefined),
          b.appPort ?? s.app_port,
          b.appCommand ?? s.app_command,
          rt === 'proxy' && b.proxyTarget !== undefined,
          b.proxyTarget ?? null,
          b.forceHttps ?? null,
        ],
      );
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('El puerto de aplicación ya está en uso');
      throw e;
    }
    await audit(db, req, 'sites.update', s.domain, true, b);
    return applySite(req, id);
  });

  r.post('/sites/:id/reapply', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    await audit(db, req, 'sites.reapply', s.domain);
    return applySite(req, id);
  });

  r.post('/sites/:id/enable', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    if (scopeOf(req) && s.suspended) throw new HttpError(403, 'SUSPENDED', 'El sitio fue suspendido por el administrador');
    await db.query('UPDATE sites SET enabled = true WHERE id = $1', [id]);
    await audit(db, req, 'sites.enable', s.domain);
    return applySite(req, id);
  });

  r.post('/sites/:id/disable', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    await db.query('UPDATE sites SET enabled = false WHERE id = $1', [id]);
    await audit(db, req, 'sites.disable', s.domain);
    return applySite(req, id);
  });

  r.del('/sites/:id', 'sites:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ confirm: z.string(), deleteFiles: z.boolean().default(false) }), req.body ?? {});
    const s = await siteFor(db, req, id);
    if (b.confirm !== s.domain) throw badRequest('Debe escribir el dominio exacto para confirmar la eliminación');
    const sftp = await db.query<{ username: string }>('SELECT username FROM sftp_accounts WHERE site_id = $1', [id]);
    for (const a of sftp.rows) {
      await app.agent.call('sftp.delete', { username: a.username }, { actor: actor(req) }).catch(() => {});
    }
    await app.agent.call('sites.remove', { slug: s.slug, deleteFiles: b.deleteFiles }, { timeoutMs: 300_000, actor: actor(req) });
    await db.query('DELETE FROM sites WHERE id = $1', [id]);
    await syncCron(req).catch(() => {});
    await audit(db, req, 'sites.delete', s.domain, true, { deleteFiles: b.deleteFiles });
    return { ok: true };
  });

  r.get('/sites/:id/nginx', 'webserver:read', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    const spec = buildSpec(s);
    return { config: renderNginxVhost(spec, { siteDir: `${sitesRoot}/${s.slug}`, phpFpmSocket: `/run/php/dogpanel-${s.slug}.sock` }) };
  });

  r.get('/sites/:id/status', 'sites:read', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    return app.agent.call('sites.status', { slug: s.slug });
  });

  // ───────────── Aplicaciones (Node/Python) ─────────────

  r.post('/sites/:id/app/:action', 'apps:control', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    const action = parse(z.enum(['start', 'stop', 'restart', 'status']), (req.params as { action: string }).action);
    if (SITE_TYPE_INFO[s.type].runtime !== 'process') throw badRequest('Este sitio no ejecuta una aplicación de proceso');
    const out = await app.agent.call('apps.control', { slug: s.slug, action }, { actor: actor(req) });
    if (action !== 'status') await audit(db, req, `apps.${action}`, s.domain);
    return out;
  });

  r.post('/sites/:id/wordpress', 'sites:write', async (req) => {
    const s = await siteFor(db, req, uuidParam(req));
    if (s.type !== 'wordpress') throw badRequest('El sitio no es de tipo WordPress');
    await audit(db, req, 'apps.wordpress_install', s.domain);
    const taskId = await runTask(db, { type: 'wordpress.install', title: `Instalar WordPress en ${s.domain}`, createdBy: actor(req) }, () =>
      app.agent.call('apps.wordpressInstall', { slug: s.slug }, { timeoutMs: 600_000, actor: actor(req) }),
    );
    return { taskId };
  });

  // ───────────── Servidor web ─────────────

  r.get('/webserver', 'webserver:read', async () => app.agent.call('nginx.status', {}));
  r.post('/webserver/test', 'webserver:read', async () => app.agent.call('nginx.test', {}));
  r.post('/webserver/reload', 'webserver:write', async (req) => {
    const out = await app.agent.call('nginx.reload', {}, { actor: actor(req) });
    await audit(db, req, 'webserver.reload', 'nginx');
    return out;
  });

  // ───────────── Dominios (alias y subdominios) ─────────────

  r.get('/domains', 'domains:read', async (req): Promise<DomainDTO[]> => {
    const res = await db.query<{ id: string; site_id: string; site_domain: string; name: string; kind: DomainDTO['kind']; created_at: Date }>(
      'SELECT d.id, d.site_id, s.domain AS site_domain, d.name, d.kind, d.created_at FROM domains d JOIN sites s ON s.id = d.site_id WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY d.name',
      [scopeOf(req)],
    );
    return res.rows.map((d) => ({ id: d.id, siteId: d.site_id, siteDomain: d.site_domain, name: d.name, kind: d.kind, createdAt: iso(d.created_at)! }));
  });

  r.post('/domains', 'domains:write', async (req, reply) => {
    const b = parse(z.object({ siteId: z.string().uuid(), name: domainSchema, kind: z.enum(['alias', 'subdomain']) }), req.body);
    const s = await siteFor(db, req, b.siteId);
    const scope = scopeOf(req);
    if (scope) await enforceLimit(db, scope, 'subdomains');
    if (b.kind === 'subdomain' && !b.name.endsWith(`.${s.domain}`)) throw badRequest(`Un subdominio debe terminar en .${s.domain}`);
    const taken = await db.query('SELECT 1 FROM sites WHERE domain = $1', [b.name]);
    if (taken.rows.length) throw conflict('El dominio ya está en uso por otro sitio');
    try {
      await db.query('INSERT INTO domains (site_id, name, kind) VALUES ($1,$2,$3)', [b.siteId, b.name, b.kind]);
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict('El dominio ya existe');
      throw e;
    }
    await audit(db, req, 'domains.create', b.name, true, { site: s.domain, kind: b.kind });
    try {
      await applySite(req, b.siteId);
    } catch (e) {
      await db.query('DELETE FROM domains WHERE name = $1', [b.name]);
      await applySite(req, b.siteId).catch(() => {});
      throw e;
    }
    return reply.status(201).send({ ok: true });
  });

  r.del('/domains/:id', 'domains:write', async (req) => {
    const id = uuidParam(req);
    const res = await db.query<{ site_id: string; name: string }>(
      `DELETE FROM domains d USING sites s WHERE d.id = $1 AND s.id = d.site_id AND ($2::uuid IS NULL OR s.account_id = $2) RETURNING d.site_id, d.name`,
      [id, scopeOf(req)],
    );
    const d = res.rows[0];
    if (!d) throw notFound('Dominio');
    await audit(db, req, 'domains.delete', d.name);
    await applySite(req, d.site_id);
    return { ok: true };
  });

  // ───────────── Registros DNS (gestión de zona y exportación BIND) ─────────────

  const dnsRecord = z
    .object({
      zone: domainSchema,
      name: z.string().trim().max(253).regex(/^(@|\*|(\*\.)?[a-z0-9_]([a-z0-9_-]{0,62})(\.[a-z0-9_]([a-z0-9_-]{0,62}))*)$/i, 'Nombre inválido'),
      type: z.enum(DNS_RECORD_TYPES),
      value: z.string().trim().min(1).max(1024).refine((v) => !/[\r\n]/.test(v), 'Una sola línea'),
      ttl: z.coerce.number().int().min(60).max(604800).default(3600),
      priority: z.coerce.number().int().min(0).max(65535).nullable().optional(),
    })
    .superRefine((v, ctx) => {
      if (v.type === 'A' && !/^(\d{1,3}\.){3}\d{1,3}$/.test(v.value)) ctx.addIssue({ code: 'custom', path: ['value'], message: 'IPv4 inválida' });
      if (v.type === 'AAAA' && !/^[0-9a-f:]+$/i.test(v.value)) ctx.addIssue({ code: 'custom', path: ['value'], message: 'IPv6 inválida' });
      if (v.type === 'MX' && v.priority == null) ctx.addIssue({ code: 'custom', path: ['priority'], message: 'MX requiere prioridad' });
      if (v.type !== 'TXT' && /["\s]/.test(v.value) && v.type !== 'CAA' && v.type !== 'SRV') {
        ctx.addIssue({ code: 'custom', path: ['value'], message: 'Valor inválido' });
      }
    });

  const dnsDTO = (d: Record<string, unknown>): DnsRecordDTO => ({
    id: String(d.id),
    zone: String(d.zone),
    name: String(d.name),
    type: d.type as DnsRecordDTO['type'],
    value: String(d.value),
    ttl: Number(d.ttl),
    priority: d.priority === null ? null : Number(d.priority),
  });

  r.get('/dns', 'dns:read', async (req) => {
    const zone = (req.query as { zone?: string }).zone;
    const res = zone
      ? await db.query('SELECT * FROM dns_records WHERE zone = $1 ORDER BY name, type', [parse(domainSchema, zone)])
      : await db.query('SELECT * FROM dns_records ORDER BY zone, name, type');
    return res.rows.map(dnsDTO);
  });

  r.post('/dns', 'dns:write', async (req, reply) => {
    const b = parse(dnsRecord, req.body);
    const res = await db.query('INSERT INTO dns_records (zone, name, type, value, ttl, priority) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *', [
      b.zone,
      b.name,
      b.type,
      b.value,
      b.ttl,
      b.priority ?? null,
    ]);
    await audit(db, req, 'dns.create', `${b.name}.${b.zone}`, true, { type: b.type });
    return reply.status(201).send(dnsDTO(res.rows[0]!));
  });

  r.del('/dns/:id', 'dns:write', async (req) => {
    const res = await db.query<{ zone: string; name: string }>('DELETE FROM dns_records WHERE id = $1 RETURNING zone, name', [uuidParam(req)]);
    if (!res.rows[0]) throw notFound('Registro');
    await audit(db, req, 'dns.delete', `${res.rows[0].name}.${res.rows[0].zone}`);
    return { ok: true };
  });

  r.get('/dns/export/:zone', 'dns:read', async (req, reply) => {
    const zone = parse(domainSchema, (req.params as { zone: string }).zone);
    const res = await db.query('SELECT * FROM dns_records WHERE zone = $1 ORDER BY name, type', [zone]);
    const serial = new Date().toISOString().slice(0, 10).replace(/-/g, '') + '01';
    const lines = [
      `; Zona ${zone} — exportada por DOGPANEL ${new Date().toISOString()}`,
      `$ORIGIN ${zone}.`,
      '$TTL 3600',
      `@ IN SOA ns1.${zone}. hostmaster.${zone}. ( ${serial} 7200 3600 1209600 3600 )`,
      ...res.rows.map(dnsDTO).map((d) => {
        const value = d.type === 'TXT' ? `"${d.value.replace(/"/g, '\\"')}"` : d.value;
        return `${d.name}\t${d.ttl}\tIN\t${d.type}\t${d.priority !== null && (d.type === 'MX' || d.type === 'SRV') ? `${d.priority} ` : ''}${value}`;
      }),
      '',
    ];
    void reply.header('content-type', 'text/plain; charset=utf-8').header('content-disposition', `attachment; filename="${zone}.zone"`);
    return lines.join('\n');
  });

  // ───────────── SSL ─────────────

  r.get('/ssl', 'ssl:read', async (req) => {
    const res = await db.query<SiteRow>(`SELECT ${SITE_COLS} FROM sites s WHERE ($1::uuid IS NULL OR s.account_id = $1) ORDER BY s.domain`, [scopeOf(req)]);
    return res.rows.map((s) => ({
      siteId: s.id,
      domain: s.domain,
      aliases: s.aliases ?? [],
      sslEnabled: s.ssl_enabled,
      certPath: s.ssl_cert_path,
      expiresAt: iso(s.ssl_expires_at),
      daysLeft: s.ssl_expires_at ? Math.floor((new Date(s.ssl_expires_at).getTime() - Date.now()) / 86_400_000) : null,
    }));
  });

  r.post('/ssl/:id/issue', 'ssl:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ email: z.string().email().nullable().optional() }), req.body ?? {});
    const s = await siteFor(db, req, id);
    await audit(db, req, 'ssl.issue', s.domain);
    const taskId = await runTask(db, { type: 'ssl.issue', title: `Certificado Let's Encrypt para ${s.domain}`, createdBy: actor(req) }, async () => {
      const out = await app.agent.call<{ certPath: string; keyPath: string; dryRun: boolean; status: { expiresAt: string | null } | null }>(
        'ssl.issue',
        { slug: s.slug, domains: [s.domain, ...(s.aliases ?? [])], email: b.email ?? null },
        { timeoutMs: 320_000, actor: actor(req) },
      );
      if (out.dryRun) return { dryRun: true, note: 'Modo sandbox: certbot no ejecutado; el sitio no se modifica.' };
      await db.query('UPDATE sites SET ssl_enabled = true, ssl_cert_path = $2, ssl_key_path = $3, ssl_expires_at = $4 WHERE id = $1', [
        id,
        out.certPath,
        out.keyPath,
        out.status?.expiresAt ?? null,
      ]);
      await applySite(req, id);
      return out;
    });
    return { taskId };
  });

  r.post('/ssl/:id/disable', 'ssl:write', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    await db.query('UPDATE sites SET ssl_enabled = false WHERE id = $1', [id]);
    await audit(db, req, 'ssl.disable', s.domain);
    return applySite(req, id);
  });

  r.post('/ssl/:id/refresh', 'ssl:read', async (req) => {
    const id = uuidParam(req);
    const s = await siteFor(db, req, id);
    const st = await app.agent.call<{ exists: boolean; expiresAt?: string | null }>('ssl.status', { domain: s.domain });
    if (st.exists) await db.query('UPDATE sites SET ssl_expires_at = $2 WHERE id = $1', [id, st.expiresAt ?? null]);
    return st;
  });

  r.post('/ssl/renew', 'ssl:renew', async (req) => {
    await audit(db, req, 'ssl.renew', 'all');
    const taskId = await runTask(db, { type: 'ssl.renew', title: 'Renovar certificados', createdBy: actor(req) }, () =>
      app.agent.call('ssl.renew', {}, { timeoutMs: 620_000, actor: actor(req) }),
    );
    return { taskId };
  });

  // Exponer para otros módulos.
  app.decorate('syncCron', syncCron);
  app.decorate('applySite', applySite);
  app.decorate('createSite', createSite);
}

declare module 'fastify' {
  interface FastifyInstance {
    syncCron(req: FastifyRequest): Promise<void>;
    applySite(req: FastifyRequest, id: string): Promise<SiteDTO>;
    createSite(req: FastifyRequest, input: { domain: string; type: SiteType; forceHttps?: boolean }, accountId: string | null): Promise<SiteDTO>;
  }
}
