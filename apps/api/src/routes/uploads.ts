import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { fileNameSchema, relPathSchema, UPLOAD_CHUNK_BYTES } from '@dogpanel/shared';
import { conflict, HttpError, notFound, parse } from '../lib/errors.js';
import { addDiskUsage, withAccountLock } from '../lib/accounts.js';
import { addReservation, assertRoom, discardUpload, dropReservation, syncSftpGuard, withDiskLock } from '../lib/storage.js';
import { audit } from '../lib/services.js';
import { actor, router, siteFor } from './helpers.js';

/**
 * Subida por fragmentos: el tamaño de un archivo no depende de ningún límite de PHP ni de
 * petición; solo de la cuota del plan y del disco. Ni la API ni el agente guardan en memoria
 * más que el fragmento en curso.
 */
interface Row {
  id: string;
  site_id: string;
  path: string;
  size: string | number;
  received: string | number;
  overwrite: boolean;
}

const startSchema = z.object({
  siteId: z.string().uuid(),
  path: relPathSchema,
  name: fileNameSchema,
  size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  overwrite: z.boolean().default(false),
  /** Distingue el archivo para poder reanudarlo (p. ej. fecha de modificación). */
  fingerprint: z.string().max(200).default(''),
});

const idSchema = z.object({ id: z.string().regex(/^[a-f0-9]{32}$/) });

export async function uploadRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: UPLOAD_CHUNK_BYTES }, (_req, body, done) => done(null, body));
  // Los fragmentos son muchas peticiones seguidas: límite propio, por encima del general.
  const chunkRate = { rateLimit: { max: 3000, timeWindow: '1 minute' } };

  /** La subida pertenece a quien la inició y este debe seguir teniendo acceso al sitio. */
  async function owned(req: FastifyRequest) {
    const { id } = parse(idSchema, req.params);
    const row = (await db.query<Row>("SELECT id, site_id, path, size, received, overwrite FROM disk_reservations WHERE id = $1 AND user_id = $2 AND kind = 'upload'", [id, req.user!.id])).rows[0];
    if (!row) throw notFound('Subida');
    const site = await siteFor(db, req, row.site_id);
    return { row, site, size: Number(row.size), received: Number(row.received) };
  }

  r.post('/files/uploads', 'files:write', async (req, reply) => {
    const b = parse(startSchema, req.body);
    const site = await siteFor(db, req, b.siteId);
    const target = b.path ? `${b.path}/${b.name}` : b.name;
    const out = await withDiskLock(async () => {
      const previous = (
        await db.query<Row>(
          `SELECT id, site_id, path, size, received, overwrite FROM disk_reservations
            WHERE kind = 'upload' AND site_id = $1 AND path = $2 AND size = $3 AND fingerprint = $4 AND user_id = $5 AND overwrite = $6`,
          [site.id, target, b.size, b.fingerprint, req.user!.id, b.overwrite],
        )
      ).rows[0];
      if (previous) return { id: previous.id, received: Number(previous.received) };
      if (!b.overwrite && (await app.agent.call<{ exists: boolean }>('files.probe', { slug: site.slug, path: target })).exists) {
        throw conflict('El archivo ya existe');
      }
      await assertRoom(app, site, target, b.size, { overwrite: b.overwrite });
      return { id: await addReservation(app, { site, kind: 'upload', path: target, size: b.size, userId: req.user!.id, overwrite: b.overwrite, fingerprint: b.fingerprint }), received: 0 };
    });
    await syncSftpGuard(app);
    return reply.status(201).send({ ...out, chunkSize: UPLOAD_CHUNK_BYTES });
  });

  r.get(
    '/files/uploads/:id',
    'files:write',
    async (req) => {
      const u = await owned(req);
      return { id: u.row.id, size: u.size, received: u.received };
    },
    chunkRate,
  );

  r.put(
    '/files/uploads/:id',
    'files:write',
    async (req) => {
      const { id } = parse(idSchema, req.params);
      // Un fragmento cada vez por subida.
      return withAccountLock(`upload:${id}`, async () => {
        const u = await owned(req);
        const { offset } = parse(z.object({ offset: z.coerce.number().int().min(0) }), req.query);
        const chunk = req.body;
        if (!Buffer.isBuffer(chunk)) throw new HttpError(415, 'BAD_CHUNK', 'El fragmento debe enviarse como application/octet-stream');
        if (offset !== u.received) throw new HttpError(409, 'OFFSET', 'La subida continúa en otra posición', { received: u.received });
        if (offset + chunk.length > u.size) throw new HttpError(422, 'VALIDATION', 'El fragmento supera el tamaño declarado');
        const done = offset + chunk.length === u.size;
        if (!done && chunk.length === 0) throw new HttpError(422, 'VALIDATION', 'Fragmento vacío');
        const expected = req.headers['x-chunk-sha256'];
        if (typeof expected === 'string' && createHash('sha256').update(chunk).digest('hex') !== expected.toLowerCase()) {
          throw new HttpError(422, 'CHECKSUM', 'El fragmento llegó dañado: se volverá a enviar');
        }
        const send = () =>
          app.agent.call(
            'files.write',
            { slug: u.site.slug, path: u.row.path, contentBase64: chunk.toString('base64'), overwrite: u.row.overwrite, part: { id, done, offset, total: u.size } },
            { actor: actor(req), timeoutMs: 600_000 },
          );
        if (!done) {
          await send();
          await db.query('UPDATE disk_reservations SET received = $2, updated_at = now() WHERE id = $1', [id, offset + chunk.length]);
          return { received: offset + chunk.length, done };
        }
        try {
          await withDiskLock(async () => {
            // Mientras subía pudo llenarse la cuenta por otra vía (SFTP, la aplicación).
            await assertRoom(app, u.site, u.row.path, chunk.length, { overwrite: u.row.overwrite, except: id });
            await send();
          });
        } catch (e) {
          if (e instanceof HttpError && ['QUOTA_EXCEEDED', 'NO_SPACE', 'EXISTS', 'INCOMPLETE'].includes(e.code)) await discardUpload(app, { id, path: u.row.path, slug: u.site.slug });
          throw e;
        }
        await dropReservation(app, id);
        if (u.site.account_id) await addDiskUsage(db, u.site.account_id, chunk.length);
        await syncSftpGuard(app);
        await audit(db, req, 'files.upload', `${u.site.slug}/${u.row.path}`, true, { size: u.size });
        return { received: u.size, done };
      });
    },
    chunkRate,
  );

  r.del('/files/uploads/:id', 'files:write', async (req) => {
    const u = await owned(req);
    await discardUpload(app, { id: u.row.id, path: u.row.path, slug: u.site.slug });
    await syncSftpGuard(app);
    return { ok: true };
  });
}
