import { ApiError, api, putChunk } from './api';

/**
 * Subida por fragmentos. Solo el fragmento en curso está en memoria, así que sirve para
 * archivos de varios GB; si se corta, volver a elegir el archivo continúa donde quedó.
 */
export interface UploadTarget {
  siteId: string;
  path: string;
  overwrite: boolean;
}

const RETRIES = 5;
/** Fallos pasajeros: se reintenta el mismo fragmento. */
const transient = (e: unknown) => e instanceof ApiError && (e.status === 0 || e.status === 429 || (e.status >= 500 && e.status !== 507) || e.code === 'CHECKSUM' || e.code === 'OFFSET');

async function sha256(data: ArrayBuffer): Promise<string | null> {
  // Solo disponible en contextos seguros (el panel se sirve por HTTPS).
  if (!globalThis.crypto?.subtle) return null;
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (b) => b.toString(16).padStart(2, '0')).join('');
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function uploadFile(file: File, target: UploadTarget, onProgress: (sent: number) => void, signal: AbortSignal): Promise<void> {
  const start = await api.post<{ id: string; received: number; chunkSize: number }>('/files/uploads', {
    ...target,
    name: file.name,
    size: file.size,
    fingerprint: String(file.lastModified),
  });
  const url = `/files/uploads/${start.id}`;
  let offset = start.received;
  let failures = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      onProgress(offset);
      try {
        const data = await file.slice(offset, offset + start.chunkSize).arrayBuffer();
        const r = await putChunk<{ received: number; done: boolean }>(`${url}?offset=${offset}`, data, await sha256(data), (n) => onProgress(offset + n), signal);
        offset = r.received;
        failures = 0;
        if (r.done) return onProgress(file.size);
      } catch (e) {
        if (signal.aborted || !transient(e) || ++failures > RETRIES) throw e;
        await wait((e as ApiError).status === 429 ? 15_000 : 1000 * failures);
        offset = (await api.get<{ received: number }>(url).catch(() => ({ received: offset }))).received;
      }
    }
  } catch (e) {
    if (signal.aborted) await api.del(url).catch(() => undefined);
    throw e;
  }
}
