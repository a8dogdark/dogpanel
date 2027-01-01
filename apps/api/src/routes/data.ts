import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { dbIdentSchema, fileModeSchema, fileNameSchema, relPathSchema, servicePasswordSchema, type DatabaseDTO, type DbUserDTO, type FileEntry } from '@dogpanel/shared';
import { badRequest, conflict, HttpError, notFound, parse } from '../lib/errors.js';
import { randomServicePassword } from '../lib/password.js';
import { audit, iso, runTask } from '../lib/services.js';
import { requireFeature } from '../lib/hosting.js';
import { accountPrefix, addDiskUsage, enforceLimit, ensureDiskAvailable, withAccountLock, refreshDisk } from '../lib/accounts.js';
import { assertRoom, withDiskLock, withReservation, type StorageSite } from '../lib/storage.js';
import { createExtractJobs, type ExtractOutput } from '../lib/extract-jobs.js';
import { actor, ensureOwned, router, scopeOf, siteFor, uuidParam } from './helpers.js';

/** Tamaño máximo que abre y guarda el editor (no afecta a subidas ni descargas). */
const EDIT_MAX_BYTES = 2 * 1024 * 1024;

function decodeUtf8(buf: Buffer): string | null {
  try {
    // ignoreBOM: la marca inicial se conserva al volver a guardar.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return null;
  }
}

/** Los archivos viajan al agente y desde él por tramos: la memoria de la API no crece con su tamaño. */
const FILE_CHUNK = 2 * 1024 * 1024;

const engineSchema = z.enum(['mariadb', 'postgresql']);

export async function dataRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  // ───────────── Bases de datos ─────────────

  r.get('/databases/status', 'databases:read', async () => app.agent.call('db.status', {}));

  r.get('/databases', 'databases:read', async (req): Promise<DatabaseDTO[]> => {
    const scope = scopeOf(req);
    const dbs = await db.query<{ id: string; engine: DatabaseDTO['engine']; name: string; site_id: string | null; created_at: Date }>(
      'SELECT id, engine, name, site_id, created_at FROM databases WHERE ($1::uuid IS NULL OR account_id = $1) ORDER BY engine, name',
      [scope],
    );
    const grants = await db.query<{ database_id: string; user_id: string; username: string; privileges: 'all' | 'readonly' }>(
      `SELECT g.database_id, g.user_id, u.username, g.privileges FROM database_grants g
         JOIN database_users u ON u.id = g.user_id JOIN databases d ON d.id = g.database_id
        WHERE ($1::uuid IS NULL OR d.account_id = $1)`,
      [scope],
    );
    return dbs.rows.map((d) => ({
      id: d.id,
      engine: d.engine,
      name: d.name,
      siteId: d.site_id,
      createdAt: iso(d.created_at)!,
      grants: grants.rows.filter((g) => g.database_id === d.id).map((g) => ({ userId: g.user_id, username: g.username, privileges: g.privileges })),
    }));
  });

  r.post('/databases', 'databases:write', async (req, reply) => {
    const b = parse(z.object({ engine: engineSchema, name: z.string(), siteId: z.string().uuid().nullable().optional() }), req.body);
    const scope = scopeOf(req);
    const site = b.siteId ? await siteFor(db, req, b.siteId) : null;
    let name = b.name;
    let accountId: string | null = site?.account_id ?? null;
    if (scope) {
      // Como cPanel: el nombre real es <prefijo>_<nombre>, así nunca colisiona con otra cuenta.
      if (!/^[a-z0-9_]{1,23}$/.test(b.name)) throw badRequest('Nombre inválido: use minúsculas, números y _ (máx. 23 caracteres)');
      name = `${await accountPrefix(db, scope)}_${b.name}`;
      accountId = scope;
    }
    parse(dbIdentSchema, name);
    await withAccountLock(scope, async () => {
      if (scope) await requireFeature(db, scope, 'databases');
      if (scope) await enforceLimit(db, scope, 'databases');
      const exists = await db.query('SELECT 1 FROM databases WHERE engine = $1 AND name = $2', [b.engine, name]);
      if (exists.rows.length) throw conflict('La base de datos ya existe');
      await app.agent.call('db.create', { engine: b.engine, name }, { actor: actor(req) });
      await db.query('INSERT INTO databases (engine, name, site_id, account_id) VALUES ($1,$2,$3,$4)', [b.engine, name, b.siteId ?? null, accountId]);
    });
    await audit(db, req, 'databases.create', `${b.engine}/${name}`);
    return reply.status(201).send({ ok: true });
  });

  r.del('/databases/:id', 'databases:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ confirm: z.string() }), req.body ?? {});
    const d = (await db.query<{ engine: 'mariadb' | 'postgresql'; name: string; account_id: string | null }>('SELECT engine, name, account_id FROM databases WHERE id = $1', [id])).rows[0];
    if (!d) throw notFound('Base de datos');
    ensureOwned(req, d.account_id, 'Base de datos');
    if (b.confirm !== d.name) throw badRequest('Escriba el nombre exacto de la base de datos para confirmar');
    await app.agent.call('db.drop', { engine: d.engine, name: d.name }, { actor: actor(req), timeoutMs: 120_000 });
    await db.query('DELETE FROM databases WHERE id = $1', [id]);
    await audit(db, req, 'databases.drop', `${d.engine}/${d.name}`);
    return { ok: true };
  });

  /** Base del solicitante, el sitio donde dejar/leer el volcado y el usuario dueño (PostgreSQL). */
  async function transferContext(req: FastifyRequest, id: string, siteId: string) {
    const d = (await db.query<{ engine: 'mariadb' | 'postgresql'; name: string; account_id: string | null }>('SELECT engine, name, account_id FROM databases WHERE id = $1', [id])).rows[0];
    if (!d) throw notFound('Base de datos');
    ensureOwned(req, d.account_id, 'Base de datos');
    const site = await siteFor(db, req, siteId);
    // El volcado queda al alcance de quien administra ese sitio: deben ser de la misma cuenta.
    if (site.account_id !== d.account_id) throw badRequest('El sitio y la base de datos deben ser de la misma cuenta');
    const owner = (
      await db.query<{ username: string }>(
        "SELECT u.username FROM database_grants g JOIN database_users u ON u.id = g.user_id WHERE g.database_id = $1 AND g.privileges = 'all' ORDER BY u.username LIMIT 1",
        [id],
      )
    ).rows[0]?.username;
    return { d, site, owner: owner ?? null };
  }

  r.post('/databases/:id/export', 'databases:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ siteId: z.string().uuid() }), req.body);
    const { d, site } = await transferContext(req, id, b.siteId);
    await quotaGuard(req);
    await audit(db, req, 'databases.export', `${d.engine}/${d.name}`);
    const taskId = await runTask(db, { type: 'db.export', title: `Exportar ${d.name}`, createdBy: actor(req) }, () =>
      app.agent.call('db.export', { engine: d.engine, name: d.name, slug: site.slug }, { timeoutMs: 3_620_000, actor: actor(req) }),
    );
    return { taskId };
  });

  r.post('/databases/:id/import', 'databases:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ siteId: z.string().uuid(), path: relPathSchema }), req.body);
    const { d, site, owner } = await transferContext(req, id, b.siteId);
    if (d.engine === 'postgresql' && !owner) throw badRequest('Asigne primero a la base un usuario con todos los permisos');
    await quotaGuard(req);
    await audit(db, req, 'databases.import', `${d.engine}/${d.name}`, true, { path: b.path });
    const taskId = await runTask(db, { type: 'db.import', title: `Importar en ${d.name}`, createdBy: actor(req) }, () =>
      app.agent.call('db.import', { engine: d.engine, name: d.name, slug: site.slug, path: b.path, owner }, { timeoutMs: 5_600_000, actor: actor(req) }),
    );
    return { taskId };
  });

  r.get('/databases/users', 'databases:read', async (req): Promise<DbUserDTO[]> => {
    const res = await db.query<{ id: string; engine: DbUserDTO['engine']; username: string; created_at: Date }>(
      'SELECT id, engine, username, created_at FROM database_users WHERE ($1::uuid IS NULL OR account_id = $1) ORDER BY engine, username',
      [scopeOf(req)],
    );
    return res.rows.map((u) => ({ id: u.id, engine: u.engine, username: u.username, createdAt: iso(u.created_at)! }));
  });

  r.post('/databases/users', 'databases:write', async (req, reply) => {
    const b = parse(
      z.object({ engine: engineSchema, username: z.string(), password: servicePasswordSchema.optional(), generate: z.boolean().default(false) }),
      req.body,
    );
    const scope = scopeOf(req);
    let username = b.username;
    if (scope) {
      if (!/^[a-z0-9_]{1,23}$/.test(b.username)) throw badRequest('Usuario inválido: use minúsculas, números y _ (máx. 23 caracteres)');
      username = `${await accountPrefix(db, scope)}_${b.username}`;
    }
    parse(dbIdentSchema, username);
    const password = b.password ?? (b.generate ? randomServicePassword() : null);
    if (!password) throw badRequest('Indique una contraseña o solicite generarla');
    const exists = await db.query('SELECT 1 FROM database_users WHERE engine = $1 AND username = $2', [b.engine, username]);
    if (exists.rows.length) throw conflict('El usuario ya existe');
    await app.agent.call('db.userCreate', { engine: b.engine, username, password }, { actor: actor(req) });
    await db.query('INSERT INTO database_users (engine, username, account_id) VALUES ($1,$2,$3)', [b.engine, username, scope]);
    await audit(db, req, 'databases.user_create', `${b.engine}/${username}`);
    // La contraseña generada se muestra UNA sola vez y no se guarda en el panel.
    return reply.status(201).send({ ok: true, generatedPassword: b.password ? null : password, username });
  });

  r.post('/databases/users/:id/password', 'databases:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ password: servicePasswordSchema.optional(), generate: z.boolean().default(false) }), req.body ?? {});
    const u = (await db.query<{ engine: 'mariadb' | 'postgresql'; username: string; account_id: string | null }>('SELECT engine, username, account_id FROM database_users WHERE id = $1', [id])).rows[0];
    if (!u) throw notFound('Usuario');
    ensureOwned(req, u.account_id, 'Usuario');
    const password = b.password ?? (b.generate ? randomServicePassword() : null);
    if (!password) throw badRequest('Indique una contraseña o solicite generarla');
    await app.agent.call('db.userPassword', { engine: u.engine, username: u.username, password }, { actor: actor(req) });
    await audit(db, req, 'databases.user_password', `${u.engine}/${u.username}`);
    return { ok: true, generatedPassword: b.password ? null : password };
  });

  r.del('/databases/users/:id', 'databases:write', async (req) => {
    const id = uuidParam(req);
    const u = (await db.query<{ engine: 'mariadb' | 'postgresql'; username: string; account_id: string | null }>('SELECT engine, username, account_id FROM database_users WHERE id = $1', [id])).rows[0];
    if (!u) throw notFound('Usuario');
    ensureOwned(req, u.account_id, 'Usuario');
    await app.agent.call('db.userDrop', { engine: u.engine, username: u.username }, { actor: actor(req) });
    await db.query('DELETE FROM database_users WHERE id = $1', [id]);
    await audit(db, req, 'databases.user_drop', `${u.engine}/${u.username}`);
    return { ok: true };
  });

  r.post('/databases/:id/grants', 'databases:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ userId: z.string().uuid(), privileges: z.enum(['all', 'readonly']) }), req.body);
    const d = (await db.query<{ engine: string; name: string; account_id: string | null }>('SELECT engine, name, account_id FROM databases WHERE id = $1', [id])).rows[0];
    const u = (await db.query<{ engine: string; username: string; account_id: string | null }>('SELECT engine, username, account_id FROM database_users WHERE id = $1', [b.userId])).rows[0];
    if (!d || !u) throw notFound();
    ensureOwned(req, d.account_id, 'Base de datos');
    ensureOwned(req, u.account_id, 'Usuario');
    if (d.engine !== u.engine) throw badRequest('El usuario y la base de datos deben ser del mismo motor');
    await app.agent.call('db.grant', { engine: d.engine as 'mariadb', database: d.name, username: u.username, privileges: b.privileges }, { actor: actor(req) });
    await db.query(
      'INSERT INTO database_grants (database_id, user_id, privileges) VALUES ($1,$2,$3) ON CONFLICT (database_id, user_id) DO UPDATE SET privileges = EXCLUDED.privileges',
      [id, b.userId, b.privileges],
    );
    await audit(db, req, 'databases.grant', `${d.engine}/${d.name}`, true, { user: u.username, privileges: b.privileges });
    return { ok: true };
  });

  r.del('/databases/:id/grants/:userId', 'databases:write', async (req) => {
    const id = uuidParam(req);
    const userId = uuidParam(req, 'userId');
    const d = (await db.query<{ engine: string; name: string; account_id: string | null }>('SELECT engine, name, account_id FROM databases WHERE id = $1', [id])).rows[0];
    const u = (await db.query<{ username: string; account_id: string | null }>('SELECT username, account_id FROM database_users WHERE id = $1', [userId])).rows[0];
    if (!d || !u) throw notFound();
    ensureOwned(req, d.account_id, 'Base de datos');
    ensureOwned(req, u.account_id, 'Usuario');
    await app.agent.call('db.revoke', { engine: d.engine as 'mariadb', database: d.name, username: u.username }, { actor: actor(req) });
    await db.query('DELETE FROM database_grants WHERE database_id = $1 AND user_id = $2', [id, userId]);
    await audit(db, req, 'databases.revoke', `${d.engine}/${d.name}`, true, { user: u.username });
    return { ok: true };
  });

  /** Importar y exportar bases: se rechaza con la cuota ya superada. */
  async function quotaGuard(req: FastifyRequest): Promise<void> {
    const scope = scopeOf(req);
    if (scope) await ensureDiskAvailable(app, scope);
  }

  // ───────────── Administrador de archivos ─────────────

  const fileQuery = z.object({ siteId: z.string().uuid(), path: relPathSchema });

  /** Slug del sitio; un cliente solo puede operar sobre los archivos de sus propios sitios. */
  async function slugFor(req: FastifyRequest, siteId: string): Promise<string> {
    return (await siteFor(db, req, siteId)).slug;
  }

  r.get('/files/limits', 'files:read', async () => ({ maxUploadMb: app.cfg.maxUploadMb }));

  r.get('/files/list', 'files:read', async (req) => {
    const q = parse(fileQuery, req.query);
    return app.agent.call<{ path: string; entries: FileEntry[] }>('files.list', { slug: await slugFor(req, q.siteId), path: q.path });
  });

  r.get('/files/read', 'files:read', async (req) => {
    const q = parse(fileQuery, req.query);
    const out = await app.agent.call<{ name: string; size: number; contentBase64: string }>('files.read', {
      slug: await slugFor(req, q.siteId),
      path: q.path,
      maxBytes: EDIT_MAX_BYTES,
    });
    const buf = Buffer.from(out.contentBase64, 'base64');
    // Solo texto UTF-8: abrir otra cosa y guardarla la dañaría.
    const content = buf.includes(0) ? null : decodeUtf8(buf);
    if (content === null) throw new HttpError(415, 'BINARY', 'El archivo es binario o no está en UTF-8; descárguelo en su lugar');
    return { name: out.name, size: out.size, content, hash: createHash('sha256').update(buf).digest('hex') };
  });

  r.get('/files/download', 'files:read', async (req, reply) => {
    const q = parse(fileQuery, req.query);
    const slug = await slugFor(req, q.siteId);
    const read = (offset: number) =>
      app.agent.call<{ name: string; size: number; contentBase64: string }>('files.read', {
        slug,
        path: q.path,
        // Se lee por tramos: descargar no tiene tope.
        maxBytes: Number.MAX_SAFE_INTEGER,
        offset,
        length: FILE_CHUNK,
      });
    const first = await read(0);
    await audit(db, req, 'files.download', q.path);
    const safeName = first.name.replace(/[^A-Za-z0-9._-]/g, '_');
    void reply
      .header('content-type', 'application/octet-stream')
      .header('content-length', first.size)
      .header('content-disposition', `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(first.name)}`)
      .header('x-content-type-options', 'nosniff');
    async function* chunks() {
      let buf = Buffer.from(first.contentBase64, 'base64');
      for (let offset = 0; ; ) {
        yield buf;
        offset += buf.length;
        if (offset >= first.size || !buf.length) return;
        buf = Buffer.from((await read(offset)).contentBase64, 'base64');
      }
    }
    return reply.send(Readable.from(chunks(), { objectMode: false }));
  });

  r.put('/files/write', 'files:write', async (req) => {
    const b = parse(fileQuery.extend({ content: z.string().max(EDIT_MAX_BYTES), baseHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }), req.body);
    const site = await siteFor(db, req, b.siteId);
    const { slug } = site;
    const bytes = Buffer.from(b.content, 'utf8');
    if (bytes.length > EDIT_MAX_BYTES) throw new HttpError(413, 'TOO_LARGE', 'El editor guarda archivos de hasta 2 MB');
    const saved = await withDiskLock(async () => {
      const current = await app.agent.call<{ size: number }>('files.probe', { slug, path: b.path });
      // Guardar algo igual o más pequeño siempre se permite, también con la cuota llena.
      if (bytes.length > current.size) await assertRoom(app, site, b.path, bytes.length - current.size);
      const out = await app.agent.call<{ hash: string }>('files.save', { slug, path: b.path, contentBase64: bytes.toString('base64'), baseHash: b.baseHash }, { actor: actor(req) });
      if (site.account_id) await addDiskUsage(db, site.account_id, bytes.length - current.size);
      return out;
    });
    await audit(db, req, 'files.write', `${slug}/${b.path}`);
    return { ok: true, hash: saved.hash };
  });

  /** Archivo nuevo y vacío; nunca pisa uno existente. */
  r.post('/files/new', 'files:write', async (req, reply) => {
    const b = parse(fileQuery.extend({ name: fileNameSchema }), req.body);
    if (!b.path) throw badRequest('En la raíz no se pueden crear archivos: abra public_html u otra carpeta');
    if (b.name.startsWith('.dp-')) throw badRequest('Ese nombre está reservado por el sistema');
    const top = b.path.split('/')[0]!;
    if (['acme', 'backups', 'process'].includes(top)) throw badRequest('Es una carpeta interna del sistema');
    const site = await siteFor(db, req, b.siteId);
    const target = `${b.path}/${b.name}`;
    await withDiskLock(async () => {
      if ((await app.agent.call<{ exists: boolean }>('files.probe', { slug: site.slug, path: target })).exists) throw conflict('Ya existe un archivo o carpeta con ese nombre');
      await assertRoom(app, site, target, 0);
      await app.agent.call('files.write', { slug: site.slug, path: target, contentBase64: '', overwrite: false }, { actor: actor(req) });
    });
    await audit(db, req, 'files.create', `${site.slug}/${target}`);
    return reply.status(201).send({ ok: true, path: target });
  });

  r.post('/files/upload', 'files:write', async (req, reply) => {
    const file = await req.file();
    if (!file) throw badRequest('No se recibió ningún archivo');
    const fields = Object.fromEntries(
      Object.entries(file.fields).map(([k, v]) => [k, v && typeof v === 'object' && 'value' in v ? (v as { value: unknown }).value : undefined]),
    );
    const q = parse(fileQuery.extend({ overwrite: z.enum(['true', 'false']).default('false') }), fields);
    const name = parse(fileNameSchema, file.filename);
    const site = await siteFor(db, req, q.siteId);
    const { slug } = site;
    const target = q.path ? `${q.path}/${name}` : name;
    const overwrite = q.overwrite === 'true';
    // El cuerpo incluye la envoltura multipart: es una cota superior del archivo.
    const declared = Math.max(0, Number(req.headers['content-length'] ?? 0) - 300);
    const size = await withReservation(app, { site, kind: 'upload', path: target, size: declared, userId: req.user!.id, overwrite }, async (id) => {
      const send = (chunk: Buffer, done: boolean, abort?: boolean) =>
        app.agent.call('files.write', { slug, path: target, contentBase64: chunk.toString('base64'), overwrite, part: { id, done, abort } }, { actor: actor(req), timeoutMs: 120_000 });
      let pending: Buffer[] = [];
      let held = 0;
      let total = 0;
      try {
        for await (const piece of file.file as AsyncIterable<Buffer>) {
          pending.push(piece);
          held += piece.length;
          total += piece.length;
          if (held >= FILE_CHUNK) {
            await send(Buffer.concat(pending), false);
            pending = [];
            held = 0;
          }
        }
        if (file.file.truncated) throw new HttpError(413, 'TOO_LARGE', 'El archivo supera el tamaño máximo de una sola petición: use la subida por fragmentos');
        await send(Buffer.concat(pending), true);
      } catch (e) {
        await send(Buffer.alloc(0), false, true).catch(() => undefined);
        throw e;
      }
      return total;
    });
    if (site.account_id) await addDiskUsage(db, site.account_id, size);
    await audit(db, req, 'files.upload', `${slug}/${target}`, true, { size });
    return reply.status(201).send({ ok: true, size });
  });

  r.post('/files/mkdir', 'files:write', async (req) => {
    const b = parse(fileQuery, req.body);
    const slug = await slugFor(req, b.siteId);
    await app.agent.call('files.mkdir', { slug, path: b.path }, { actor: actor(req) });
    await audit(db, req, 'files.mkdir', `${slug}/${b.path}`);
    return { ok: true };
  });

  r.post('/files/rename', 'files:write', async (req) => {
    const b = parse(fileQuery.extend({ newName: fileNameSchema }), req.body);
    const slug = await slugFor(req, b.siteId);
    await app.agent.call('files.rename', { slug, path: b.path, newName: b.newName }, { actor: actor(req) });
    await audit(db, req, 'files.rename', `${slug}/${b.path}`, true, { newName: b.newName });
    return { ok: true };
  });

  r.post('/files/delete', 'files:write', async (req) => {
    const b = parse(fileQuery, req.body);
    if (!b.path) throw badRequest('Ruta requerida');
    const slug = await slugFor(req, b.siteId);
    await app.agent.call('files.delete', { slug, path: b.path }, { actor: actor(req) });
    await audit(db, req, 'files.delete', `${slug}/${b.path}`);
    return { ok: true };
  });

  for (const action of ['copy', 'move'] as const) {
    r.post(`/files/${action}`, 'files:write', async (req) => {
      const b = parse(fileQuery.extend({ dest: relPathSchema }), req.body);
      if (!b.path || !b.dest) throw badRequest('Indique el origen y el destino');
      const site = await siteFor(db, req, b.siteId);
      const { slug } = site;
      const run = () => app.agent.call(`files.${action}`, { slug, path: b.path, dest: b.dest }, { actor: actor(req), timeoutMs: 6 * 3600_000 });
      if (action === 'move') await run();
      else {
        const { bytes } = await app.agent.call<{ bytes: number }>('files.measure', { slug, path: b.path }, { timeoutMs: 600_000 });
        await withReservation(app, { site, kind: 'copy', path: b.dest, size: bytes, userId: req.user!.id }, run);
        if (site.account_id) await refreshDisk(app, site.account_id, { force: true });
      }
      await audit(db, req, `files.${action}`, `${slug}/${b.path}`, true, { dest: b.dest });
      return { ok: true };
    });
  }

  /** Mide, aparta espacio y extrae. `step` informa de en qué punto va. */
  async function runExtract(req: FastifyRequest, site: StorageSite, path: string, overwrite: boolean, userId: string, job?: string) {
    const { slug } = site;
    // Antes de escribir nada: lo que ocupará el contenido, no el archivo comprimido.
    const { bytes } = await app.agent.call<{ bytes: number }>('files.measure', { slug, path, archive: true }, { timeoutMs: 600_000 });
    const out = await withReservation(app, { site, kind: 'extract', path, size: bytes, userId }, () =>
      app.agent.call<ExtractOutput>(
        'files.extract',
        // El agente no escribe más que lo reservado.
        { slug, path, overwrite, maxBytes: bytes, job },
        { actor: actor(req), timeoutMs: 6 * 3600_000 },
      ),
    );
    if (site.account_id) await refreshDisk(app, site.account_id, { force: true });
    await audit(db, req, 'files.extract', `${slug}/${path}`, true, { overwrite, added: out.added, skipped: out.skippedCount });
    return out;
  }

  const jobs = createExtractJobs(app);

  r.post('/files/extract', 'files:write', async (req, reply) => {
    const b = parse(fileQuery.extend({ overwrite: z.boolean().default(false), background: z.boolean().default(false) }), req.body);
    const site = await siteFor(db, req, b.siteId);
    const userId = req.user!.id;
    if (!b.background) return { ok: true, ...(await runExtract(req, site, b.path, b.overwrite, userId)) };
    const job = jobs.start(site.id, b.path, (id) => runExtract(req, site, b.path, b.overwrite, userId, id), req.log);
    return reply.status(202).send(job);
  });

  r.get('/files/extract', 'files:write', async (req) => {
    const q = parse(z.object({ siteId: z.string().uuid() }), req.query);
    return jobs.running((await siteFor(db, req, q.siteId)).id);
  });

  r.get(
    '/files/extract/:id',
    'files:write',
    async (req) => {
      const { id } = parse(z.object({ id: z.string().regex(/^[a-f0-9]{32}$/) }), req.params);
      const { siteId } = parse(z.object({ siteId: z.string().uuid() }), req.query);
      return jobs.status((await siteFor(db, req, siteId)).id, id);
    },
    // Se consulta cada segundo mientras dura.
    { rateLimit: { max: 1200, timeWindow: '1 minute' } },
  );

  /** Devuelve una carpeta a los permisos recomendados (dueño escribe, el servidor web solo lee). */
  r.post('/files/fix-permissions', 'files:write', async (req) => {
    const b = parse(fileQuery, req.body);
    const slug = await slugFor(req, b.siteId);
    const out = await app.agent.call<{ changed: number }>('files.fixPermissions', { slug, path: b.path }, { actor: actor(req), timeoutMs: 620_000 });
    await audit(db, req, 'files.fix_permissions', `${slug}/${b.path}`, true, out);
    return out;
  });

  r.post('/files/chmod', 'files:write', async (req) => {
    const b = parse(fileQuery.extend({ mode: fileModeSchema }), req.body);
    const slug = await slugFor(req, b.siteId);
    await app.agent.call('files.chmod', { slug, path: b.path, mode: b.mode }, { actor: actor(req) });
    await audit(db, req, 'files.chmod', `${slug}/${b.path}`, true, { mode: b.mode });
    return { ok: true };
  });
}
