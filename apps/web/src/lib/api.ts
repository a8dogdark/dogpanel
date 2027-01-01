/**
 * Cliente HTTP de la API. Envía la cookie de sesión (same-origin), añade el
 * token CSRF a las peticiones mutantes y normaliza los errores.
 */

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

let csrfToken: string | null = null;
let onUnauthenticated: (() => void) | null = null;

export function setCsrfToken(t: string | null) {
  csrfToken = t;
}
export function setUnauthenticatedHandler(fn: () => void) {
  onUnauthenticated = fn;
}

async function request<T>(method: string, url: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  const isForm = body instanceof FormData;
  if (body !== undefined && !isForm) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken;
  const res = await fetch(`/api${url}`, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : isForm ? (body as FormData) : JSON.stringify(body),
    ...init,
  });
  if (res.status === 401 && !url.startsWith('/auth/login')) {
    onUnauthenticated?.();
  }
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok) {
    if (type.includes('application/json')) {
      const j = (await res.json()) as { error?: { code: string; message: string; details?: unknown } };
      throw new ApiError(res.status, j.error?.code ?? 'ERROR', j.error?.message ?? res.statusText, j.error?.details);
    }
    throw new ApiError(res.status, 'HTTP', `${res.status} ${res.statusText}`);
  }
  if (type.includes('application/json')) return (await res.json()) as T;
  return (await res.text()) as unknown as T;
}

/** fetch no informa del avance de una subida: se usa XMLHttpRequest. */
function uploadWithProgress<T>(url: string, form: FormData, onProgress: (percent: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api${url}`);
    xhr.setRequestHeader('accept', 'application/json');
    if (csrfToken) xhr.setRequestHeader('x-csrf-token', csrfToken);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onerror = () => reject(new ApiError(0, 'NETWORK', 'Se cortó la conexión durante la subida'));
    xhr.onload = () => {
      if (xhr.status === 401) onUnauthenticated?.();
      type Body = { error?: { code: string; message: string } } | null;
      let body = null as Body;
      try {
        body = JSON.parse(xhr.responseText) as Body;
      } catch {
        /* respuesta de nginx sin JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as T);
      else reject(new ApiError(xhr.status, body?.error?.code ?? 'HTTP', body?.error?.message ?? (xhr.status === 413 ? 'El archivo supera el tamaño máximo de subida' : `Error ${xhr.status}`)));
    };
    xhr.send(form);
  });
}

/** Envía un fragmento de archivo, con avance y posibilidad de cancelar. */
export function putChunk<T>(url: string, data: ArrayBuffer, sha256: string | null, onProgress: (bytes: number) => void, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('PUT', `/api${url}`);
    xhr.setRequestHeader('accept', 'application/json');
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    if (sha256) xhr.setRequestHeader('x-chunk-sha256', sha256);
    if (csrfToken) xhr.setRequestHeader('x-csrf-token', csrfToken);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onerror = () => reject(new ApiError(0, 'NETWORK', 'Se cortó la conexión durante la subida'));
    xhr.onabort = () => reject(new ApiError(0, 'ABORTED', 'Subida cancelada'));
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    xhr.onload = () => {
      if (xhr.status === 401) onUnauthenticated?.();
      let body = null as { error?: { code: string; message: string } } | null;
      try {
        body = JSON.parse(xhr.responseText) as typeof body;
      } catch {
        /* respuesta de nginx sin JSON */
      }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body as T);
      else reject(new ApiError(xhr.status, body?.error?.code ?? 'HTTP', body?.error?.message ?? `Error ${xhr.status}`));
    };
    signal.addEventListener('abort', abort);
    xhr.send(data);
  });
}

export const api = {
  get: <T>(url: string) => request<T>('GET', url),
  post: <T>(url: string, body: unknown = {}) => request<T>('POST', url, body),
  put: <T>(url: string, body: unknown = {}) => request<T>('PUT', url, body),
  patch: <T>(url: string, body: unknown = {}) => request<T>('PATCH', url, body),
  del: <T>(url: string, body?: unknown) => request<T>('DELETE', url, body),
  upload: <T>(url: string, form: FormData, onProgress?: (percent: number) => void) =>
    onProgress ? uploadWithProgress<T>(url, form, onProgress) : request<T>('POST', url, form),
};

export function qs(params: Record<string, string | number | boolean | null | undefined>): string {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== null && v !== undefined) s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : '';
}

export function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
