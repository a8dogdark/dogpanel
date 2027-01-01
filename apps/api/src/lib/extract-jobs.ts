import { randomBytes } from 'node:crypto';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { ExtractJobDTO } from '@dogpanel/shared';
import { conflict, HttpError, notFound } from './errors.js';

/**
 * Extracciones en segundo plano. Viven en memoria (la API es un único proceso): si se reinicia,
 * el panel avisa de que la operación se interrumpió.
 */
export type ExtractOutput = NonNullable<ExtractJobDTO['result']>;

/** Cuánto se puede consultar el resultado de una extracción terminada. */
const KEEP_MS = 10 * 60_000;

export function createExtractJobs(app: FastifyInstance) {
  const jobs = new Map<string, ExtractJobDTO & { siteId: string }>();
  const view = ({ siteId: _, ...job }: ExtractJobDTO & { siteId: string }): ExtractJobDTO => job;
  const running = (siteId: string) => [...jobs.values()].filter((j) => j.siteId === siteId && j.status === 'running');

  return {
    start(siteId: string, path: string, run: (id: string) => Promise<ExtractOutput>, log: FastifyBaseLogger): ExtractJobDTO {
      if (running(siteId).some((j) => j.path === path)) throw conflict('Ese archivo ya se está descomprimiendo');
      const id = randomBytes(16).toString('hex');
      const job: ExtractJobDTO & { siteId: string } = { id, siteId, path, status: 'running', phase: 'checking', percent: null };
      jobs.set(id, job);
      const finish = (change: Partial<ExtractJobDTO>) => {
        Object.assign(job, change, { percent: null });
        setTimeout(() => jobs.delete(id), KEEP_MS).unref();
      };
      void run(id).then(
        (result) => finish({ status: 'done', result }),
        (e: unknown) => {
          if (!(e instanceof HttpError)) log.error(e);
          finish({ status: 'error', error: e instanceof HttpError ? e.message : 'No se pudo descomprimir el archivo' });
        },
      );
      return view(job);
    },

    running: (siteId: string) => running(siteId).map(view),

    async status(siteId: string, id: string): Promise<ExtractJobDTO> {
      const job = jobs.get(id);
      if (!job || job.siteId !== siteId) throw notFound('Extracción');
      if (job.status === 'running') {
        const p = await app.agent.call<{ phase: 'extracting' | 'installing'; percent: number | null } | null>('files.extractProgress', { job: id }).catch(() => null);
        if (p && job.status === 'running') Object.assign(job, p);
      }
      return view(job);
    },
  };
}
