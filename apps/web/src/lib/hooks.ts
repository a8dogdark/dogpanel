import { useCallback, useEffect, useRef, useState } from 'react';
import type { TaskDTO } from '@dogpanel/shared';
import { api, errorMessage } from './api';

export interface Query<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  reload: () => Promise<void>;
}

/** Carga datos de la API, con recarga manual y opcionalmente periódica. */
export function useQuery<T>(url: string | null, opts: { interval?: number } = {}): Query<T> {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(Boolean(url));
  // Solo se acepta la respuesta de la última petición: una anterior más lenta no pisa a la nueva.
  const latest = useRef(0);

  const reload = useCallback(async () => {
    if (!url) return;
    const seq = ++latest.current;
    setLoading(true);
    try {
      const d = await api.get<T>(url);
      if (seq === latest.current) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (seq === latest.current) setError(errorMessage(e));
    } finally {
      if (seq === latest.current) setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    void reload();
    let t: ReturnType<typeof setInterval> | undefined;
    if (opts.interval) t = setInterval(() => void reload(), opts.interval);
    return () => {
      latest.current++;
      if (t) clearInterval(t);
    };
  }, [reload, opts.interval]);

  return { data, error, loading, reload };
}

/** Espera a que una tarea en segundo plano termine. */
export async function waitForTask(id: string, onUpdate?: (t: TaskDTO) => void, timeoutMs = 6 * 3600_000): Promise<TaskDTO> {
  const start = Date.now();
  let delay = 800;
  while (Date.now() - start < timeoutMs) {
    const t = await api.get<TaskDTO>(`/tasks/${id}`);
    onUpdate?.(t);
    if (t.status === 'succeeded' || t.status === 'failed') return t;
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 1.4, 5000);
  }
  throw new Error('Tiempo de espera agotado para la tarea');
}

export function useLocalStorage<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (nv: T) => {
      setV(nv);
      try {
        localStorage.setItem(key, JSON.stringify(nv));
      } catch {
        /* almacenamiento no disponible */
      }
    },
    [key],
  );
  return [v, set];
}

export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString('es', { dateStyle: 'short', timeStyle: 'short' });
}

export function timeAgo(iso: string | null | undefined): string {
  if (!iso) return '—';
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'hace un momento';
  if (s < 3600) return `hace ${Math.floor(s / 60)} min`;
  if (s < 86400) return `hace ${Math.floor(s / 3600)} h`;
  return `hace ${Math.floor(s / 86400)} d`;
}
