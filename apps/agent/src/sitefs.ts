import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, promises as fs } from 'node:fs';
import path from 'node:path';
import { PathError, resolveInside } from './fsutil.js';
import { extractZip, ZipError, zipSize } from './unzip.js';
import { WELCOME_HTML } from './welcome.js';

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
  | { op: 'read'; path: string; maxBytes: number; offset?: number; length?: number }
  | { op: 'save'; path: string; contentBase64: string; baseHash?: string }
  | { op: 'write'; path: string; contentBase64: string; overwrite: boolean; part?: UploadPart; maxBytes?: number }
  | { op: 'probe'; path: string }
  | { op: 'measure'; path: string; archive?: boolean }
  | { op: 'mkdir'; path: string }
  | { op: 'rename'; path: string; newName: string }
  | { op: 'copy'; path: string; dest: string }
  | { op: 'move'; path: string; dest: string }
  | { op: 'extract'; path: string; overwrite?: boolean; maxBytes?: number }
  | { op: 'publish'; from: string; path: string }
  | { op: 'remove'; path: string }
  | { op: 'chmod'; path: string; mode: string }
  | { op: 'ensureDocRoot'; path: string; placeholder: string | null }
  | { op: 'fixPermissions'; path: string }
  | { op: 'stage'; path: string }
  | { op: 'deploy'; from: string; path: string; overwrite: boolean; skip: string[] }
  | { op: 'hashTree'; path: string; skip: string[]; algorithm?: 'md5' | 'sha256' }
  | { op: 'purge'; path: string; keep: string[] }
  | { op: 'emptiness'; path: string };

export interface UploadPart {
  id: string;
  done: boolean;
  abort?: boolean;
  /** Posición del tramo: permite repetirlo o reanudar la subida sin duplicar bytes. */
  offset?: number;
  /** Tamaño declarado del archivo completo. */
  total?: number;
}

export class SiteFsError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const PROTECTED_TOP = new Set(['', 'public', 'public_html', 'process', 'logs', 'tmp', 'acme', 'backups']);

/** Marca de la página inicial que crea el panel: se puede reemplazar sin avisar. */
export const PLACEHOLDER_MARK = 'Sitio creado con DOGPANEL';

/**
 * Permisos recomendados: el dueño (PHP, SFTP y panel comparten usuario) escribe; el grupo (el
 * servidor web) solo lee; nadie más accede. El setgid hace que lo nuevo herede el grupo.
 */
export const DIR_MODE = 0o2750;
export const FILE_MODE = 0o640;

/** Protege la memoria del proceso; el tamaño lo limitan la cuota y el disco. */
const MAX_EXTRACT_ENTRIES = 100_000;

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

export interface MergeResult {
  added: number;
  /** Rutas incorporadas (una carpeta nueva cuenta como un elemento). */
  files: string[];
  /** Elementos que no se incorporaron porque ya existía otro con ese nombre. */
  skipped: string[];
}

/** La página inicial que crea el panel no es contenido del usuario: se reemplaza sin preguntar. */
/** Página puesta por DOGPANEL y sin tocar: la bienvenida actual o el aviso de versiones anteriores. */
const isDefaultPage = (text: string) => text === WELCOME_HTML || (text.length < 4096 && text.includes(PLACEHOLDER_MARK));

async function isPlaceholder(file: string): Promise<boolean> {
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  return isDefaultPage(text);
}

/** Mueve el contenido de `from` dentro de `to`, sin atravesar enlaces del destino. */
async function mergeTree(from: string, to: string, overwrite: boolean, skip: Set<string>, rel = '', res: MergeResult = { added: 0, files: [], skipped: [] }): Promise<MergeResult> {
  for (const name of await fs.readdir(from)) {
    const r = rel ? `${rel}/${name}` : name;
    const src = path.join(from, name);
    const dst = path.join(to, name);
    const s = await fs.lstat(src);
    const d = await fs.lstat(dst).catch(() => null);
    if (d && skip.has(r)) continue;
    if (d && s.isDirectory() && d.isDirectory()) {
      await mergeTree(src, dst, overwrite, skip, r, res);
      continue;
    }
    const replace = d && !d.isDirectory() && !s.isDirectory() && (overwrite || (r === 'index.html' && d.isFile() && (await isPlaceholder(dst))));
    if (d && !replace) res.skipped.push(r);
    else {
      await fs.rename(src, dst);
      res.added++;
      if (res.files.length < 200) res.files.push(s.isDirectory() ? `${r}/` : r);
    }
  }
  return res;
}

/** Elimina enlaces y archivos especiales de una carpeta recién extraída. */
async function dropLinks(dir: string): Promise<number> {
  let n = 0;
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) n += await dropLinks(p);
    else if (!e.isFile()) {
      await fs.rm(p, { force: true });
      n++;
    }
  }
  return n;
}

async function ensureRoom(dir: string, bytes: number): Promise<void> {
  const st = await fs.statfs(dir);
  if (bytes > st.bavail * st.bsize * 0.95) throw new SiteFsError('NO_SPACE', 'No hay espacio libre suficiente en el disco para descomprimir');
}

const tooBig = (total: number, max: number) =>
  new SiteFsError('TOO_LARGE', `No hay espacio suficiente: el contenido descomprimido ocupa ${Math.ceil(total / 1048576)} MB y quedan ${Math.floor(max / 1048576)} MB disponibles`);

/** Bytes que ocupará un archivo comprimido al extraerlo. */
async function archiveSize(abs: string): Promise<number> {
  if (/\.zip$/i.test(abs)) {
    try {
      return await zipSize(abs);
    } catch (e) {
      if (e instanceof ZipError) throw new SiteFsError(e.code, e.message);
      throw e;
    }
  }
  const listing = (await run('tar', ['--numeric-owner', '-tvf', abs])).split('\n');
  if (listing.length > MAX_EXTRACT_ENTRIES) throw new SiteFsError('TOO_MANY', `El archivo tiene más de ${MAX_EXTRACT_ENTRIES} elementos`);
  return listing.reduce((n, l) => n + Number(/^-\S+\s+\S+\s+(\d+)\s/.exec(l)?.[1] ?? 0), 0);
}

/** Bytes de los archivos de un árbol, sin seguir enlaces. */
async function treeSize(abs: string): Promise<number> {
  const st = await fs.lstat(abs);
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let total = 0;
  for (const name of await fs.readdir(abs)) total += await treeSize(path.join(abs, name));
  return total;
}

export interface RawEntry {
  name: string;
  type: 'dir' | 'file' | 'symlink' | 'other';
  size: number;
  mode: string;
  mtime: number;
  uid: number;
}

function run(bin: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, timeout: 6 * 3600_000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new SiteFsError('EXTRACT_FAILED', String(stderr).trim().split('\n').slice(-3).join('\n') || err.message));
      else resolve(String(stdout));
    });
  });
}

export const sha256Hex = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Carpetas internas de DOGPANEL: el editor no escribe en ellas. */
const INTERNAL_TOP = new Set(['acme', 'backups', 'process']);

/**
 * Guarda desde el editor: se escribe un temporal junto al archivo y se renombra encima, así nunca
 * queda a medias. Conserva permisos y grupo; si no es posible, no se toca nada. Con `baseHash`
 * se rechaza si el archivo cambió desde que se abrió.
 */
async function saveFile(abs: string, buf: Buffer, baseHash?: string): Promise<{ hash: string; size: number }> {
  const conflict = () => new SiteFsError('CONFLICT', 'El archivo cambió en el servidor desde que lo abrió');
  const current = await fs.lstat(abs).catch(() => null);
  if (current?.isSymbolicLink()) throw new SiteFsError('PATH_FORBIDDEN', 'No se permite escribir a través de enlaces simbólicos');
  if (current && !current.isFile()) throw new SiteFsError('NOT_FILE', 'No es un archivo regular');
  if (!current && baseHash !== undefined) throw conflict();
  if (current) {
    // Renombrar encima saltaría un archivo que su dueño dejó de solo lectura.
    if ((current.mode & 0o200) === 0) throw new SiteFsError('READ_ONLY', 'El archivo es de solo lectura: cambie sus permisos para poder guardarlo');
    await fs.access(abs, constants.W_OK);
    const uid = process.getuid?.();
    if ((uid !== undefined && current.uid !== uid) || current.nlink > 1) {
      throw new SiteFsError('METADATA', 'No se puede guardar conservando el propietario y los enlaces del archivo; no se ha modificado nada');
    }
    if (baseHash !== undefined && sha256Hex(await fs.readFile(abs)) !== baseHash) throw conflict();
  }
  const tmp = path.join(path.dirname(abs), `.dp-save-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
  try {
    const fh = await fs.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      await fh.writeFile(buf);
      if (current) {
        try {
          if ((await fh.stat()).gid !== current.gid) await fh.chown(-1, current.gid);
        } catch {
          throw new SiteFsError('METADATA', 'No se puede conservar el grupo del archivo; no se ha modificado nada');
        }
      }
      await fh.chmod(current ? current.mode & 0o7777 : FILE_MODE);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, abs);
  } finally {
    await fs.rm(tmp, { force: true });
  }
  return { hash: sha256Hex(buf), size: buf.length };
}

/** Restos de extracciones cuyo proceso ya no existe (reinicio del servidor o del agente). */
async function dropStaleStages(dir: string): Promise<void> {
  for (const name of await fs.readdir(dir)) {
    const pid = Number(/^\.dp-extract-(\d+)-/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') await fs.rm(path.join(dir, name), { recursive: true, force: true });
    }
  }
}

export interface ExtractProgress {
  phase: 'extracting' | 'installing';
  /** null cuando no se puede calcular de forma fiable (tar, o al incorporar los archivos). */
  percent: number | null;
}

/** Un tramo de una subida. El destino no se toca hasta tener el archivo completo. */
async function writePart(abs: string, buf: Buffer, part: UploadPart, overwrite: boolean, maxBytes?: number): Promise<{ written: number }> {
  const tmp = path.join(path.dirname(abs), `.dp-upload-${part.id}`);
  const discard = () => fs.rm(tmp, { force: true });
  if (part.abort) {
    await discard();
    return { written: 0 };
  }
  const current = await fs.lstat(abs).catch(() => null);
  if (current && !overwrite) {
    await discard();
    throw new SiteFsError('EXISTS', 'El archivo ya existe');
  }
  if (current?.isSymbolicLink()) throw new SiteFsError('PATH_FORBIDDEN', 'No se permite escribir a través de enlaces simbólicos');
  if (current && !current.isFile()) throw new SiteFsError('EXISTS', 'Ya existe una carpeta con ese nombre');
  const fh = await fs.open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o640);
  let size: number;
  if (part.offset !== undefined) {
    const have = (await fh.stat()).size;
    // Falta un tramo anterior: se conserva lo recibido para reanudar desde ahí.
    if (have < part.offset) {
      await fh.close();
      throw new SiteFsError('OFFSET', `La subida debe continuar en el byte ${have}`);
    }
    // Un tramo repetido (respuesta perdida) sustituye al anterior.
    if (have > part.offset) await fh.truncate(part.offset);
  }
  try {
    await fh.writeFile(buf);
    size = (await fh.stat()).size;
  } catch (e) {
    await discard();
    throw e;
  } finally {
    await fh.close();
  }
  if (maxBytes !== undefined && size > maxBytes) {
    await discard();
    throw new SiteFsError('TOO_LARGE', 'El archivo supera el tamaño máximo permitido');
  }
  if (!part.done) return { written: buf.length };
  if (part.total !== undefined && size !== part.total) {
    await discard();
    throw new SiteFsError('INCOMPLETE', 'El archivo recibido no coincide con el tamaño declarado');
  }
  try {
    if (current) {
      await fs.chmod(tmp, current.mode & 0o777);
      await fs.rename(tmp, abs);
    } else if (overwrite) await fs.rename(tmp, abs);
    else {
      // link falla si el destino apareció mientras se subía: no se pisa.
      await fs.link(tmp, abs);
      await discard();
    }
  } catch (e) {
    await discard();
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new SiteFsError('EXISTS', 'El archivo ya existe');
    throw e;
  }
  return { written: buf.length };
}

const exists = (p: string) =>
  fs.lstat(p).then(
    () => true,
    () => false,
  );

export async function siteFsOp(root: string, q: SiteFsOp, onProgress: (p: ExtractProgress) => void = () => {}): Promise<unknown> {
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
        let buf: Buffer;
        if (q.offset === undefined) buf = await fh.readFile();
        else {
          const chunk = Buffer.alloc(Math.min(q.length ?? st.size, Math.max(0, st.size - q.offset)));
          const { bytesRead } = await fh.read(chunk, 0, chunk.length, q.offset);
          buf = chunk.subarray(0, bytesRead);
        }
        return { name: path.basename(abs), size: st.size, contentBase64: buf.toString('base64') };
      } finally {
        await fh.close();
      }
    }
    case 'write': {
      const abs = await inside(q.path);
      if (abs === (await fs.realpath(root))) throw new SiteFsError('PATH_FORBIDDEN', 'Ruta inválida');
      const buf = Buffer.from(q.contentBase64, 'base64');
      if (q.part) return writePart(abs, buf, q.part, q.overwrite, q.maxBytes);
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK | (q.overwrite ? constants.O_TRUNC : constants.O_EXCL);
      const fh = await fs.open(abs, flags, 0o640).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'EEXIST') throw new SiteFsError('EXISTS', 'El archivo ya existe');
        if (e.code === 'ELOOP') throw new SiteFsError('PATH_FORBIDDEN', 'No se permite escribir a través de enlaces simbólicos');
        throw e;
      });
      try {
        await fh.writeFile(buf);
      } catch (e) {
        // Disco lleno a medias: no se deja un archivo nuevo truncado.
        if (!q.overwrite) await fs.rm(abs, { force: true });
        throw e;
      } finally {
        await fh.close();
      }
      return { written: buf.length };
    }
    case 'save': {
      const abs = await inside(q.path);
      const real = await fs.realpath(root);
      const parts = path.relative(real, abs).split(path.sep);
      if (abs === real || INTERNAL_TOP.has(parts[0]!) || parts.at(-1)!.startsWith('.dp-')) throw new SiteFsError('PROTECTED', 'Es un archivo interno del sistema: no se puede editar');
      return saveFile(abs, Buffer.from(q.contentBase64, 'base64'), q.baseHash);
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
    case 'probe': {
      const abs = await inside(q.path);
      const st = await fs.lstat(abs).catch(() => null);
      let dir = path.dirname(abs);
      while (!(await exists(dir))) dir = path.dirname(dir);
      const disk = await fs.statfs(dir);
      return { size: st?.isFile() ? st.size : 0, exists: Boolean(st), free: disk.bavail * disk.bsize };
    }
    case 'measure': {
      const abs = await inside(q.path);
      if (q.archive) return { bytes: await archiveSize(abs) };
      return { bytes: await treeSize(abs) };
    }
    case 'extract': {
      const abs = await inside(q.path);
      const dir = path.dirname(abs);
      const zip = /\.zip$/i.test(abs);
      if (!zip && !/\.(tar|tar\.gz|tgz|tar\.bz2|tar\.xz)$/i.test(abs)) throw new SiteFsError('UNSUPPORTED', 'Formato no admitido (zip, tar, tar.gz, tar.bz2, tar.xz)');
      if (!(await fs.lstat(abs).catch(() => null))?.isFile()) throw new SiteFsError('NOT_FILE', 'No es un archivo regular');
      // Sin cuota no hay más tope que el espacio real del disco.
      const maxBytes = q.maxBytes ?? Number.MAX_SAFE_INTEGER;
      // Se extrae aparte para fijar los permisos (puede traer 775 o 777) y solo se incorpora
      // cuando todo el archivo se ha leído bien. En la misma carpeta: mismo disco y mismo permiso.
      await dropStaleStages(dir);
      const stage = await fs.mkdtemp(path.join(dir, `.dp-extract-${process.pid}-`));
      try {
        let links = 0;
        let last = -1;
        const report = (done: number, total: number) => {
          const percent = total ? Math.floor((done / total) * 100) : 100;
          if (percent !== last) onProgress({ phase: 'extracting', percent: (last = percent) });
        };
        onProgress({ phase: 'extracting', percent: zip ? 0 : null });
        if (zip) {
          try {
            ({ links } = await extractZip(abs, stage, maxBytes, (n) => ensureRoom(stage, n), report));
          } catch (e) {
            if (e instanceof ZipError) throw new SiteFsError(e.code, e.message);
            throw e;
          }
        } else {
          const total = await archiveSize(abs);
          if (total > maxBytes) throw tooBig(total, maxBytes);
          await ensureRoom(stage, total);
          await run('tar', ['--no-same-owner', '--no-same-permissions', '-xf', abs, '-C', stage]);
          links = await dropLinks(stage);
        }
        onProgress({ phase: 'installing', percent: null });
        for (const name of await fs.readdir(stage)) await normalizeTree(path.join(stage, name));
        const r = await mergeTree(stage, dir, q.overwrite ?? false, new Set());
        return { extracted: true, added: r.added, files: r.files, skippedCount: r.skipped.length, skipped: r.skipped.slice(0, 200), links };
      } finally {
        await fs.rm(stage, { recursive: true, force: true });
      }
    }
    case 'publish': {
      // Copia a la carpeta pública el resultado de compilar un proyecto. Nunca archivos ocultos
      // (.env, .git), dependencias ni enlaces.
      const project = await inside(q.from);
      let out: string | null = null;
      for (const name of ['dist', 'build', 'out']) {
        const candidate = path.join(project, name);
        if ((await fs.lstat(candidate).catch(() => null))?.isDirectory() && (await exists(path.join(candidate, 'index.html')))) {
          out = candidate;
          break;
        }
      }
      if (!out) throw new SiteFsError('NO_OUTPUT', 'La compilación no generó dist/, build/ ni out/ con un index.html');
      const to = await inside(q.path);
      await fs.mkdir(path.join(root, 'tmp')).catch(() => {});
      const stage = await fs.mkdtemp(path.join(await inside('tmp'), '.dp-publish-'));
      try {
        await fs.cp(out, stage, {
          recursive: true,
          filter: async (src) => {
            if (src === out) return true;
            const name = path.basename(src);
            if ((name.startsWith('.') && name !== '.well-known') || name === 'node_modules') return false;
            const st = await fs.lstat(src);
            return st.isFile() || st.isDirectory();
          },
        });
        for (const name of await fs.readdir(stage)) await normalizeTree(path.join(stage, name));
        await fs.mkdir(to, { recursive: true, mode: DIR_MODE });
        const r = await mergeTree(stage, to, true, new Set());
        return { published: r.added, skipped: r.skipped.slice(0, 20) };
      } finally {
        await fs.rm(stage, { recursive: true, force: true });
      }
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
        placeholder = await isPlaceholder(path.join(abs, 'index.html'));
      }
      return { empty: names.length === 0 || placeholder, placeholder, entries: names.slice(0, 10) };
    }
  }
}
