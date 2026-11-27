import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import type { FileEntry } from '@dogpanel/shared';
import { AgentError, chown, type Ctx } from '../context.js';
import { exists, PathError, resolveInside } from '../fsutil.js';

/**
 * Administrador de archivos confinado a la carpeta de cada sitio.
 * Todas las rutas pasan por resolveInside() (anti path traversal y symlinks)
 * y los archivos creados se asignan al usuario del sitio.
 */

const PROTECTED_TOP = new Set(['', 'public', 'app', 'logs', 'tmp', 'acme', 'backups']);

let uidCache: Map<number, string> | null = null;
async function uidName(uid: number): Promise<string> {
  if (!uidCache) {
    uidCache = new Map();
    const txt = await fs.readFile('/etc/passwd', 'utf8').catch(() => '');
    for (const l of txt.split('\n')) {
      const [name, , id] = l.split(':');
      if (name && id) uidCache.set(Number(id), name);
    }
    setTimeout(() => (uidCache = null), 60_000).unref();
  }
  return uidCache.get(uid) ?? String(uid);
}

async function root(ctx: Ctx, slug: string): Promise<string> {
  const dir = ctx.siteDir(slug);
  if (!(await exists(dir))) throw new AgentError('SITE_NOT_FOUND', 'La carpeta del sitio no existe');
  return dir;
}

async function target(ctx: Ctx, slug: string, rel: string): Promise<{ root: string; abs: string }> {
  const r = await root(ctx, slug);
  try {
    return { root: r, abs: await resolveInside(r, rel) };
  } catch (e) {
    if (e instanceof PathError) throw new AgentError('PATH_FORBIDDEN', e.message);
    throw e;
  }
}

function modeStr(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(3, '0');
}

export async function list(ctx: Ctx, p: { slug: string; path: string }) {
  const { abs } = await target(ctx, p.slug, p.path);
  const st = await fs.stat(abs).catch(() => null);
  if (!st?.isDirectory()) throw new AgentError('NOT_DIR', 'No es un directorio');
  const names = await fs.readdir(abs);
  const entries: FileEntry[] = [];
  for (const name of names.slice(0, 5000)) {
    const s = await fs.lstat(path.join(abs, name)).catch(() => null);
    if (!s) continue;
    entries.push({
      name,
      type: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : s.isSymbolicLink() ? 'symlink' : 'other',
      size: s.size,
      mode: modeStr(s.mode),
      mtime: s.mtimeMs,
      owner: await uidName(s.uid),
    });
  }
  entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
  return { path: p.path, entries, truncated: names.length > 5000 };
}

export async function read(ctx: Ctx, p: { slug: string; path: string; maxBytes: number }) {
  const { abs } = await target(ctx, p.slug, p.path);
  const fh = await fs.open(abs, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => {
    throw new AgentError('NOT_FOUND', 'Archivo no encontrado');
  });
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new AgentError('NOT_FILE', 'No es un archivo regular');
    if (st.size > p.maxBytes) throw new AgentError('TOO_LARGE', `El archivo supera el límite (${p.maxBytes} bytes)`);
    const buf = await fh.readFile();
    return { name: path.basename(abs), size: st.size, contentBase64: buf.toString('base64') };
  } finally {
    await fh.close();
  }
}

export async function write(ctx: Ctx, p: { slug: string; path: string; contentBase64: string; overwrite: boolean }) {
  const { abs, root: r } = await target(ctx, p.slug, p.path);
  if (abs === r) throw new AgentError('PATH_FORBIDDEN', 'Ruta inválida');
  const buf = Buffer.from(p.contentBase64, 'base64');
  if (buf.length > ctx.config.maxUploadBytes) throw new AgentError('TOO_LARGE', 'El archivo supera el tamaño máximo permitido');
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | (p.overwrite ? constants.O_TRUNC : constants.O_EXCL);
  const fh = await fs.open(abs, flags, 0o640).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EEXIST') throw new AgentError('EXISTS', 'El archivo ya existe');
    if (e.code === 'ELOOP') throw new AgentError('PATH_FORBIDDEN', 'No se permite escribir a través de enlaces simbólicos');
    throw e;
  });
  try {
    await fh.writeFile(buf);
  } finally {
    await fh.close();
  }
  const u = ctx.siteUser(p.slug);
  await chown(ctx, abs, `${u}:${u}`);
  return { written: buf.length };
}

export async function mkdir(ctx: Ctx, p: { slug: string; path: string }) {
  const { abs } = await target(ctx, p.slug, p.path);
  await fs.mkdir(abs, { mode: 0o2770 }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'EEXIST') throw new AgentError('EXISTS', 'Ya existe');
    throw e;
  });
  const u = ctx.siteUser(p.slug);
  await chown(ctx, abs, `${u}:${u}`);
  return { created: true };
}

export async function rename(ctx: Ctx, p: { slug: string; path: string; newName: string }) {
  if (PROTECTED_TOP.has(p.path)) throw new AgentError('PROTECTED', 'No se puede renombrar una carpeta estructural del sitio');
  const { abs, root: r } = await target(ctx, p.slug, p.path);
  const dest = await resolveInside(r, path.join(path.relative(r, path.dirname(abs)), p.newName));
  if (await exists(dest)) throw new AgentError('EXISTS', 'Ya existe un elemento con ese nombre');
  await fs.rename(abs, dest);
  return { renamed: true };
}

export async function remove(ctx: Ctx, p: { slug: string; path: string }) {
  if (PROTECTED_TOP.has(p.path)) throw new AgentError('PROTECTED', 'No se puede eliminar una carpeta estructural del sitio');
  const { abs, root: r } = await target(ctx, p.slug, p.path);
  if (abs === r) throw new AgentError('PROTECTED', 'Ruta protegida');
  await fs.rm(abs, { recursive: true, force: false });
  return { deleted: true };
}

export async function chmod(ctx: Ctx, p: { slug: string; path: string; mode: string }) {
  if (PROTECTED_TOP.has(p.path)) throw new AgentError('PROTECTED', 'No se pueden cambiar permisos de carpetas estructurales');
  const { abs } = await target(ctx, p.slug, p.path);
  const st = await fs.lstat(abs);
  if (st.isSymbolicLink()) throw new AgentError('PATH_FORBIDDEN', 'No se cambian permisos de enlaces simbólicos');
  await fs.chmod(abs, parseInt(p.mode, 8));
  return { mode: p.mode };
}
