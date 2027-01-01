import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { OperationEvent } from '@dogpanel/shared';
import { taskRow } from './services.js';

/** Tareas cuyo progreso registra el agente (identificado por el id de la tarea). */
export const LOGGED_TASKS = ['software.install', 'apps.dependencies', 'webapps.install', 'webapps.update', 'updates.check', 'updates.apply'];

export interface TaskEvents {
  available: boolean;
  events: OperationEvent[];
}

export function readTaskEvents(app: FastifyInstance, id: string, after: number): Promise<TaskEvents> {
  return app.agent
    .call<{ exists: boolean; events: OperationEvent[] }>('ops.read', { operationId: id, after }, { timeoutMs: 15_000 })
    .then((r) => ({ available: r.exists, events: r.events }));
}

const openStreams = new Map<string, number>();
const MAX_STREAMS_PER_USER = 8;
/** Pasado este tiempo se cierra: el navegador reconecta solo y se vuelve a comprobar la sesión. */
const MAX_STREAM_MS = 10 * 60_000;

/**
 * Server-Sent Events con el progreso de una tarea. El id de cada evento es su número de orden, así
 * que al reconectar (cabecera Last-Event-ID) solo se envía lo que falta.
 */
export async function streamTask(app: FastifyInstance, req: FastifyRequest, reply: FastifyReply, id: string, after: number): Promise<void> {
  const user = req.user!.id;
  const open = openStreams.get(user) ?? 0;
  if (open >= MAX_STREAMS_PER_USER) {
    await reply.status(429).send({ error: { code: 'TOO_MANY_STREAMS', message: 'Demasiadas consolas abiertas' } });
    return;
  }
  openStreams.set(user, open + 1);
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    // Sin esto Nginx retiene la respuesta y el progreso llegaría de golpe al final.
    'x-accel-buffering': 'no',
    'x-content-type-options': 'nosniff',
  });
  let closed = false;
  res.on('close', () => (closed = true));
  res.write('retry: 2000\n\n');
  const started = Date.now();
  let cursor = after;
  let status = '';
  let beat = Date.now();
  try {
    while (!closed && Date.now() - started < MAX_STREAM_MS) {
      // Una cuenta desactivada o con la contraseña restablecida deja de recibir al instante.
      if (!(await app.db.query('SELECT 1 FROM sessions WHERE id = $1', [req.session!.id])).rows.length) break;
      // El estado se lee antes que los eventos: si ya terminó, no puede quedar ninguno sin enviar.
      const row = (await app.db.query('SELECT * FROM tasks WHERE id = $1', [id])).rows[0];
      if (!row) break;
      const task = taskRow(row);
      const log = await readTaskEvents(app, id, cursor).catch(() => null);
      for (const e of log?.events ?? []) {
        cursor = e.seq;
        res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
      }
      if (task.status !== status) {
        status = task.status;
        res.write(`event: task\ndata: ${JSON.stringify(task)}\n\n`);
      }
      if (task.status !== 'running' && task.status !== 'queued' && log && log.events.length === 0) {
        res.write('event: end\ndata: {}\n\n');
        break;
      }
      if (Date.now() - beat > 15_000) {
        beat = Date.now();
        res.write(': latido\n\n');
      }
      await new Promise((r) => setTimeout(r, log && log.events.length >= 1000 ? 0 : 800));
    }
  } finally {
    openStreams.set(user, (openStreams.get(user) ?? 1) - 1);
    res.end();
  }
}

/**
 * Si la API se reinicia a media instalación, el agente sigue trabajando: el resultado de la
 * tarea se recupera de su registro.
 */
export async function reconcileTasks(app: FastifyInstance, log: (m: string) => void, waitMs = 5000): Promise<void> {
  const pending = (await app.db.query<{ id: string }>("SELECT id FROM tasks WHERE status = 'running' AND type = ANY($1)", [LOGGED_TASKS])).rows.map((r) => r.id);
  for (const id of pending) {
    void (async () => {
      let cursor = 0;
      for (;;) {
        const r = await readTaskEvents(app, id, cursor).catch(() => null);
        if (r) {
          const last = r.events.at(-1);
          if (last) cursor = last.seq;
          const done = r.events.find((e) => e.stage === 'completed' || e.stage === 'failed');
          if (done || !r.available) {
            const ok = done?.stage === 'completed';
            await app.db.query("UPDATE tasks SET status = $2, error = $3, finished_at = now() WHERE id = $1 AND status = 'running'", [
              id,
              ok ? 'succeeded' : 'failed',
              ok ? null : (done?.message ?? 'La tarea se interrumpió al reiniciarse el panel'),
            ]);
            log(`Tarea ${id} recuperada tras el reinicio: ${ok ? 'completada' : 'fallida'}`);
            return;
          }
        }
        await new Promise((res) => setTimeout(res, waitMs));
      }
    })().catch((e: unknown) => log(`No se pudo recuperar la tarea ${id}: ${e instanceof Error ? e.message : e}`));
  }
}
