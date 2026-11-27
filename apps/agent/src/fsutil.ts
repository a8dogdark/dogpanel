import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export class PathError extends Error {
  code = 'PATH_FORBIDDEN';
}

/**
 * Resuelve `rel` dentro de `root` impidiendo path traversal y escapes por
 * enlaces simbólicos. Devuelve la ruta absoluta canónica.
 * - El componente final puede no existir (para crear archivos).
 * - Todos los componentes intermedios existentes se canonizan con realpath.
 */
export async function resolveInside(root: string, rel: string): Promise<string> {
  if (rel.includes('\0')) throw new PathError('Ruta inválida');
  const realRoot = await fs.realpath(root);
  const target = path.resolve(realRoot, rel);
  if (target !== realRoot && !target.startsWith(realRoot + path.sep)) throw new PathError('Ruta fuera del directorio permitido');

  // Canoniza el padre (debe existir) y vuelve a comprobar.
  const parent = target === realRoot ? realRoot : path.dirname(target);
  let realParent: string;
  try {
    realParent = await fs.realpath(parent);
  } catch {
    throw new PathError('El directorio no existe');
  }
  if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) throw new PathError('Ruta fuera del directorio permitido');
  const finalPath = target === realRoot ? realRoot : path.join(realParent, path.basename(target));

  // Si el destino existe y es un symlink, verificar a dónde apunta.
  try {
    const st = await fs.lstat(finalPath);
    if (st.isSymbolicLink()) {
      const real = await fs.realpath(finalPath).catch(() => null);
      if (!real || (real !== realRoot && !real.startsWith(realRoot + path.sep))) {
        throw new PathError('Enlace simbólico fuera del directorio permitido');
      }
    }
  } catch (e) {
    if (e instanceof PathError) throw e;
  }
  return finalPath;
}

/** Escritura atómica: archivo temporal en el mismo directorio + rename. */
export async function atomicWrite(file: string, content: string | Buffer, mode = 0o644): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${randomBytes(6).toString('hex')}.tmp`);
  const fh = await fs.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, mode);
  try {
    await fh.writeFile(content);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.chmod(tmp, mode);
  await fs.rename(tmp, file);
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function readIfExists(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

/** Lee las últimas `lines` líneas de un archivo sin cargarlo completo. */
export async function tailFile(file: string, lines: number, maxBytes = 2 * 1024 * 1024): Promise<string[]> {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const len = Math.min(size, maxBytes);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    const all = buf.toString('utf8').split('\n');
    if (all.at(-1) === '') all.pop();
    if (len < size) all.shift(); // primera línea posiblemente truncada
    return all.slice(-lines);
  } finally {
    await fh.close();
  }
}
