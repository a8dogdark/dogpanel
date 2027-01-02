import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { packageListSchema, type UpdateHistoryEntry, type UpdatePreview, type UpdateResult, type UpdatesDTO } from '@dogpanel/shared';
import { conflict, HttpError, parse } from '../lib/errors.js';
import { audit, iso, runTask } from '../lib/services.js';
import { autoCheckRunning, readUpdateState, rebootedSince, saveCheck } from '../lib/system-updates.js';
import { actor, router } from './helpers.js';

/** Actualizaciones del sistema operativo. Solo el personal con permisos sobre el software. */
export async function updateRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  const running = async () =>
    (await db.query<{ id: string; type: string }>("SELECT id, type FROM tasks WHERE status = 'running' AND type IN ('updates.check','updates.apply') ORDER BY created_at DESC LIMIT 1")).rows[0];

  const idle = async () => {
    if (autoCheckRunning(app) || (await running())) throw conflict('Ya hay una búsqueda o actualización en curso');
  };

  /** Búsqueda pedida desde el panel: es una tarea visible y su resultado queda guardado. */
  const runCheck = (title: string, who: string) =>
    runTask(
      db,
      { type: 'updates.check', title, createdBy: who },
      (operationId) => app.agent.call('updates.check', { operationId }, { timeoutMs: 1_800_000, actor: who }),
      (ok, result) => saveCheck(app, ok, result),
    );

  /** Qué bases de datos del panel no tienen una copia completada en las últimas 24 horas. */
  async function backupState() {
    const res = await db.query<{ engine: string; name: string; covered: boolean }>(
      `SELECT d.engine, d.name, EXISTS (
           SELECT 1 FROM backups b, jsonb_array_elements(b.databases) x
            WHERE b.status = 'completed' AND b.created_at > now() - interval '24 hours' AND x->>'name' = d.name AND x->>'engine' = d.engine
         ) AS covered
         FROM databases d ORDER BY d.engine, d.name`,
    );
    return { databases: res.rows.length, withoutRecent: res.rows.filter((x) => !x.covered).map((x) => `${x.name} (${x.engine})`) };
  }

  r.get('/updates', 'software:read', async (): Promise<UpdatesDTO> => {
    const state = await readUpdateState(app);
    // Tras reiniciar el servidor, el aviso de reinicio guardado ya no es cierto.
    const data = state.result && (await rebootedSince(app, state.checkedAt)) ? { ...state.result, rebootRequired: false } : state.result;
    // Si el panel se reinició a media actualización, el resultado está en la tarea recuperada.
    const history = await db.query<Record<string, unknown>>(
      `SELECT u.*, COALESCE(t.status, u.status) AS task_status, COALESCE(u.error, t.error) AS task_error, COALESCE(u.finished_at, t.finished_at) AS done_at
         FROM system_updates u LEFT JOIN tasks t ON t.id = u.task_id ORDER BY u.created_at DESC LIMIT 50`,
    );
    const sites = await db.query<{ v: string | null; n: number }>("SELECT php_version AS v, count(*)::int AS n FROM sites WHERE type IN ('php','wordpress','laravel') GROUP BY php_version");
    const task = await running();
    return {
      data,
      running: task ? { taskId: task.id, type: task.type } : null,
      checking: autoCheckRunning(app),
      lastError: state.error,
      phpSites: Object.fromEntries(sites.rows.map((x) => [x.v ?? 'default', x.n])),
      history: history.rows.map(
        (h): UpdateHistoryEntry => ({
          id: String(h.id),
          taskId: (h.task_id as string) ?? null,
          username: String(h.username),
          requested: h.requested as string[],
          changes: h.changes as UpdateResult['changes'],
          services: h.services as UpdateResult['services'],
          status: h.task_status as UpdateHistoryEntry['status'],
          error: (h.task_error as string) ?? null,
          createdAt: iso(h.created_at as Date)!,
          finishedAt: iso(h.done_at as Date | null),
        }),
      ),
    };
  });

  // Aviso del menú: solo lee la última comprobación guardada.
  r.get('/updates/notice', 'software:read', async () => ({ pending: (await readUpdateState(app)).result?.packages.length ?? 0 }));

  r.post('/updates/check', 'software:write', async (req) => {
    await idle();
    const taskId = await runCheck('Buscar actualizaciones del servidor', actor(req));
    return { taskId };
  });

  r.post('/updates/preview', 'software:write', async (req) => {
    const b = parse(z.object({ packages: packageListSchema }).strict(), req.body);
    await idle();
    const plan = await app.agent.call<UpdatePreview>('updates.preview', b, { timeoutMs: 900_000, actor: actor(req) });
    return plan.database ? { ...plan, backups: await backupState() } : plan;
  });

  r.post('/updates/apply', 'software:write', async (req, reply) => {
    const b = parse(z.object({ packages: packageListSchema, backupConfirmed: z.boolean().default(false) }).strict(), req.body);
    await idle();
    const who = actor(req);
    const plan = await app.agent.call<UpdatePreview>('updates.preview', { packages: b.packages }, { timeoutMs: 900_000, actor: who });
    if (plan.blocked.length) throw new HttpError(409, 'UPDATE_BLOCKED', plan.blocked.join(' · '));
    if (plan.database && !b.backupConfirmed) throw new HttpError(409, 'BACKUP_REQUIRED', 'La actualización incluye un motor de base de datos: confirme que tiene copias de seguridad válidas');
    await idle();
    const record = (await db.query<{ id: string }>('INSERT INTO system_updates (username, requested) VALUES ($1,$2::jsonb) RETURNING id', [who, JSON.stringify(b.packages)])).rows[0]!.id;
    const without = plan.database ? (await backupState()).withoutRecent : [];
    await audit(db, req, 'updates.apply', `${b.packages.length} paquete(s)`, true, { packages: b.packages.slice(0, 200), ...(without.length ? { databasesWithoutRecentBackup: without } : {}) });
    const taskId = await runTask(
      db,
      { type: 'updates.apply', title: `Actualizar ${b.packages.length} paquete(s) del sistema`, createdBy: who },
      (operationId) => app.agent.call<UpdateResult>('updates.apply', { operationId, packages: b.packages }, { timeoutMs: 3_700_000, actor: who }),
      async (ok, result) => {
        const done = ok ? (result as UpdateResult) : null;
        await db.query('UPDATE system_updates SET status = $2, changes = $3::jsonb, services = $4::jsonb, error = $5, finished_at = now() WHERE id = $1', [
          record,
          ok ? 'succeeded' : 'failed',
          JSON.stringify(done?.changes ?? []),
          JSON.stringify(done?.services ?? []),
          ok ? null : String(result).slice(0, 4000),
        ]);
        // La lista guardada ya no vale, tanto si terminó bien como si se quedó a medias.
        await runCheck('Comprobar actualizaciones restantes', who);
      },
    );
    await db.query('UPDATE system_updates SET task_id = $2 WHERE id = $1', [record, taskId]);
    return reply.status(202).send({ taskId });
  });
}
