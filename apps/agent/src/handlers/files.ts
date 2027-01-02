import { promises as fs } from 'node:fs';
import type { FileEntry } from '@dogpanel/shared';
import { AgentError, type Ctx } from '../context.js';
import { exists } from '../fsutil.js';
import { asSite } from '../sitefs-run.js';
import type { ExtractProgress, RawEntry, SiteFsOp, UploadPart } from '../sitefs.js';
import { createTopFolder, removeTopFolder, renameTopFolder } from '../site-folders.js';

/**
 * Administrador de archivos confinado a la carpeta de cada sitio.
 * Cada operación se ejecuta con el usuario del sitio (ver sitefs.ts): lo que el
 * cliente no puede hacer por SFTP tampoco puede hacerlo desde el panel.
 */

let uidCache: Map<number, string> | null = null;
async function uidName(uid: number): Promise<string> {
  if (!uidCache) {
    uidCache = new Map();
    const txt = await fs.readFile('/etc/passwd', 'utf8').catch(() => '');
    for (const l of txt.split('\n')) {
      const [name, , id] = l.split(':');
      // Las cuentas SFTP comparten uid con el usuario del sitio: se muestra el primero.
      if (name && id && !uidCache.has(Number(id))) uidCache.set(Number(id), name);
    }
    setTimeout(() => (uidCache = null), 60_000).unref();
  }
  return uidCache.get(uid) ?? String(uid);
}

async function op<T>(ctx: Ctx, slug: string, q: SiteFsOp, onProgress?: (p: ExtractProgress) => void): Promise<T> {
  if (!(await exists(ctx.siteDir(slug)))) throw new AgentError('SITE_NOT_FOUND', 'La carpeta del sitio no existe');
  return asSite<T>(ctx, slug, q, onProgress);
}

export async function list(ctx: Ctx, p: { slug: string; path: string }) {
  const r = await op<{ entries: RawEntry[]; truncated: boolean }>(ctx, p.slug, { op: 'list', path: p.path });
  const entries: FileEntry[] = [];
  for (const { uid, ...e } of r.entries) entries.push({ ...e, owner: await uidName(uid) });
  return { path: p.path, entries, truncated: r.truncated };
}

export async function read(ctx: Ctx, p: { slug: string; path: string; maxBytes: number; offset?: number; length?: number }) {
  return op<{ name: string; size: number; contentBase64: string }>(ctx, p.slug, { op: 'read', path: p.path, maxBytes: p.maxBytes, offset: p.offset, length: p.length });
}

export async function write(ctx: Ctx, p: { slug: string; path: string; contentBase64: string; overwrite: boolean; part?: UploadPart }) {
  if (Buffer.byteLength(p.contentBase64, 'base64') > ctx.config.maxUploadBytes) {
    throw new AgentError('TOO_LARGE', 'El archivo supera el tamaño máximo permitido');
  }
  return op<{ written: number }>(ctx, p.slug, { op: 'write', path: p.path, contentBase64: p.contentBase64, overwrite: p.overwrite, part: p.part,
    // Por tramos no hay tope fijo: lo decide la cuota, que la API comprueba al reservar el tamaño.
    maxBytes: p.part?.offset !== undefined ? p.part.total : ctx.config.maxUploadBytes });
}

export async function probe(ctx: Ctx, p: { slug: string; path: string }) {
  return op<{ size: number; exists: boolean; free: number }>(ctx, p.slug, { op: 'probe', path: p.path });
}

export async function measure(ctx: Ctx, p: { slug: string; path: string; archive: boolean }) {
  return op<{ bytes: number }>(ctx, p.slug, { op: 'measure', path: p.path, archive: p.archive });
}

export async function mkdir(ctx: Ctx, p: { slug: string; path: string }) {
  // La raíz del sitio es de root (requisito de SFTP): sus carpetas las crea el agente.
  if (p.path && !p.path.includes('/')) return createTopFolder(ctx, p.slug, p.path);
  return op(ctx, p.slug, { op: 'mkdir', path: p.path });
}

export async function rename(ctx: Ctx, p: { slug: string; path: string; newName: string }) {
  if (p.path && !p.path.includes('/')) {
    const { entries } = await op<{ entries: RawEntry[] }>(ctx, p.slug, { op: 'list', path: '' });
    if (entries.some((e) => e.name === p.path && e.type === 'dir')) return renameTopFolder(ctx, p.slug, p.path, p.newName);
  }
  return op(ctx, p.slug, { op: 'rename', path: p.path, newName: p.newName });
}

export async function copy(ctx: Ctx, p: { slug: string; path: string; dest: string }) {
  return op(ctx, p.slug, { op: 'copy', path: p.path, dest: p.dest });
}

export async function move(ctx: Ctx, p: { slug: string; path: string; dest: string }) {
  return op(ctx, p.slug, { op: 'move', path: p.path, dest: p.dest });
}

/** Avance de las extracciones en curso, por identificador de trabajo. */
const extracting = new Map<string, ExtractProgress>();

export async function extract(ctx: Ctx, p: { slug: string; path: string; overwrite: boolean; maxBytes?: number; job?: string }) {
  const q: SiteFsOp = { op: 'extract', path: p.path, overwrite: p.overwrite, maxBytes: p.maxBytes };
  try {
    return await op<{ added: number; files: string[]; skippedCount: number; skipped: string[]; links: number }>(ctx, p.slug, q, p.job ? (x) => extracting.set(p.job!, x) : undefined);
  } finally {
    if (p.job) extracting.delete(p.job);
  }
}

export async function extractProgress(_ctx: Ctx, p: { job: string }) {
  return extracting.get(p.job) ?? null;
}

export async function save(ctx: Ctx, p: { slug: string; path: string; contentBase64: string; baseHash?: string }) {
  return op<{ hash: string; size: number }>(ctx, p.slug, { op: 'save', path: p.path, contentBase64: p.contentBase64, baseHash: p.baseHash });
}

export async function remove(ctx: Ctx, p: { slug: string; path: string }) {
  if (p.path && !p.path.includes('/')) return removeTopFolder(ctx, p.slug, p.path);
  return op(ctx, p.slug, { op: 'remove', path: p.path });
}

export async function chmod(ctx: Ctx, p: { slug: string; path: string; mode: string }) {
  return op(ctx, p.slug, { op: 'chmod', path: p.path, mode: p.mode });
}

export async function fixPermissions(ctx: Ctx, p: { slug: string; path: string }) {
  return op<{ changed: number }>(ctx, p.slug, { op: 'fixPermissions', path: p.path });
}
