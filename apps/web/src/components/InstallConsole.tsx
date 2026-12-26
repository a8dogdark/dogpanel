import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { OperationEvent, OperationStage, TaskDTO } from '@dogpanel/shared';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { Badge, Button, StatusBadge } from './ui';

/** Tareas con registro de instalación. */
export const LOGGED_TASKS = ['software.install', 'apps.dependencies', 'webapps.install', 'webapps.update', 'updates.check', 'updates.apply'];

const STAGES: Record<OperationStage, string> = {
  preparing: 'Preparando instalación',
  waiting: 'En espera de otra operación',
  downloading: 'Descargando paquetes',
  installing: 'Instalando paquetes y dependencias',
  configuring: 'Configurando componentes',
  starting: 'Iniciando servicios',
  verifying: 'Verificando instalación',
  completed: 'Instalación completada',
  failed: 'Instalación fallida',
};
const ORDER = Object.keys(STAGES) as OperationStage[];
const MAX_LINES = 3000;

const ConsoleContext = createContext<(taskId: string) => void>(() => {});
/** Abre la consola de una instalación. Cerrarla no cancela nada. */
export const useInstallConsole = () => useContext(ConsoleContext);

/** Sigue una tarea por SSE; al reconectar pide solo lo posterior al último evento recibido. */
function useTaskStream(taskId: string) {
  const [events, setEvents] = useState<OperationEvent[]>([]);
  const [task, setTask] = useState<TaskDTO | null>(null);
  const [connected, setConnected] = useState(false);
  const [ended, setEnded] = useState(false);
  const last = useRef(0);

  useEffect(() => {
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    let pending: OperationEvent[] = [];
    let flush: ReturnType<typeof setTimeout> | undefined;
    last.current = 0;
    setEvents([]);
    setTask(null);
    setEnded(false);

    const connect = () => {
      source = new EventSource(`/api/tasks/${taskId}/stream?after=${last.current}`);
      source.onopen = () => setConnected(true);
      source.onmessage = (m) => {
        const e = JSON.parse(m.data as string) as OperationEvent;
        if (e.seq <= last.current) return;
        last.current = e.seq;
        pending.push(e);
        // Se agrupan para no repintar miles de veces con un apt muy hablador.
        flush ??= setTimeout(() => {
          const batch = pending;
          pending = [];
          flush = undefined;
          setEvents((all) => [...all, ...batch].slice(-MAX_LINES));
        }, 150);
      };
      source.addEventListener('task', (m) => setTask(JSON.parse((m as MessageEvent).data as string) as TaskDTO));
      source.addEventListener('end', () => {
        stopped = true;
        setConnected(false);
        // Lo pendiente de pintar va antes que el aviso de fin.
        clearTimeout(flush);
        flush = undefined;
        const batch = pending;
        pending = [];
        setEvents((all) => [...all, ...batch].slice(-MAX_LINES));
        setEnded(true);
        source?.close();
      });
      source.onerror = () => {
        setConnected(false);
        // Con un error HTTP el navegador no reintenta solo.
        if (!stopped && source?.readyState === EventSource.CLOSED) retry = setTimeout(connect, 3000);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(flush);
      source?.close();
    };
  }, [taskId]);

  return { events, task, connected, ended };
}

function ConsolePanel({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const { events, task, connected, ended } = useTaskStream(taskId);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [events]);

  const last = events.at(-1);
  const finished = task !== null && task.status !== 'running' && task.status !== 'queued';
  const stage: OperationStage = finished ? (task.status === 'succeeded' ? 'completed' : 'failed') : (last?.stage ?? 'preparing');
  // Solo APT da porcentajes; si la última línea no lo trae, la barra es indeterminada.
  const percent = finished ? 100 : ([...events].reverse().slice(0, 5).find((e) => e.percent !== null && e.stage === stage)?.percent ?? null);
  const system = events.find((e) => e.message.startsWith('Sistema: '))?.message.slice(9);
  const seen = new Set(events.map((e) => e.stage));

  return (
    <section className="console" role="dialog" aria-label="Consola de instalación">
      <header className="console__head">
        <div>
          <strong>{task?.title ?? 'Instalación'}</strong>
          {system && <div className="small muted">{system}</div>}
        </div>
        <Button variant="ghost" icon="x" onClick={onClose} aria-label="Cerrar la consola" title="Cerrar (la instalación continúa)" />
      </header>
      <div className="console__status" aria-live="polite">
        <Badge tone={stage === 'failed' ? 'danger' : stage === 'completed' ? 'ok' : stage === 'waiting' ? 'warn' : 'info'}>{STAGES[stage]}</Badge>
        {percent !== null && !finished && <span className="small">{percent} %</span>}
        {!finished && !connected && <Badge tone="warn">Reconectando…</Badge>}
      </div>
      <div className={`progress ${percent === null ? 'progress--busy' : ''}`} role="progressbar" aria-label="Progreso" {...(percent === null ? {} : { 'aria-valuenow': percent, 'aria-valuemin': 0, 'aria-valuemax': 100 })}>
        <div className={`progress__fill ${stage === 'failed' ? 'progress__fill--failed' : ''}`} style={percent === null ? undefined : { width: `${percent}%` }} />
      </div>
      <div className="console__stages small">
        {ORDER.filter((s) => seen.has(s)).map((s) => (
          <span key={s} className={s === stage ? 'console__stage--now' : 'muted'}>
            {STAGES[s]}
          </span>
        ))}
      </div>
      <div
        ref={log}
        className="console__log"
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {events.length === 0 && <div className="console__line">{ended ? 'Esta tarea no tiene registro guardado.' : 'Esperando las primeras líneas…'}</div>}
        {events.map((e) => (
          <div key={e.seq} className={`console__line console__line--${e.level}`}>
            <time>{new Date(e.ts).toLocaleTimeString()}</time>
            <span>{e.message}</span>
          </div>
        ))}
      </div>
      {finished && (
        <div className={`console__result console__result--${task.status === 'succeeded' ? 'ok' : 'failed'}`}>
          {task.status === 'succeeded' ? 'Instalación completada correctamente.' : (task.error ?? 'La instalación falló.')}
        </div>
      )}
    </section>
  );
}

export function InstallConsoleProvider({ children }: { children: ReactNode }) {
  const { can } = useAuth();
  const [open, setOpen] = useState<string | null>(null);
  const [running, setRunning] = useState<TaskDTO[]>([]);
  const allowed = can('tasks:read');

  const refresh = useCallback(async () => {
    const tasks = await api.get<TaskDTO[]>('/tasks').catch(() => null);
    if (tasks) setRunning(tasks.filter((t) => t.status === 'running' && LOGGED_TASKS.includes(t.type)));
  }, []);

  // Instalaciones en curso (también tras recargar la página o las que inició otra sesión).
  useEffect(() => {
    if (!allowed) return;
    void refresh();
    const timer = setInterval(() => void refresh(), 5000);
    return () => clearInterval(timer);
  }, [allowed, refresh]);

  const show = useCallback(
    (taskId: string) => {
      setOpen(taskId);
      void refresh();
    },
    [refresh],
  );
  const others = useMemo(() => running.filter((t) => t.id !== open), [running, open]);

  return (
    <ConsoleContext.Provider value={show}>
      {children}
      <div className="console-dock">
        {others.length > 0 && (
          <div className="console-dock__chips">
            {others.map((t) => (
              <button key={t.id} type="button" className="console-dock__chip" onClick={() => setOpen(t.id)}>
                <StatusBadge status="running" /> {t.title}
              </button>
            ))}
          </div>
        )}
        {open && <ConsolePanel key={open} taskId={open} onClose={() => setOpen(null)} />}
      </div>
    </ConsoleContext.Provider>
  );
}
