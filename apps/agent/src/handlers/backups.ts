import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DB_IDENT_RE } from '@dogpanel/shared';
import { AgentError, chown, ensureDir, type Ctx } from '../context.js';
import { exists } from '../fsutil.js';
import { dumpCommand, restoreCommand } from './databases.js';
import { secureSiteLogs } from './sites.js';
import { importSql } from './dbtransfer.js';

/**
 * Backups: archivo tar.gz por backup con:
 *   manifest.json · files.tar.gz (carpeta del sitio) · db-<engine>-<nombre>.sql
 * Integridad: SHA-256 del archivo final (guardado en la BD del panel y en <id>.sha256).
 */

interface Manifest {
  version: 1;
  id: string;
  createdAt: string;
  slug: string | null;
  includeFiles: boolean;
  /** portable: volcado sin --create, restaurable con un usuario restringido. */
  databases: Array<{ engine: 'mariadb' | 'postgresql'; name: string; file: string; portable?: boolean }>;
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), h);
  return h.digest('hex');
}

function archivePath(ctx: Ctx, id: string): string {
  return path.join(ctx.config.backupDir, `${id}.tar.gz`);
}

export async function create(
  ctx: Ctx,
  p: { id: string; slug: string | null; databases: Array<{ engine: 'mariadb' | 'postgresql'; name: string }>; includeFiles: boolean },
) {
  await ensureDir(ctx.config.backupDir, 0o700);
  const work = path.join(ctx.config.backupDir, `.work-${p.id}`);
  await fs.rm(work, { recursive: true, force: true });
  await ensureDir(work, 0o700);
  const manifest: Manifest = { version: 1, id: p.id, createdAt: new Date().toISOString(), slug: p.slug, includeFiles: false, databases: [] };
  const warnings: string[] = [];
  try {
    if (p.slug && p.includeFiles) {
      const siteDir = ctx.siteDir(p.slug);
      if (!(await exists(siteDir))) throw new AgentError('SITE_NOT_FOUND', 'La carpeta del sitio no existe');
      await ctx.exec.run(
        'tar',
        // La carpeta puede llamarse como el dominio; dentro de la copia se sigue usando el slug.
        [
          '-czf', path.join(work, 'files.tar.gz'), '--exclude', `${path.basename(siteDir)}/tmp`,
          ...(path.basename(siteDir) === p.slug ? [] : [`--transform=s,^${path.basename(siteDir).replace(/\./g, '\\.')},${p.slug},S`]),
          '-C', path.dirname(siteDir), path.basename(siteDir),
        ],
        { timeoutMs: 6 * 3600_000 },
      );
      manifest.includeFiles = true;
    }
    for (const db of p.databases) {
      if (!DB_IDENT_RE.test(db.name)) throw new AgentError('BAD_IDENT', 'Nombre de BD inválido');
      const file = `db-${db.engine}-${db.name}.sql`;
      const cmd = dumpCommand(db.engine, db.name);
      const out = createWriteStream(path.join(work, file), { mode: 0o600 });
      const r = await ctx.exec.runToStream(cmd.bin, cmd.args, out, { mutating: true, timeoutMs: 6 * 3600_000 });
      if (r.dryRun) {
        warnings.push(`sandbox: volcado de ${db.engine}/${db.name} no ejecutado`);
        await fs.rm(path.join(work, file), { force: true });
        continue;
      }
      manifest.databases.push({ ...db, file, portable: true });
    }
    await fs.writeFile(path.join(work, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    const archive = archivePath(ctx, p.id);
    await ctx.exec.run('tar', ['-czf', archive, '-C', work, '.'], { timeoutMs: 6 * 3600_000 });
    await fs.chmod(archive, 0o600);
    const sha256 = await sha256File(archive);
    await fs.writeFile(`${archive}.sha256`, `${sha256}  ${path.basename(archive)}\n`, { mode: 0o600 });
    const st = await fs.stat(archive);
    return { filePath: archive, sizeBytes: st.size, sha256, databases: manifest.databases.map(({ engine, name }) => ({ engine, name })), warnings };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

export async function verify(ctx: Ctx, p: { id: string; sha256: string }) {
  const archive = archivePath(ctx, p.id);
  if (!(await exists(archive))) return { ok: false, reason: 'El archivo de backup no existe' };
  const actual = await sha256File(archive);
  if (actual !== p.sha256) return { ok: false, reason: 'La suma SHA-256 no coincide (archivo alterado o corrupto)', actual };
  const t = await ctx.exec.run('tar', ['-tzf', archive], { allowFailure: true, timeoutMs: 3600_000 });
  if (t.code !== 0) return { ok: false, reason: 'El archivo tar está dañado' };
  const entries = t.stdout.split('\n').filter(Boolean);
  if (!entries.some((e) => e.endsWith('manifest.json'))) return { ok: false, reason: 'Falta manifest.json' };
  return { ok: true, entries };
}

export async function restore(
  ctx: Ctx,
  p: { id: string; sha256: string; slug: string | null; restoreFiles: boolean; restoreDatabases: boolean; owners?: Record<string, string>; restricted?: boolean },
) {
  const v = await verify(ctx, { id: p.id, sha256: p.sha256 });
  if (!v.ok) throw new AgentError('BACKUP_INVALID', `Backup no válido: ${v.reason}`);
  const work = path.join(ctx.config.backupDir, `.restore-${p.id}`);
  await fs.rm(work, { recursive: true, force: true });
  await ensureDir(work, 0o700);
  const done: string[] = [];
  try {
    await ctx.exec.run('tar', ['-xzf', archivePath(ctx, p.id), '-C', work, '--no-same-owner'], { timeoutMs: 6 * 3600_000 });
    const manifest = JSON.parse(await fs.readFile(path.join(work, 'manifest.json'), 'utf8')) as Manifest;
    if (p.restoreFiles && manifest.includeFiles) {
      if (!manifest.slug || manifest.slug !== p.slug) throw new AgentError('SLUG_MISMATCH', 'El backup pertenece a otro sitio');
      await restoreSiteFiles(ctx, manifest.slug, path.join(work, 'files.tar.gz'));
      // logs/ sigue siendo de root; app.log y php-error.log vuelven al usuario del sitio.
      const present = await fs.readdir(path.join(ctx.siteDir(manifest.slug), 'logs')).catch(() => [] as string[]);
      await secureSiteLogs(ctx, manifest.slug, present.filter((n) => n === 'app.log' || n === 'php-error.log' || n === 'apache-error.log'));
      done.push('files');
    }
    if (p.restoreDatabases) {
      for (const db of manifest.databases) {
        if (!DB_IDENT_RE.test(db.name) || !/^db-(mariadb|postgresql)-[a-z0-9_]+\.sql$/.test(db.file)) continue;
        const file = path.join(work, db.file);
        const owner = p.owners?.[db.name] ?? null;
        if (db.engine === 'mariadb' || (db.portable && owner)) {
          // Con un usuario limitado a esa base: el contenido del volcado lo controló el cliente.
          if (!ctx.exec.isSandbox) await importSql(ctx, db.engine, db.name, file, owner);
        } else if (p.restricted) {
          throw new AgentError('RESTORE_DB', `La base ${db.name} no puede restaurarse sin un usuario con todos los permisos (o la copia es de una versión anterior): pida al administrador que la restaure`);
        } else {
          // PostgreSQL sin usuario propietario (bases del servidor) o copias antiguas (--create):
          // solo llegan aquí copias creadas por el propio panel con pg_dump.
          const cmd = restoreCommand(db.engine);
          const args = db.portable ? [...cmd.args.slice(0, -1), db.name] : cmd.args;
          await ctx.exec.run(cmd.bin, args, { stdin: await fs.readFile(file), mutating: true, timeoutMs: 6 * 3600_000 });
        }
        done.push(`db:${db.engine}/${db.name}`);
      }
    }
    return { restored: done, dryRun: ctx.exec.isSandbox };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

/**
 * Extrae los archivos del sitio. El contenido del backup lo controló el cliente, así que
 * en producción se extrae con su usuario: ni un enlace simbólico permite escribir fuera.
 * logs/ y acme/ son de root y no se restauran. GNU tar descarta "../" y "/" iniciales.
 */
async function restoreSiteFiles(ctx: Ctx, slug: string, tarball: string): Promise<void> {
  const dir = ctx.siteDir(slug);
  const args = ['-xzpf', '', '-C', dir, '--strip-components=1', ...['logs', 'acme', 'backups'].map((x) => `--exclude=${slug}/${x}`), slug];
  const opts = { timeoutMs: 6 * 3600_000 };
  if (ctx.config.mode !== 'production') {
    // En sandbox se ejecuta de verdad: sitesRoot ya está reubicado en el sandbox.
    args[1] = tarball;
    await ctx.exec.run('tar', args, opts);
    return;
  }
  const user = ctx.siteUser(slug);
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-restore-'));
  try {
    const copy = path.join(tmp, 'files.tar.gz');
    await fs.copyFile(tarball, copy);
    await chown(ctx, tmp, `root:${user}`);
    await chown(ctx, copy, `root:${user}`);
    await fs.chmod(tmp, 0o750);
    await fs.chmod(copy, 0o640);
    args[1] = copy;
    await ctx.exec.run('runuser', ['-u', user, '--', 'tar', ...args], { ...opts, mutating: true });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

export async function remove(ctx: Ctx, p: { id: string }) {
  const archive = archivePath(ctx, p.id);
  await fs.rm(archive, { force: true });
  await fs.rm(`${archive}.sha256`, { force: true });
  return { deleted: true };
}
