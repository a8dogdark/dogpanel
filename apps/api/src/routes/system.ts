import type { FastifyRequest } from 'fastify';
import { LOGGED_TASKS, readTaskEvents, streamTask } from '../lib/task-log.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ipOrCidrSchema,
  LOG_LINES_MAX,
  percent,
  portSchema,
  SERVICE_ACTIONS,
  SERVICE_NAME_RE,
  type AlertDTO,
  type AuditEntryDTO,
  type DashboardDTO,
  type LogSource,
  type MetricSampleDTO,
  type ServiceStatus,
  type SystemMetrics,
} from '@dogpanel/shared';
import { NODE_VERSIONS, PHP_EXTENSIONS, PHP_EXTRA_VERSIONS, type VersionsDTO } from '@dogpanel/shared';
import { applySiteById, planFeatures } from '../lib/hosting.js';
import { conflict, notFound, parse } from '../lib/errors.js';
import { audit, iso, runTask, taskRow } from '../lib/services.js';
import { getSystemInfo } from '../lib/sysinfo.js';
import { actor, router, uuidParam, scopeOf } from './helpers.js';
import { autoCheckRunning } from '../lib/system-updates.js';

const auditDTO = (a: Record<string, unknown>): AuditEntryDTO => ({
  id: String(a.id),
  username: (a.username as string) ?? null,
  action: String(a.action),
  target: (a.target as string) ?? null,
  ip: (a.ip as string) ?? null,
  success: Boolean(a.success),
  details: a.details ?? null,
  createdAt: iso(a.created_at)!,
});

export function computeAlerts(metrics: SystemMetrics | null, services: ServiceStatus[], agentOnline: boolean, sslExpiring: string[]): AlertDTO[] {
  const alerts: AlertDTO[] = [];
  if (!agentOnline) alerts.push({ level: 'critical', title: 'Agente no disponible', message: 'La API no puede comunicarse con el agente del servidor.' });
  if (metrics) {
    const mem = percent(metrics.memory.used, metrics.memory.total);
    if (mem >= 90) alerts.push({ level: 'critical', title: 'Memoria crítica', message: `Uso de RAM al ${mem.toFixed(0)}%` });
    else if (mem >= 80) alerts.push({ level: 'warning', title: 'Memoria alta', message: `Uso de RAM al ${mem.toFixed(0)}%` });
    for (const d of metrics.disks) {
      const p = percent(d.used, d.total);
      if (p >= 90) alerts.push({ level: 'critical', title: `Disco casi lleno (${d.mount})`, message: `${p.toFixed(0)}% utilizado` });
      else if (p >= 80) alerts.push({ level: 'warning', title: `Disco con poco espacio (${d.mount})`, message: `${p.toFixed(0)}% utilizado` });
    }
    if (metrics.cpu.load[1] > metrics.cpu.cores * 1.5) {
      alerts.push({ level: 'warning', title: 'Carga elevada', message: `Carga media (5 min): ${metrics.cpu.load[1].toFixed(2)} con ${metrics.cpu.cores} núcleos` });
    }
  }
  for (const s of services) {
    if (s.installed && s.enabled === 'enabled' && s.active !== 'active') {
      alerts.push({ level: 'critical', title: `Servicio detenido: ${s.label}`, message: `${s.name} está ${s.active} (${s.sub})` });
    }
  }
  for (const d of sslExpiring) alerts.push({ level: 'warning', title: 'Certificado próximo a expirar', message: d });
  return alerts;
}

/** Un cliente ve sus tareas; un administrador sin acceso al software ni a los registros, también. */
function ownTasksOnly(req: FastifyRequest): string | null {
  const u = req.user!;
  if (u.role === 'admin') return null;
  if (u.role === 'staff' && (u.adminPermissions.includes('software.view') || u.adminPermissions.includes('server.logs'))) return null;
  return u.username;
}

/** ¿Puede ver esto quien pregunta? La cuenta principal, siempre. */
const sees = (req: FastifyRequest, ...perms: string[]) => req.user!.role !== 'staff' || perms.some((p) => req.user!.adminPermissions.includes(p));

export async function systemRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  r.get('/health', 'public', async () => {
    const dbOk = await db.query('SELECT 1').then(() => true).catch(() => false);
    const agentOk = await app.agent.ping();
    return { ok: dbOk && agentOk, db: dbOk, agent: agentOk, time: new Date().toISOString() };
  });

  r.get('/system/info', 'dashboard:read', async () => getSystemInfo(app, true));

  r.get('/dashboard', 'dashboard:read', async (req): Promise<DashboardDTO> => {
    const agentOnline = await app.agent.ping();
    const [info, metrics, services] = agentOnline
      ? await Promise.all([
          getSystemInfo(app),
          app.agent.call<SystemMetrics>('system.metrics', {}).catch(() => null),
          app.agent.call<ServiceStatus[]>('services.list', {}).catch(() => []),
        ])
      : [null, null, [] as ServiceStatus[]];
    const counts = (
      await db.query<{ sites: number; databases: number; backups: number; cron: number; sftp: number }>(
        `SELECT (SELECT count(*)::int FROM sites) AS sites, (SELECT count(*)::int FROM databases) AS databases,
                (SELECT count(*)::int FROM backups WHERE status='completed') AS backups,
                (SELECT count(*)::int FROM cron_jobs) AS cron, (SELECT count(*)::int FROM sftp_accounts) AS sftp`,
      )
    ).rows[0]!;
    const expiring = await db.query<{ domain: string; ssl_expires_at: Date }>(
      "SELECT domain, ssl_expires_at FROM sites WHERE ssl_enabled AND ssl_expires_at < now() + interval '14 days'",
    );
    const activity = await db.query('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 12');
    const server = sees(req, 'server.status');
    const stats = sees(req, 'stats.view');
    return {
      info: server ? info : null,
      metrics: server ? metrics : null,
      services: server ? services : [],
      alerts: server
        ? computeAlerts(
            metrics,
            services,
            agentOnline,
            expiring.rows.map((e) => `${e.domain}: expira ${new Date(e.ssl_expires_at).toLocaleDateString('es')}`),
          )
        : [],
      activity: sees(req, 'audit.view') ? activity.rows.map(auditDTO) : [],
      counts: stats
        ? { sites: counts.sites, databases: counts.databases, backups: counts.backups, cronJobs: counts.cron, sftp: counts.sftp }
        : { sites: 0, databases: 0, backups: 0, cronJobs: 0, sftp: 0 },
      agentOnline,
    };
  });

  r.get('/metrics/history', 'dashboard:read', async (req): Promise<MetricSampleDTO[]> => {
    const q = parse(z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) }), req.query);
    const res = await db.query<Record<string, unknown>>(
      `SELECT * FROM metric_samples WHERE ts > now() - ($1::text || ' hours')::interval ORDER BY ts`,
      [String(q.hours)],
    );
    return res.rows.map((m) => ({
      ts: iso(m.ts)!,
      cpu: Number(m.cpu),
      memUsed: Number(m.mem_used),
      memTotal: Number(m.mem_total),
      diskUsed: Number(m.disk_used),
      diskTotal: Number(m.disk_total),
      netRx: Number(m.net_rx),
      netTx: Number(m.net_tx),
    }));
  });

  // ───────────── Servicios ─────────────

  r.get('/services', 'services:read', async () => app.agent.call('services.list', {}));

  r.get('/services/:name/diagnose', 'services:read', async (req) => {
    const name = parse(z.string().regex(SERVICE_NAME_RE), (req.params as { name: string }).name);
    return app.agent.call('services.diagnose', { name }, { timeoutMs: 30_000 });
  });

  r.post('/services/:name/:action', 'services:control', async (req) => {
    const p = req.params as { name: string; action: string };
    const name = parse(z.string().regex(SERVICE_NAME_RE), p.name);
    const action = parse(z.enum(SERVICE_ACTIONS), p.action);
    try {
      const out = await app.agent.call('services.control', { name, action }, { actor: actor(req), timeoutMs: 100_000 });
      await audit(db, req, `services.${action}`, name);
      return out;
    } catch (e) {
      await audit(db, req, `services.${action}`, name, false, { error: e instanceof Error ? e.message : String(e) });
      throw e;
    }
  });

  // ───────────── Logs ─────────────

  /** Los registros de sus sitios, nombrados por dominio; el personal ve además los del servidor. */
  async function logSources(req: FastifyRequest): Promise<LogSource[]> {
    const all = await app.agent.call<LogSource[]>('logs.sources', {});
    const scope = scopeOf(req);
    if (!scope) return all;
    const own = new Map((await db.query<{ slug: string; domain: string }>('SELECT slug, domain FROM sites WHERE account_id = $1', [scope])).rows.map((x) => [x.slug, x.domain]));
    return all.flatMap((source) => {
      const m = /^site:([a-z0-9-]+):/.exec(source.id);
      const domain = m && own.get(m[1]!);
      return domain ? [{ ...source, label: source.label.replace(m[1]!, domain) }] : [];
    });
  }

  r.get('/logs/sources', 'logs:read', async (req) => logSources(req));

  r.get('/logs/read', 'logs:read', async (req) => {
    const q = parse(
      z.object({ source: z.string().regex(/^[a-z0-9:._-]{1,80}$/), lines: z.coerce.number().int().min(1).max(LOG_LINES_MAX).default(200) }),
      req.query,
    );
    if (scopeOf(req) && !(await logSources(req)).some((x) => x.id === q.source)) throw notFound('Registro');
    return app.agent.call('logs.read', q, { timeoutMs: 30_000 });
  });

  // ───────────── Seguridad ─────────────

  r.get('/security/firewall', 'security:read', async () => app.agent.call('security.firewall', {}));
  r.get('/security/ports', 'security:read', async () => app.agent.call('security.ports', {}));

  const fwRule = z.object({ port: portSchema, protocol: z.enum(['tcp', 'udp']), source: ipOrCidrSchema.nullable().default(null) });

  r.post('/security/firewall/rules', 'security:write', async (req) => {
    const b = parse(fwRule, req.body);
    const out = await app.agent.call('security.firewallAllow', b, { actor: actor(req) });
    await audit(db, req, 'security.firewall_allow', `${b.port}/${b.protocol}`, true, { source: b.source });
    return out;
  });

  r.del('/security/firewall/rules', 'security:write', async (req) => {
    const b = parse(fwRule, req.body);
    const out = await app.agent.call('security.firewallRemove', b, { actor: actor(req) });
    await audit(db, req, 'security.firewall_remove', `${b.port}/${b.protocol}`, true, { source: b.source });
    return out;
  });

  r.get('/audit', 'audit:read', async (req) => {
    const q = parse(
      z.object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        offset: z.coerce.number().int().min(0).default(0),
        q: z.string().max(100).optional(),
        /** Solo la actividad de los administradores. */
        admins: z.enum(['1']).optional(),
      }),
      req.query,
    );
    const res = await db.query(
      `SELECT * FROM audit_log
        WHERE ($3::text IS NULL OR action ILIKE '%' || $3 || '%' OR target ILIKE '%' || $3 || '%' OR username ILIKE '%' || $3 || '%')
          AND (NOT $4::boolean OR actor_role IN ('admin', 'staff'))
        ORDER BY created_at DESC LIMIT $1 OFFSET $2`,
      [q.limit, q.offset, q.q || null, q.admins === '1'],
    );
    return res.rows.map(auditDTO);
  });

  /** Borrar el historial es solo de la cuenta principal, y el propio borrado queda anotado. */
  r.del('/audit', 'audit:write', async (req) => {
    const b = parse(
      z.union([z.object({ ids: z.array(z.coerce.number().int().positive()).min(1).max(500) }).strict(), z.object({ all: z.literal(true) }).strict()]),
      req.body,
    );
    const res = 'all' in b ? await db.query('DELETE FROM audit_log') : await db.query('DELETE FROM audit_log WHERE id = ANY($1::bigint[])', [b.ids]);
    // Una anotación por limpieza (no una por registro): no se realimenta.
    await audit(db, req, 'audit.purge', 'all' in b ? 'todo el historial' : 'registros seleccionados', true, { deleted: res.rowCount });
    return { deleted: res.rowCount };
  });

  // ───────────── Logs: limpieza ─────────────

  const logSource = z.string().regex(/^[a-z0-9:._-]{1,80}$/);

  r.post('/logs/truncate', 'logs:delete', async (req) => {
    const b = parse(z.object({ source: logSource, rotated: z.boolean().default(false) }).strict(), req.body);
    const out = await app.agent.call<{ freedBytes: number; rotatedRemoved: number }>('logs.clear', b, { timeoutMs: 60_000, actor: actor(req) });
    await audit(db, req, 'logs.clear', b.source, true, out);
    return out;
  });

  r.post('/logs/delete-lines', 'logs:delete', async (req) => {
    const b = parse(z.object({ source: logSource, lines: z.array(z.string().max(20_000)).min(1).max(2000) }).strict(), req.body);
    const out = await app.agent.call<{ deleted: number; notFound: number }>('logs.deleteLines', b, { timeoutMs: 60_000, actor: actor(req) });
    await audit(db, req, 'logs.delete_lines', b.source, true, out);
    return out;
  });

  // ───────────── Reinicio del servidor ─────────────

  /** El identificador de arranque cambia con cada reinicio: así se sabe que de verdad ha vuelto. */
  r.get('/system/boot', 'dashboard:read', async () => app.agent.call('system.boot', {}, { timeoutMs: 10_000 }));

  r.post('/system/reboot', 'server:reboot', async (req, reply) => {
    parse(z.object({ confirm: z.literal('REINICIAR') }).strict(), req.body);
    const busy = await db.query<{ title: string }>("SELECT title FROM tasks WHERE status = 'running' LIMIT 1");
    if (busy.rows[0]) throw conflict(`Espere a que termine la tarea en curso: ${busy.rows[0].title}`);
    if (await app.maintenance.isActive()) throw conflict('DOGPANEL se está actualizando');
    if (autoCheckRunning(app)) throw conflict('Se están consultando los repositorios: inténtelo en un minuto');
    // Anotado antes: después de programar el reinicio la base de datos puede cerrarse.
    await audit(db, req, 'system.reboot', 'servidor');
    const out = await app.agent.call<{ scheduled: true; bootId: string }>('system.reboot', {}, { timeoutMs: 180_000, actor: actor(req) });
    return reply.status(202).send(out);
  });

  // ───────────── Software ─────────────

  r.get('/software', 'software:read', async () => app.agent.call('software.detect', {}, { timeoutMs: 90_000 }));

  /** Versiones realmente instaladas y componentes activos; un cliente ve las que permite su plan. */
  r.get('/versions', 'sites:read', async (req): Promise<VersionsDTO> => {
    const v = await app.agent.call<VersionsDTO>('versions.status', {});
    const out: VersionsDTO = {
      node: { system: v.node.system, installed: v.node.installed },
      php: v.php,
      dotnet: v.dotnet,
      python: v.python,
      apache: v.apache,
      memoryMb: v.memoryMb,
      arch: v.arch,
      components: v.components ?? {},
    };
    const scope = scopeOf(req);
    if (!scope) return out;
    const f = await planFeatures(db, scope);
    if (f.phpVersions.length) out.php = out.php.filter((x) => f.phpVersions.includes(x));
    if (f.disabled.includes('apache')) out.apache = false;
    // Los datos del equipo y la configuración del servidor no son asunto del cliente.
    return { ...out, memoryMb: 0, arch: '', components: Object.fromEntries(Object.entries(out.components).filter(([k]) => ['DBADMIN', 'DNS', 'MAIL'].includes(k))) };
  });

  /**
   * Los sitios creados antes de instalar PHP (un cliente puede registrarse antes) no tienen todavía
   * quien los atienda: al instalarlo se vuelven a aplicar.
   */
  const thenReapplyPhp = async (who: string, work: Promise<unknown>) => {
    const result = await work;
    const sites = await db.query<{ id: string }>("SELECT id FROM sites WHERE type IN ('php','wordpress','laravel')");
    for (const s of sites.rows) await applySiteById(app, s.id, who).catch(() => {});
    return result;
  };

  r.post('/versions/node', 'software:write', async (req) => {
    const b = parse(z.object({ version: z.enum(NODE_VERSIONS) }), req.body);
    await audit(db, req, 'software.node', b.version);
    const taskId = await runTask(db, { type: 'software.install', title: `Instalar Node.js ${b.version}`, createdBy: actor(req) }, (operationId) =>
      app.agent.call('versions.nodeInstall', { ...b, operationId }, { timeoutMs: 1_000_000, actor: actor(req) }),
    );
    return { taskId };
  });

  r.post('/versions/php', 'software:write', async (req) => {
    const b = parse(z.object({ version: z.enum(PHP_EXTRA_VERSIONS), extensions: z.array(z.enum(PHP_EXTENSIONS)).max(20).default([]) }), req.body);
    await audit(db, req, 'software.php', b.version, true, { extensions: b.extensions });
    const taskId = await runTask(db, { type: 'software.install', title: `Instalar PHP ${b.version}`, createdBy: actor(req) }, (operationId) =>
      thenReapplyPhp(actor(req), app.agent.call('versions.phpInstall', { ...b, operationId }, { timeoutMs: 3_600_000, actor: actor(req) })),
    );
    return { taskId };
  });

  r.post('/software/install', 'software:write', async (req) => {
    const b = parse(z.object({ component: z.string().regex(/^[a-z0-9.-]{1,40}$/) }), req.body);
    await audit(db, req, 'software.install', b.component);
    const taskId = await runTask(db, { type: 'software.install', title: `Instalar ${b.component}`, createdBy: actor(req) }, (operationId) => {
      const work = app.agent.call('software.install', { ...b, operationId }, { timeoutMs: 3_600_000, actor: actor(req) });
      return b.component === 'php' ? thenReapplyPhp(actor(req), work) : work;
    });
    return { taskId };
  });

  // ───────────── Tareas ─────────────

  r.get('/tasks', 'tasks:read', async (req) => {
    const own = ownTasksOnly(req);
    const res = await db.query('SELECT * FROM tasks WHERE ($1::text IS NULL OR created_by = $1) ORDER BY created_at DESC LIMIT 100', [own]);
    return res.rows.map(taskRow);
  });

  /** Solo historial: una tarea en cola o en curso no se puede borrar. */
  r.del('/tasks', 'tasks:delete', async (req) => {
    const b = parse(
      z.union([z.object({ ids: z.array(z.uuid()).min(1).max(500) }).strict(), z.object({ all: z.literal(true), installsOnly: z.boolean().default(false) }).strict()]),
      req.body,
    );
    const own = ownTasksOnly(req);
    const res = await db.query<{ id: string }>(
      `SELECT id FROM tasks WHERE status IN ('succeeded','failed') AND ($1::text IS NULL OR created_by = $1)
        AND ($2::uuid[] IS NULL OR id = ANY($2::uuid[])) AND ($3::text[] IS NULL OR type = ANY($3::text[]))`,
      [own, 'ids' in b ? b.ids : null, 'all' in b && b.installsOnly ? LOGGED_TASKS : null],
    );
    const ids = res.rows.map((x) => x.id);
    if (ids.length) {
      // El historial de actualizaciones conserva su resultado aunque se borre la tarea.
      await db.query(
        `UPDATE system_updates u SET status = t.status, error = COALESCE(u.error, t.error), finished_at = COALESCE(u.finished_at, t.finished_at), task_id = NULL
           FROM tasks t WHERE t.id = u.task_id AND t.id = ANY($1::uuid[])`,
        [ids],
      );
      await db.query('DELETE FROM tasks WHERE id = ANY($1::uuid[])', [ids]);
      for (let i = 0; i < ids.length; i += 1000) await app.agent.call('ops.delete', { operationIds: ids.slice(i, i + 1000) }).catch(() => {});
    }
    await audit(db, req, 'tasks.delete', `${ids.length} tarea(s)`, true, { deleted: ids.length });
    // Las pedidas que siguen ahí estaban en curso o no son visibles para quien pregunta.
    return { deleted: ids.length, skipped: 'ids' in b ? b.ids.length - ids.length : 0 };
  });

  r.get('/tasks/:id', 'tasks:read', async (req) => {
    const own = ownTasksOnly(req);
    const res = await db.query('SELECT * FROM tasks WHERE id = $1 AND ($2::text IS NULL OR created_by = $2)', [uuidParam(req), own]);
    if (!res.rows[0]) throw notFound('Tarea');
    return taskRow(res.rows[0]);
  });

  /** La tarea, solo si quien pregunta puede verla (un cliente, únicamente las suyas). */
  const visibleTask = async (req: FastifyRequest) => {
    const own = ownTasksOnly(req);
    const id = uuidParam(req);
    const res = await db.query('SELECT * FROM tasks WHERE id = $1 AND ($2::text IS NULL OR created_by = $2)', [id, own]);
    if (!res.rows[0]) throw notFound('Tarea');
    return taskRow(res.rows[0]);
  };
  const seq = z.coerce.number().int().min(0).default(0);

  r.get('/tasks/:id/events', 'tasks:read', async (req) => {
    const task = await visibleTask(req);
    const { after } = parse(z.object({ after: seq }), req.query);
    return { task, ...(await readTaskEvents(app, task.id, after)) };
  });

  r.get('/tasks/:id/stream', 'tasks:read', async (req, reply) => {
    const task = await visibleTask(req);
    const last = req.headers['last-event-id'];
    const after = parse(seq, typeof last === 'string' && /^\d+$/.test(last) ? last : (req.query as { after?: string }).after);
    await streamTask(app, req, reply, task.id, after);
  });

  // ───────────── Ajustes / información de acceso ─────────────

  r.get('/settings', 'dashboard:read', async () => ({
    version: process.env.DOGPANEL_VERSION ?? '1.0.7',
    publicUrl: app.cfg.publicUrl,
    sessionTtlHours: app.cfg.sessionTtlHours,
    sessionIdleMinutes: app.cfg.sessionIdleMinutes,
    maxUploadMb: app.cfg.maxUploadMb,
    database: db.kind,
  }));
}
