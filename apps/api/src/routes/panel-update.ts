import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { evaluateRelease, semverSchema, type PanelAgentStatus, type PanelUpdateDTO } from '@dogpanel/shared';
import { conflict, HttpError, parse } from '../lib/errors.js';
import { checkRelease, hostFacts, readRelease, type ReleaseCache } from '../lib/panel-release.js';
import { audit } from '../lib/services.js';
import { actor, router } from './helpers.js';

/** Actualización del propio DOGPANEL. Solo administradores (permiso panel:update). */
export async function panelUpdateRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  const agentStatus = async (): Promise<PanelAgentStatus> =>
    (await app.agent.call<PanelAgentStatus | null>('panel.status', {}, { timeoutMs: 15_000 })) ?? { operation: null, history: [], log: [] };

  const evaluate = (c: ReleaseCache) =>
    c.manifest ? evaluateRelease(c.manifest, app.cfg.version, app.cfg.hostFacts ?? hostFacts()) : { state: 'unknown' as const, reasons: [] };

  const dto = async (c: ReleaseCache): Promise<PanelUpdateDTO> => ({
    installed: app.cfg.version,
    latest: c.manifest,
    checkedAt: c.checkedAt,
    checkError: c.error,
    ...evaluate(c),
    ...(await agentStatus()),
  });

  r.get('/panel-update', 'panel:update', async () => dto(await readRelease(db)));

  // Aviso del menú: solo lee la última comprobación.
  r.get('/panel-update/notice', 'panel:update', async () => {
    const c = await readRelease(db);
    return { version: evaluate(c).state === 'available' ? c.manifest!.version : null };
  });

  r.post('/panel-update/check', 'panel:update', async (req) => {
    const c = await checkRelease(db, app.cfg.releaseFetch);
    await audit(db, req, 'panel.update_check', c.manifest?.version ?? null, !c.error);
    return dto(c);
  });

  r.post('/panel-update/apply', 'panel:update', async (req, reply) => {
    const { version } = parse(z.object({ version: semverSchema }).strict(), req.body);
    const c = await checkRelease(db, app.cfg.releaseFetch);
    if (c.error) throw new HttpError(502, 'RELEASE_UNAVAILABLE', `No se pudo comprobar la versión: ${c.error}`);
    const result = evaluate(c);
    if (c.manifest?.version !== version) throw conflict('La versión publicada ha cambiado: revise los cambios y vuelva a autorizar');
    if (result.state !== 'available') throw new HttpError(409, 'UPDATE_BLOCKED', result.reasons.join(' · ') || 'No hay ninguna versión más nueva que instalar');
    const busy = await db.query<{ title: string }>("SELECT title FROM tasks WHERE status = 'running' LIMIT 1");
    if (busy.rows[0]) throw conflict(`Espere a que termine la tarea en curso: ${busy.rows[0].title}`);
    if ((await agentStatus()).operation?.state === 'running') throw conflict('Ya hay una actualización del panel en curso');
    if (await app.maintenance.isActive()) throw conflict('Ya hay una actualización del panel en curso');
    if (!app.maintenance.claim()) throw conflict('Ya hay una actualización del panel en curso');
    await audit(db, req, 'panel.update_start', version, true, { from: app.cfg.version });
    try {
      await app.agent.call('panel.update', { version }, { timeoutMs: 60_000, actor: actor(req) });
    } catch (e) {
      app.maintenance.stop();
      throw e;
    }
    return reply.status(202).send({ started: true });
  });
}
