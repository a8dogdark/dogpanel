import { execFile } from 'node:child_process';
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
  | { op: 'ensureDocRoot'; path: string; placeholder: string | null };

export class SiteFsError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const PROTECTED_TOP = new Set(['', 'public', 'app', 'logs', 'tmp', 'acme', 'backups']);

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
      await fs.mkdir(abs, { mode: 0o2770 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'EEXIST') throw new SiteFsError('EXISTS', 'Ya existe');
        throw e;
      });
      // El umask recorta el modo de mkdir.
      await fs.chmod(abs, 0o2770);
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
      // Se conservan los archivos existentes: nunca se sobrescribe al extraer.
      if (/\.zip$/i.test(abs)) await run('unzip', ['-q', '-n', abs, '-d', dir]);
      else if (/\.(tar|tar\.gz|tgz|tar\.bz2|tar\.xz)$/i.test(abs)) await run('tar', ['--skip-old-files', '--no-same-owner', '-xf', abs, '-C', dir]);
      else throw new SiteFsError('UNSUPPORTED', 'Formato no admitido (zip, tar, tar.gz, tar.bz2, tar.xz)');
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
      await fs.mkdir(abs, { recursive: true, mode: 0o2770 });
      if (q.placeholder !== null && (await fs.readdir(abs).catch(() => ['?'])).length === 0) {
        await fs.writeFile(path.join(abs, 'index.html'), q.placeholder, { mode: 0o640, flag: 'wx' });
      }
      return { ok: true };
    }
  }
}
