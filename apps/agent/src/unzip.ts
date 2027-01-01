import { constants, createReadStream, createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createInflateRaw } from 'node:zlib';

/**
 * Extractor ZIP propio: las rutas internas se validan antes de escribir nada, los enlaces no se
 * crean y el límite de tamaño se aplica sobre los bytes realmente descomprimidos (una cabecera
 * que mienta no sirve para llenar el disco).
 */
export class ZipError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Entry {
  name: string;
  dir: boolean;
  method: number;
  crc: number;
  packed: number;
  size: number;
  offset: number;
  exec: boolean;
}

const bad = (message: string) => new ZipError('BAD_ARCHIVE', message);

const CRC_TABLE = Int32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

/** Ruta interna normalizada, o error si intenta salir de la carpeta de destino. */
export function safeEntryName(raw: string): string {
  const name = raw.replace(/\\/g, '/');
  const parts = name.split('/').filter((s) => s && s !== '.');
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || /[\x00-\x1f\x7f]/.test(name) || parts.includes('..') || parts.some((s) => Buffer.byteLength(s) > 255)) {
    throw new ZipError('PATH_FORBIDDEN', `El archivo contiene una ruta no permitida: ${JSON.stringify(raw.slice(0, 120))}`);
  }
  return parts.join('/');
}

async function readAt(fh: fs.FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await fh.read(buf, 0, length, position);
  if (bytesRead !== length) throw bad('El ZIP está incompleto o dañado');
  return buf;
}

const MAX_ENTRIES = 100_000;

function u64(b: Buffer, at: number): number {
  const n = Number(b.readBigUInt64LE(at));
  if (!Number.isSafeInteger(n)) throw bad('El ZIP está dañado');
  return n;
}

/** Campo extra 0x0001: sustituye, en orden, los valores que no cabían en 32 bits. */
function zip64Fields(extra: Buffer, e: { size: number; packed: number; offset: number }): void {
  for (let p = 0; p + 4 <= extra.length; p += 4 + extra.readUInt16LE(p + 2)) {
    if (extra.readUInt16LE(p) !== 0x0001) continue;
    const data = extra.subarray(p + 4, p + 4 + extra.readUInt16LE(p + 2));
    let at = 0;
    for (const key of ['size', 'packed', 'offset'] as const) {
      if (e[key] !== 0xffffffff) continue;
      if (at + 8 > data.length) throw bad('El ZIP está dañado');
      e[key] = u64(data, at);
      at += 8;
    }
    return;
  }
}

async function directory(fh: fs.FileHandle, fileSize: number): Promise<{ entries: Entry[]; links: number }> {
  const tail = await readAt(fh, Math.max(0, fileSize - 65_557), Math.min(fileSize, 65_557));
  const at = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (at < 0 || at + 22 > tail.length) throw bad('No es un archivo ZIP válido');
  let count = tail.readUInt16LE(at + 10);
  let cdSize = tail.readUInt32LE(at + 12);
  let cdOffset = tail.readUInt32LE(at + 16);
  let end = fileSize - tail.length + at;
  // ZIP64 (más de 4 GB o de 65535 elementos): los valores reales están en otro registro.
  if (end >= 20 && (await readAt(fh, end - 20, 4)).readUInt32LE(0) === 0x07064b50) {
    const locator = await readAt(fh, end - 20, 20);
    let pos = u64(locator, 8);
    // Datos antepuestos: el registro está justo antes de su localizador.
    if (pos + 56 > fileSize || (await readAt(fh, pos, 4)).readUInt32LE(0) !== 0x06064b50) pos = end - 20 - 56;
    if (pos < 0) throw bad('El ZIP está dañado');
    const record = await readAt(fh, pos, 56);
    if (record.readUInt32LE(0) !== 0x06064b50) throw bad('El ZIP está dañado');
    count = u64(record, 32);
    cdSize = u64(record, 40);
    cdOffset = u64(record, 48);
    end = pos;
  } else if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw bad('El ZIP está dañado');
  // Datos antepuestos (autoextraíbles): desplazan todas las posiciones.
  const shift = end - cdSize - cdOffset;
  if (count > MAX_ENTRIES) throw new ZipError('TOO_MANY', `El ZIP tiene más de ${MAX_ENTRIES} elementos`);
  if (shift < 0 || cdSize > 64 * 1024 * 1024) throw bad('El ZIP está dañado');
  const cd = await readAt(fh, cdOffset + shift, cdSize);
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const entries: Entry[] = [];
  let links = 0;
  let p = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw bad('El ZIP está dañado');
    const unix = cd.readUInt8(p + 5) === 3;
    const flags = cd.readUInt16LE(p + 8);
    const nameLen = cd.readUInt16LE(p + 28);
    const next = p + 46 + nameLen + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
    const bytes = cd.subarray(p + 46, p + 46 + nameLen);
    let raw: string;
    try {
      raw = utf8.decode(bytes);
    } catch {
      raw = bytes.toString('latin1');
    }
    const mode = unix ? cd.readUInt32LE(p + 38) >>> 16 : 0;
    const e = {
      method: cd.readUInt16LE(p + 10),
      crc: cd.readUInt32LE(p + 16),
      packed: cd.readUInt32LE(p + 20),
      size: cd.readUInt32LE(p + 24),
      offset: cd.readUInt32LE(p + 42),
    };
    zip64Fields(cd.subarray(p + 46 + nameLen, p + 46 + nameLen + cd.readUInt16LE(p + 30)), e);
    e.offset += shift;
    p = next;
    const name = safeEntryName(raw);
    if (!name) continue;
    const type = mode & 0o170000;
    // Enlaces simbólicos y archivos especiales: no se crean.
    if (type && type !== 0o100000 && type !== 0o040000) {
      links++;
      continue;
    }
    if (flags & 1) throw bad('El ZIP está protegido con contraseña');
    const dir = /[/\\]$/.test(raw) || type === 0o040000;
    if (!dir && e.method !== 0 && e.method !== 8) throw bad('El ZIP usa un método de compresión no admitido (use «Deflate»)');
    entries.push({ ...e, name, dir, exec: (mode & 0o100) !== 0 });
  }
  return { entries, links };
}

/** Tamaño declarado del contenido. La extracción nunca escribe más que esto. */
export async function zipSize(file: string): Promise<number> {
  const fh = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw bad('No es un archivo regular');
    return (await directory(fh, st.size)).entries.reduce((n, e) => n + (e.dir ? 0 : e.size), 0);
  } finally {
    await fh.close();
  }
}

/** Extrae `file` dentro de `dest` (carpeta vacía). */
export async function extractZip(
  file: string,
  dest: string,
  maxBytes: number,
  room: (bytes: number) => Promise<void>,
  /** Bytes descomprimidos hasta ahora y en total: base del porcentaje. */
  progress: (done: number, total: number) => void = () => {},
): Promise<{ links: number }> {
  const fh = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw bad('No es un archivo regular');
    const { entries, links } = await directory(fh, st.size);
    const total = entries.reduce((n, e) => n + (e.dir ? 0 : e.size), 0);
    if (total > maxBytes) throw new ZipError('TOO_LARGE', `No hay espacio suficiente: el contenido descomprimido ocupa ${Math.ceil(total / 1048576)} MB y quedan ${Math.floor(maxBytes / 1048576)} MB disponibles`);
    await room(total);
    let written = 0;
    for (const e of entries) {
      const target = path.join(dest, e.name);
      try {
        if (e.dir) {
          await fs.mkdir(target, { recursive: true });
          continue;
        }
        await fs.mkdir(path.dirname(target), { recursive: true });
        const local = await readAt(fh, e.offset, 30);
        if (local.readUInt32LE(0) !== 0x04034b50) throw bad('El ZIP está dañado');
        const start = e.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
        if (start + e.packed > st.size) throw bad('El ZIP está incompleto o dañado');
        let size = 0;
        let crc = -1;
        const check = new Transform({
          transform(chunk: Buffer, _enc, done) {
            size += chunk.length;
            if (size > e.size) return done(bad(`Tamaño incoherente en ${e.name}`));
            for (const b of chunk) crc = CRC_TABLE[(crc ^ b) & 0xff]! ^ (crc >>> 8);
            progress((written += chunk.length), total);
            done(null, chunk);
          },
        });
        const out = createWriteStream(target, { flags: 'wx', mode: e.exec ? 0o750 : 0o640 });
        const source = e.packed ? createReadStream(file, { start, end: start + e.packed - 1 }) : null;
        if (!source) await new Promise<void>((resolve, reject) => out.on('error', reject).end(resolve));
        else if (e.method === 8) await pipeline(source, createInflateRaw(), check, out);
        else await pipeline(source, check, out);
        if (size !== e.size || (crc ^ -1) >>> 0 !== e.crc) throw bad(`El contenido de ${e.name} está dañado`);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'EEXIST' || code === 'ENOTDIR' || code === 'EISDIR') throw bad(`El ZIP tiene entradas repetidas o contradictorias: ${e.name}`);
        if (code?.startsWith('Z_')) throw bad(`El contenido de ${e.name} está dañado`);
        throw err;
      }
    }
    return { links };
  } finally {
    await fh.close();
  }
}
