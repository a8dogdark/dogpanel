import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { OperationEvent, OperationStage } from '@dogpanel/shared';

/**
 * Registro de las operaciones largas. Cada una tiene un fichero JSON por líneas en el que se
 * anota lo que ocurre según ocurre; la API lo va leyendo. Sobrevive a reinicios de la API.
 */

/** Registros que se conservan (los más antiguos se borran). */
const KEEP = 500;
const MAX_EVENTS = 20_000;

export function operationsDir(stateDir: string): string {
  return path.join(stateDir, 'operations');
}

const eventsFile = (stateDir: string, id: string) => path.join(operationsDir(stateDir), `${id}.jsonl`);

/** Quita colores y caracteres de control y oculta credenciales que pudiera imprimir una orden. */
export function sanitize(text: string): string {
  return (
    text
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, '')
      .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
      .replace(/\b(password|passwd|contraseña|secret|token|blowfish_secret)(["']?\s*[=:]\s*)\S+/gi, '$1$2[oculto]')
      .replace(/(:\/\/[^/\s:@]+:)[^@\s]+@/g, '$1[oculto]@')
      .replace(/(IDENTIFIED BY\s+|PASSWORD\s+)'[^']*'/gi, "$1'[oculto]'")
      .slice(0, 2000)
  );
}

export class Operation {
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  stage: OperationStage = 'preparing';
  /** Líneas de error vistas y último código de salida distinto de cero. */
  readonly errors: string[] = [];
  exitCode: number | null = null;
  /** Valores que nunca deben quedar escritos, aunque un instalador los repita en su salida. */
  private readonly secrets = new Set<string>();

  hide(...values: string[]): void {
    for (const v of values) if (v.length >= 4) this.secrets.add(v);
  }

  scrub(text: string): string {
    for (const s of this.secrets) text = text.split(s).join('[oculto]');
    return text;
  }

  private constructor(
    private readonly file: string,
  ) {}

  static async create(stateDir: string, id: string): Promise<Operation> {
    const dir = operationsDir(stateDir);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await prune(dir);
    const file = eventsFile(stateDir, id);
    await fs.writeFile(file, '', { mode: 0o600 });
    return new Operation(file);
  }

  emit(message: string, extra: { level?: OperationEvent['level']; stage?: OperationStage; percent?: number | null; exitCode?: number | null } = {}): void {
    if (extra.stage) this.stage = extra.stage;
    const final = this.stage === 'completed' || this.stage === 'failed';
    if (this.seq >= MAX_EVENTS && !final) return;
    const event: OperationEvent = {
      seq: ++this.seq,
      ts: new Date().toISOString(),
      level: extra.level ?? 'info',
      stage: this.stage,
      message: sanitize(this.scrub(message)),
      percent: extra.percent ?? null,
      ...(extra.exitCode === undefined ? {} : { exitCode: extra.exitCode }),
    };
    this.queue = this.queue.then(() => fs.appendFile(this.file, `${JSON.stringify(event)}\n`)).catch(() => {});
  }

  /** Espera a que lo anotado esté en disco. */
  async flush(): Promise<void> {
    await this.queue;
  }
}

export async function readEvents(stateDir: string, id: string, after: number): Promise<{ exists: boolean; events: OperationEvent[] }> {
  const text = await fs.readFile(eventsFile(stateDir, id), 'utf8').catch(() => null);
  if (text === null) return { exists: false, events: [] };
  const events: OperationEvent[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line) as OperationEvent;
      if (e.seq > after) events.push(e);
    } catch {
      /* línea a medio escribir: se leerá en la siguiente consulta */
      break;
    }
    if (events.length >= 1000) break;
  }
  return { exists: true, events };
}

async function prune(dir: string): Promise<void> {
  const files = await Promise.all(
    (await fs.readdir(dir).catch(() => [] as string[])).map(async (name) => ({ name, at: (await fs.stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? 0 })),
  );
  for (const f of files.sort((a, b) => b.at - a.at).slice(KEEP)) await fs.rm(path.join(dir, f.name), { force: true });
}

/** Si el agente se reinició a media operación, su registro no debe quedar "en curso" para siempre. */
export async function closeInterrupted(stateDir: string): Promise<void> {
  const dir = operationsDir(stateDir);
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith('.jsonl')) continue;
    const { events } = await readEvents(stateDir, name.slice(0, -6), 0);
    let last = events.at(-1);
    // readEvents entrega de mil en mil.
    for (let more = events; more.length === 1000; ) {
      more = (await readEvents(stateDir, name.slice(0, -6), last!.seq)).events;
      last = more.at(-1) ?? last;
    }
    if (!last || last.stage === 'completed' || last.stage === 'failed') continue;
    const event: OperationEvent = {
      seq: last.seq + 1,
      ts: new Date().toISOString(),
      level: 'error',
      stage: 'failed',
      message: 'El agente se reinició y se perdió el seguimiento de esta instalación. Compruebe su estado en Software.',
      percent: null,
      exitCode: null,
    };
    await fs.appendFile(path.join(dir, name), `${JSON.stringify(event)}\n`);
  }
}

// ---------- Turno único para el gestor de paquetes ----------

/** En curso y en espera, por orden de llegada. */
const queue: string[] = [];
let tail: Promise<unknown> = Promise.resolve();

/** APT y DNF no admiten dos instalaciones a la vez: la segunda espera su turno y lo dice. */
export async function withPackageLock<T>(op: Operation | undefined, label: string, fn: () => Promise<T>): Promise<T> {
  if (queue.length) op?.emit(`En espera: se está instalando ${queue[0]}`, { stage: 'waiting' });
  queue.push(label);
  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>((r) => (release = r));
  await previous;
  try {
    return await fn();
  } finally {
    queue.shift();
    release();
  }
}

/** Borra el registro de operaciones cuya tarea se eliminó del historial. */
export async function deleteEvents(stateDir: string, ids: string[]): Promise<{ deleted: number }> {
  let deleted = 0;
  for (const id of ids) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) continue;
    await fs.unlink(eventsFile(stateDir, id)).then(() => deleted++, () => {});
  }
  return { deleted };
}
