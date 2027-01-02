import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AgentError, chown, type Ctx } from './context.js';
import { exists } from './fsutil.js';
import { hasBinary } from './exec.js';
import { asSite } from './sitefs-run.js';

/**
 * La raíz de cada sitio es de root (requisito del chroot SFTP), así que el usuario del sitio no
 * puede crear ni quitar nada ahí. Las carpetas de primer nivel se crean aquí, y solo cuando
 * algo las necesita.
 */

/** Carpetas del sistema: el cliente no las crea ni las elimina a mano. */
const RESERVED = new Set(['logs', 'tmp', 'acme', 'backups', 'process']);
/** Carpetas publicadas o de trabajo que no se pueden eliminar. */
const PERMANENT = new Set([...RESERVED, 'public', 'public_html']);

async function relabel(ctx: Ctx, dir: string): Promise<void> {
  if (hasBinary('restorecon')) await ctx.exec.run('restorecon', ['-R', dir], { mutating: true, allowFailure: true });
}

/** Crea, si falta, una carpeta de primer nivel propiedad del usuario del sitio. */
export async function ensureSiteFolder(ctx: Ctx, slug: string, name: string, mode: number): Promise<string> {
  const root = ctx.siteDir(slug);
  if (!(await exists(root))) throw new AgentError('SITE_NOT_FOUND', 'El sitio no existe');
  const dir = path.join(root, name);
  if (!(await exists(dir))) {
    const user = ctx.siteUser(slug);
    await fs.mkdir(dir, { mode });
    await fs.chmod(dir, mode);
    await chown(ctx, dir, `${user}:${user}`);
    await relabel(ctx, dir);
  }
  return dir;
}

export async function createTopFolder(ctx: Ctx, slug: string, name: string): Promise<{ created: true }> {
  if (RESERVED.has(name) || name === '.' || name === '..') throw new AgentError('PROTECTED', `El nombre ${name} está reservado`);
  if (await exists(path.join(ctx.siteDir(slug), name))) throw new AgentError('EXISTS', 'Ya existe');
  await ensureSiteFolder(ctx, slug, name, 0o2750);
  return { created: true };
}

export async function removeTopFolder(ctx: Ctx, slug: string, name: string): Promise<{ deleted: true }> {
  if (PERMANENT.has(name) || name === '.' || name === '..') throw new AgentError('PROTECTED', 'No se puede modificar una carpeta estructural del sitio');
  const dir = path.join(ctx.siteDir(slug), name);
  const st = await fs.lstat(dir).catch(() => null);
  if (!st?.isDirectory()) throw new AgentError('NOT_FOUND', 'No encontrado');
  // El contenido lo borra el usuario del sitio; root solo quita la carpeta ya vacía.
  await asSite(ctx, slug, { op: 'purge', path: name, keep: [] });
  await fs.rmdir(dir);
  return { deleted: true };
}

/** Renombrar una carpeta de primer nivel: la raíz del sitio es de root, así que lo hace el agente. */
export async function renameTopFolder(ctx: Ctx, slug: string, name: string, newName: string): Promise<{ renamed: true }> {
  if (PERMANENT.has(name) || name === '.' || name === '..') throw new AgentError('PROTECTED', 'No se puede modificar una carpeta estructural del sitio');
  if (RESERVED.has(newName) || newName === '.' || newName === '..' || newName.includes('/')) throw new AgentError('PROTECTED', `El nombre ${newName} está reservado`);
  const root = ctx.siteDir(slug);
  const st = await fs.lstat(path.join(root, name)).catch(() => null);
  if (!st?.isDirectory()) throw new AgentError('NOT_FOUND', 'No encontrado');
  if (await exists(path.join(root, newName))) throw new AgentError('EXISTS', 'Ya existe');
  await fs.rename(path.join(root, name), path.join(root, newName));
  await relabel(ctx, path.join(root, newName));
  return { renamed: true };
}
