import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { DB_IDENT_RE } from '@dogpanel/shared';
import { AgentError, chown, ensureDir, type Ctx } from '../context.js';
import { exists } from '../fsutil.js';
import { dumpCommand, restoreCommand } from './databases.js';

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
  databases: Array<{ engine: 'mariadb' | 'postgresql'; name: string; file: string }>;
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
        ['-czf', path.join(work, 'files.tar.gz'), '--exclude', `${p.slug}/tmp`, '-C', ctx.config.sitesRoot, p.slug],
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
      manifest.databases.push({ ...db, file });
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
  p: { id: string; sha256: string; slug: string | null; restoreFiles: boolean; restoreDatabases: boolean },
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
      // GNU tar elimina "../" y "/" iniciales de los miembros.
      // En sandbox se ejecuta de verdad: sitesRoot ya está reubicado en el sandbox.
      await ctx.exec.run('tar', ['-xzf', path.join(work, 'files.tar.gz'), '-C', ctx.config.sitesRoot], { timeoutMs: 6 * 3600_000 });
      const u = ctx.siteUser(manifest.slug);
      for (const sub of ['public', 'app', 'logs', 'tmp']) {
        const d = path.join(ctx.siteDir(manifest.slug), sub);
        if (await exists(d)) await chown(ctx, d, `${u}:${u}`, true);
      }
      done.push('files');
    }
    if (p.restoreDatabases) {
      for (const db of manifest.databases) {
        if (!DB_IDENT_RE.test(db.name) || !/^db-(mariadb|postgresql)-[a-z0-9_]+\.sql$/.test(db.file)) continue;
        const cmd = restoreCommand(db.engine);
        const sql = await fs.readFile(path.join(work, db.file));
        await ctx.exec.run(cmd.bin, cmd.args, { stdin: sql, mutating: true, timeoutMs: 6 * 3600_000 });
        done.push(`db:${db.engine}/${db.name}`);
      }
    }
    return { restored: done, dryRun: ctx.exec.isSandbox };
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

export async function remove(ctx: Ctx, p: { id: string }) {
  const archive = archivePath(ctx, p.id);
  await fs.rm(archive, { force: true });
  await fs.rm(`${archive}.sha256`, { force: true });
  return { deleted: true };
}
