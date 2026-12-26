import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { PathError, resolveInside } from './fsutil.js';

/**
 * Operaciones sobre los archivos de un sitio.
 *
 * En producción NO se ejecutan como root: el agente lanza un proceso auxiliar con
 * el usuario del sitio (ver sitefs-run.ts) y es el núcleo quien impide salir de
 * lo que ese usuario puede tocar, aunque cambie un enlace simbólico entre la
 * comprobación y la apertura. resolveInside() se mantiene como primera barrera.
 */

export type SiteFsOp =
  | { op: 'list'; path: string }
  | { op: 'read'; path: string; maxBytes: number }
  | { op: 'write'; path: string; contentBase64: string; overwrite: boolean }
  | { op: 'mkdir'; path: string }
  | { op: 'rename'; path: string; newName: string }
  | { op: 'copy'; path: string; dest: string }
  | { op: 'move'; path: string; dest: string }
  | { op: 'extract'; path: string }
  | { op: 'remove'; path: string }
  | { op: 'chmod'; path: string; mode: string }
  | { op: 'ensureDocRoot'; path: string; placeholder: string | null }
  | { op: 'fixPermissions'; path: string }
  | { op: 'stage'; path: string }
  | { op: 'deploy'; from: string; path: string; overwrite: boolean; skip: string[] }
  | { op: 'hashTree'; path: string; skip: string[]; algorithm?: 'md5' | 'sha256' }
  | { op: 'purge'; path: string; keep: string[] }
  | { op: 'emptiness'; path: string };

export class SiteFsError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const PROTECTED_TOP = new Set(['', 'public', 'public_html', 'app', 'logs', 'tmp', 'acme', 'backups']);

/** Marca de la página inicial que crea el panel: se puede reemplazar sin avisar. */
export const PLACEHOLDER_MARK = 'Sitio creado con DOGPANEL';

/**
 * Permisos recomendados: el dueño (PHP, SFTP y panel comparten usuario) escribe; el grupo (el
 * servidor web) solo lee; nadie más accede. El setgid hace que lo nuevo herede el grupo.
 */
export const DIR_MODE = 0o2750;
export const FILE_MODE = 0o640;

/** Aplica la política a un árbol sin seguir enlaces. Lo que ya es privado (600, 700) no se abre. */
export async function normalizeTree(abs: string): Promise<number> {
  const st = await fs.lstat(abs);
  if (st.isSymbolicLink()) return 0;
  const priv = (st.mode & 0o070) === 0;
  if (st.isDirectory()) {
    await fs.chmod(abs, priv ? 0o2700 : DIR_MODE);
    let n = 1;
    for (const name of await fs.readdir(abs)) n += await normalizeTree(path.join(abs, name));
    return n;
  }
  if (!st.isFile()) return 0;
  const exec = (st.mode & 0o100) !== 0;
  await fs.chmod(abs, priv ? (exec ? 0o700 : 0o600) : exec ? 0o750 : FILE_MODE);
  return 1;
}

/** Mueve el contenido de `from` dentro de `to`, sin atravesar enlaces del destino. */
async function mergeTree(from: string, to: string, overwrite: boolean, skip: Set<string>, rel = ''): Promise<void> {
  for (const name of await fs.readdir(from)) {
    const r = rel ? `${rel}/${name}` : name;
    const src = path.join(from, name);
    const dst = path.join(to, name);
    const s = await fs.lstat(src);
    const d = await fs.lstat(dst).catch(() => null);
    if (d && skip.has(r)) continue;
    if (!d) await fs.rename(src, dst);
    else if (s.isDirectory() && d.isDirectory()) await mergeTree(src, dst, overwrite, skip, r);
    else if (overwrite && !d.isDirectory() && !s.isDirectory()) await fs.rename(src, dst);
  }
}

export interface RawEntry {
  name: string;
  type: 'dir' | 'file' | 'symlink' | 'other';
  size: number;
  mode: string;
  mtime: number;
  uid: number;
}

function run(bin: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 }, (err, _o, stderr) => {
      if (err) reject(new SiteFsError('EXTRACT_FAILED', String(stderr).trim().split('\n').slice(-3).join('\n') || err.message));
      else resolve();
    });
  });
}

const exists = (p: string) =>
  fs.lstat(p).then(
    () => true,
    () => false,
  );

export async function siteFsOp(root: string, q: SiteFsOp): Promise<unknown> {
  const inside = async (rel: string) => {
    try {
      return await resolveInside(root, rel);
    } catch (e) {
      if (e instanceof PathError) throw new SiteFsError('PATH_FORBIDDEN', e.message);
      throw e;
    }
  };
  const structural = (rel: string) => {
    if (PROTECTED_TOP.has(rel)) throw new SiteFsError('PROTECTED', 'No se puede modificar una carpeta estructural del sitio');
  };

  switch (q.op) {
    case 'list': {
      const abs = await inside(q.path);
      const st = await fs.stat(abs).catch(() => null);
      if (!st?.isDirectory()) throw new SiteFsError('NOT_DIR', 'No es un directorio');
      const names = await fs.readdir(abs);
      const entries: RawEntry[] = [];
      for (const name of names.slice(0, 5000)) {
        const s = await fs.lstat(path.join(abs, name)).catch(() => null);
        if (!s) continue;
        entries.push({
          name,
          type: s.isDirectory() ? 'dir' : s.isFile() ? 'file' : s.isSymbolicLink() ? 'symlink' : 'other',
          size: s.size,
          mode: (s.mode & 0o7777).toString(8).padStart(3, '0'),
          mtime: s.mtimeMs,
          uid: s.uid,
        });
      }
      entries.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
      return { entries, truncated: names.length > 5000 };
    }
    case 'read': {
      const abs = await inside(q.path);
      // O_NONBLOCK: un FIFO creado por el propietario no debe dejar colgada la lectura.
      const fh = await fs.open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
        throw new SiteFsError('NOT_FOUND', 'Archivo no encontrado o sin permiso de lectura');
      });
      try {
        const st = await fh.stat();
        if (!st.isFile()) throw new SiteFsError('NOT_FILE', 'No es un archivo regular');
        if (st.size > q.maxBytes) throw new SiteFsError('TOO_LARGE', `El archivo supera el límite (${q.maxBytes} bytes)`);
        const buf = await fh.readFile();
        return { name: path.basename(abs), size: st.size, contentBase64: buf.toString('base64') };
      } finally {
        await fh.close();
      }
    }
    case 'write': {
      const abs = await inside(q.path);
      if (abs === (await fs.realpath(root))) throw new SiteFsError('PATH_FORBIDDEN', 'Ruta inválida');
      const buf = Buffer.from(q.contentBase64, 'base64');
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | (q.overwrite ? constants.O_TRUNC : constants.O_EXCL);
      const fh = await fs.open(abs, flags, 0o640).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'EEXIST') throw new SiteFsError('EXISTS', 'El archivo ya existe');
        if (e.code === 'ELOOP') throw new SiteFsError('PATH_FORBIDDEN', 'No se permite escribir a través de enlaces simbólicos');
        throw e;
      });
      try {
        await fh.writeFile(buf);
      } finally {
        await fh.close();
      }
      return { written: buf.length };
    }
    case 'mkdir': {
      const abs = await inside(q.path);
      await fs.mkdir(abs, { mode: DIR_MODE }).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'EEXIST') throw new SiteFsError('EXISTS', 'Ya existe');
        throw e;
      });
      // El umask recorta el modo de mkdir.
      await fs.chmod(abs, DIR_MODE);
      return { created: true };
    }
    case 'rename': {
      structural(q.path);
      const abs = await inside(q.path);
      const dest = await inside(path.join(path.relative(await fs.realpath(root), path.dirname(abs)), q.newName));
      if (await exists(dest)) throw new SiteFsError('EXISTS', 'Ya existe un elemento con ese nombre');
      await fs.rename(abs, dest);
      return { renamed: true };
    }
    case 'copy':
    case 'move': {
      if (q.op === 'move') structural(q.path);
      structural(q.dest);
      const abs = await inside(q.path);
      const dest = await inside(q.dest);
      if (await exists(dest)) throw new SiteFsError('EXISTS', 'Ya existe un elemento en el destino');
      if (dest === abs || dest.startsWith(abs + path.sep)) throw new SiteFsError('BAD_DEST', 'No se puede copiar o mover una carpeta dentro de sí misma');
      if (q.op === 'move') await fs.rename(abs, dest);
      else await fs.cp(abs, dest, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      return { done: true };
    }
    case 'extract': {
      const abs = await inside(q.path);
      const dir = path.dirname(abs);
      const zip = /\.zip$/i.test(abs);
      if (!zip && !/\.(tar|tar\.gz|tgz|tar\.bz2|tar\.xz)$/i.test(abs)) throw new SiteFsError('UNSUPPORTED', 'Formato no admitido (zip, tar, tar.gz, tar.bz2, tar.xz)');
      // Se extrae aparte para fijar los permisos (un .zip puede traer 775 o 777) y luego se
      // incorpora conservando los archivos existentes: nunca se sobrescribe al extraer.
      await fs.mkdir(path.join(root, 'tmp')).catch(() => {});
      const stage = await fs.mkdtemp(path.join(await inside('tmp'), '.dp-extract-'));
      try {
        if (zip) await run('unzip', ['-q', '-n', abs, '-d', stage]);
        else await run('tar', ['--no-same-owner', '--no-same-permissions', '-xf', abs, '-C', stage]);
        for (const name of await fs.readdir(stage)) await normalizeTree(path.join(stage, name));
        await mergeTree(stage, dir, false, new Set());
      } finally {
        await fs.rm(stage, { recursive: true, force: true });
      }
      return { extracted: true };
    }
    case 'remove': {
      structural(q.path);
      const abs = await inside(q.path);
      if (abs === (await fs.realpath(root))) throw new SiteFsError('PROTECTED', 'Ruta protegida');
      await fs.rm(abs, { recursive: true, force: false });
      return { deleted: true };
    }
    case 'chmod': {
      if (PROTECTED_TOP.has(q.path)) throw new SiteFsError('PROTECTED', 'No se pueden cambiar permisos de carpetas estructurales');
      const abs = await inside(q.path);
      const st = await fs.lstat(abs);
      if (st.isSymbolicLink()) throw new SiteFsError('PATH_FORBIDDEN', 'No se cambian permisos de enlaces simbólicos');
      await fs.chmod(abs, parseInt(q.mode, 8));
      return { mode: q.mode };
    }
    case 'ensureDocRoot': {
      const abs = path.join(root, q.path);
      await fs.mkdir(abs, { recursive: true, mode: DIR_MODE });
      if (q.placeholder !== null && (await fs.readdir(abs).catch(() => ['?'])).length === 0) {
        await fs.writeFile(path.join(abs, 'index.html'), q.placeholder, { mode: FILE_MODE, flag: 'wx' });
      }
      return { ok: true };
    }
    case 'fixPermissions': {
      const abs = await inside(q.path);
      if (abs === (await fs.realpath(root))) throw new SiteFsError('PROTECTED', 'Elija una carpeta dentro del sitio (p. ej. public_html)');
      return { changed: await normalizeTree(abs) };
    }
    case 'stage': {
      const abs = await inside(q.path);
      await fs.rm(abs, { recursive: true, force: true });
      await fs.mkdir(abs, { mode: DIR_MODE });
      return { ok: true };
    }
    case 'deploy': {
      const from = await inside(q.from);
      const to = await inside(q.path);
      await normalizeTree(from);
      await fs.mkdir(to, { recursive: true, mode: DIR_MODE });
      await mergeTree(from, to, q.overwrite, new Set(q.skip));
      await fs.rm(from, { recursive: true, force: true });
      return { ok: true };
    }
    case 'hashTree': {
      const base = await inside(q.path);
      const skip = new Set(q.skip);
      const files: Record<string, string> = {};
      const walk = async (rel: string) => {
        for (const e of await fs.readdir(path.join(base, rel), { withFileTypes: true }).catch(() => [])) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (skip.has(r)) continue;
          if (e.isDirectory()) await walk(r);
          else if (e.isFile()) files[r] = createHash(q.algorithm ?? 'sha256').update(await fs.readFile(path.join(base, r))).digest('hex');
        }
      };
      await walk('');
      return { files };
    }
    case 'purge': {
      // Vacía una carpeta (conservando `keep`): para desinstalar una aplicación de la raíz.
      const abs = await inside(q.path);
      if (abs === (await fs.realpath(root))) throw new SiteFsError('PROTECTED', 'Ruta protegida');
      for (const name of await fs.readdir(abs).catch(() => [] as string[])) {
        if (!q.keep.includes(name)) await fs.rm(path.join(abs, name), { recursive: true, force: true });
      }
      return { ok: true };
    }
    case 'emptiness': {
      const abs = await inside(q.path);
      const names = await fs.readdir(abs).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return [] as string[];
        throw new SiteFsError('NOT_DIR', 'El destino no es una carpeta');
      });
      let placeholder = false;
      if (names.length === 1 && names[0] === 'index.html') {
        placeholder = (await fs.readFile(path.join(abs, 'index.html'), 'utf8').catch(() => '')).includes(PLACEHOLDER_MARK);
      }
      return { empty: names.length === 0 || placeholder, placeholder, entries: names.slice(0, 10) };
    }
  }
}
