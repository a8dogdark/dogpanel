import { promises as fs } from 'node:fs';
import path from 'node:path';
import { ensureDir, type Ctx } from './context.js';
import { atomicWrite, readIfExists } from './fsutil.js';
import { asSite } from './sitefs-run.js';
import * as sites from './handlers/sites.js';

/**
 * Cuota de disco durante las sesiones SFTP. internal-sftp escribe directamente en el disco, sin
 * pasar por el panel, así que:
 *  1. el tamaño máximo de archivo de cada usuario SFTP es el espacio libre de su cuenta: lo fija
 *     pam_limits al iniciar sesión y prlimit durante ella (lo aplica el núcleo);
 *  2. con una sesión abierta se vuelve a medir el consumo y, si varias escrituras juntas rebasan
 *     la cuota, se cierran las sesiones que escriben y se borra lo que subieron desde la última
 *     medición correcta, aunque entretanto hayan terminado. Quien solo lista o borra no se corta.
 */
export interface GuardAccount {
  id: string;
  quotaBytes: number;
  slugs: string[];
  users: string[];
}

export interface SftpSession {
  pid: number;
  user: string;
  startedAt: number;
}

const file = (ctx: Ctx) => path.join(ctx.config.stateDir, 'sftp-guard.json');
const LIMITS_FILE = '/etc/security/limits.d/90-dogpanel-sftp.conf';
/** sshd aplica el límite a su propio proceso: por debajo de esto no podría registrar la sesión. */
const MIN_LOGIN_LIMIT_KB = 1024;
/**
 * Sin sesiones, el espacio libre se vuelve a medir cada pocos segundos (el cliente pudo borrar
 * algo y volver a entrar); en cuentas grandes, que tardan más en medirse, se espacia.
 */
const idleRefresh = (tookMs: number) => Math.min(60_000, Math.max(5000, tookMs * 50));

interface Measure {
  free: number;
  /** Cuándo toca volver a medir si no hay sesiones. */
  next: number;
  busy: boolean;
}
const measured = new Map<string, Measure>();
/** Lo que tardó la última medición del disco: marca cuánto espaciar la siguiente. */
let walkMs = 0;
/** Archivos nuevos vistos escribiéndose por SFTP y aún no confirmados dentro de la cuota. */
const pending = new Map<string, Map<string, { slug: string; rel: string }>>();

async function writeLoginLimits(ctx: Ctx, accounts: GuardAccount[]): Promise<void> {
  const lines = ['# Generado por DOGPANEL: cuota de disco al iniciar sesión SFTP. No editar.'];
  for (const a of accounts) {
    const free = measured.get(a.id)?.free;
    if (free === undefined) continue;
    for (const user of a.users) lines.push(`${user} - fsize ${Math.max(MIN_LOGIN_LIMIT_KB, Math.floor(free / 1024))}`);
  }
  const target = ctx.sys(LIMITS_FILE);
  const text = `${lines.join('\n')}\n`;
  if ((await readIfExists(target)) === text) return;
  await ensureDir(path.dirname(target));
  // Sin fsync: con subidas en curso tardaría segundos y la vigilancia no puede esperar. El archivo
  // se regenera solo, y el cambio por renombrado evita que sshd lea uno a medias.
  await fs.writeFile(`${target}.tmp`, text, { mode: 0o644 });
  await fs.rename(`${target}.tmp`, target);
}

export async function configure(ctx: Ctx, p: { accounts: GuardAccount[] }): Promise<{ accounts: number }> {
  await ensureDir(ctx.config.stateDir, 0o700);
  const text = JSON.stringify(p.accounts);
  const changed = (await readIfExists(file(ctx))) !== text;
  if (changed) await atomicWrite(file(ctx), text, 0o600);
  // Lista vacía: no queda ningún límite que aplicar.
  if (!p.accounts.length) await writeLoginLimits(ctx, []);
  // La primera pasada tras un cambio vuelve a medir todas las cuentas. La API repite la llamada
  // cada minuto: sin cambios no se olvida lo que se está vigilando.
  if (changed) for (const m of measured.values()) Object.assign(m, { next: 0, busy: true });
  return { accounts: p.accounts.length };
}

/** sshd pone en el título del proceso «sshd: usuario@internal-sftp» (sshd-session en 9.8+). */
export function sftpUserOf(cmdline: string): string | null {
  return /^sshd(?:-session)?: ([a-z_][a-z0-9_-]*)@internal-sftp/.exec(cmdline.replace(/\0+/g, ' ').trim())?.[1] ?? null;
}

/** Momento de arranque de un proceso: campo 22 de /proc/<pid>/stat, en ticks (100 por segundo) desde el arranque. */
export function processStart(stat: string, procStat: string): number {
  const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  const boot = Number(/^btime (\d+)$/m.exec(procStat)?.[1]);
  // Sin dato fiable no se atribuye ningún archivo a la sesión (no se borra nada).
  return Number.isFinite(ticks) && boot > 0 ? boot * 1000 + ticks * 10 : Number.MAX_SAFE_INTEGER;
}

async function findSessions(): Promise<SftpSession[]> {
  const out: SftpSession[] = [];
  const procStat = await fs.readFile('/proc/stat', 'utf8').catch(() => '');
  for (const name of await fs.readdir('/proc').catch(() => [] as string[])) {
    if (!/^\d+$/.test(name)) continue;
    const user = sftpUserOf(await fs.readFile(`/proc/${name}/cmdline`, 'utf8').catch(() => ''));
    if (!user) continue;
    const stat = await fs.readFile(`/proc/${name}/stat`, 'utf8').catch(() => '');
    if (stat) out.push({ pid: Number(name), user, startedAt: processStart(stat, procStat) });
  }
  return out;
}

/** Archivos abiertos para escritura por un proceso. */
async function openForWrite(pid: number): Promise<string[]> {
  const out: string[] = [];
  for (const fd of await fs.readdir(`/proc/${pid}/fd`).catch(() => [] as string[])) {
    const info = await fs.readFile(`/proc/${pid}/fdinfo/${fd}`, 'utf8').catch(() => '');
    const flags = parseInt(/^flags:\s*(\d+)/m.exec(info)?.[1] ?? '0', 8);
    if ((flags & 3) === 0) continue;
    const target = await fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
    // Dentro del chroot el núcleo sigue dando la ruta real.
    if (target.startsWith('/')) out.push(target);
  }
  return out;
}

export interface GuardDeps {
  sessions(): Promise<SftpSession[]>;
  usage(ctx: Ctx, slug: string, watch?: Map<string, number>): Promise<number>;
  limit(ctx: Ctx, pid: number, bytes: number): Promise<void>;
  /** Detiene la sesión para que no abra nada más mientras se mira qué escribía. */
  freeze(pid: number): void;
  resume(pid: number): void;
  kill(pid: number): void;
  writing(pid: number): Promise<string[]>;
}

function signal(pid: number, name: NodeJS.Signals): void {
  try {
    process.kill(pid, name);
  } catch {
    /* la sesión ya terminó */
  }
}

/** Apunta los archivos que esta sesión ha creado y tiene abiertos. Un archivo anterior del cliente no se borra. */
async function track(ctx: Ctx, a: GuardAccount, s: SftpSession, open: string[], into: Map<string, { slug: string; rel: string }>): Promise<void> {
  for (const target of open) {
    for (const slug of a.slugs) {
      const root = ctx.siteDir(slug);
      if (!target.startsWith(root + path.sep)) continue;
      const born = (await fs.lstat(target).catch(() => null))?.birthtimeMs ?? 0;
      if (born >= s.startedAt - 2000) into.set(target, { slug, rel: path.relative(root, target) });
    }
  }
}

const REAL: GuardDeps = {
  sessions: findSessions,
  usage: async (ctx, slug, watch) => (await sites.usage(ctx, { slug }, watch)).bytes,
  limit: async (ctx, pid, bytes) => {
    await ctx.exec.run('prlimit', ['--pid', String(pid), `--fsize=${bytes}:${bytes}`], { mutating: true, allowFailure: true });
  },
  freeze: (pid) => signal(pid, 'SIGSTOP'),
  resume: (pid) => signal(pid, 'SIGCONT'),
  kill: (pid) => signal(pid, 'SIGKILL'),
  writing: openForWrite,
};

/** Una pasada. Devuelve las cuentas en las que se cortaron sesiones. */
export async function enforce(ctx: Ctx, deps: GuardDeps = REAL): Promise<string[]> {
  const text = await readIfExists(file(ctx));
  if (!text) return [];
  const accounts = JSON.parse(text) as GuardAccount[];
  const sessions = await deps.sessions();
  const cut: string[] = [];
  for (const a of accounts) {
    const mine = sessions.filter((s) => a.users.includes(s.user));
    const last = measured.get(a.id);
    // Sin sesiones solo se refresca de vez en cuando, y justo al cerrarse la última.
    if (!mine.length && last && !last.busy && Date.now() < last.next) continue;
    const fresh = pending.get(a.id) ?? new Map<string, { slug: string; rel: string }>();
    pending.set(a.id, fresh);
    const open = new Map<number, string[]>();
    const watch = new Map<string, number>();
    for (const s of mine) {
      const files = await deps.writing(s.pid);
      open.set(s.pid, files);
      for (const f of files) watch.set(f, 0);
      await track(ctx, a, s, files, fresh);
    }
    const started = Date.now();
    let used = 0;
    for (const slug of a.slugs) used += await deps.usage(ctx, slug, watch);
    walkMs = Math.max(walkMs, Date.now() - started);
    const free = Math.max(0, a.quotaBytes - used);
    measured.set(a.id, { free, next: Date.now() + idleRefresh(Date.now() - started), busy: mine.length > 0 });
    if (used <= a.quotaBytes) {
      // Lo que ya se cerró cabía en la cuota: queda confirmado.
      for (const target of fresh.keys()) if (![...open.values()].some((files) => files.includes(target))) fresh.delete(target);
      // El tope es por archivo: lo que ya lleva escrito el que está subiendo no se descuenta dos veces.
      for (const s of mine) await deps.limit(ctx, s.pid, free + Math.max(0, ...(open.get(s.pid) ?? []).map((f) => watch.get(f) ?? 0)));
      continue;
    }
    const writers: number[] = [];
    for (const s of mine) {
      deps.freeze(s.pid);
      const files = await deps.writing(s.pid);
      await track(ctx, a, s, files, fresh);
      if (files.length || open.get(s.pid)?.length) {
        writers.push(s.pid);
        deps.kill(s.pid);
      } else {
        // Ya sin sitio: puede seguir borrando, pero no escribir.
        await deps.limit(ctx, s.pid, 0);
        deps.resume(s.pid);
      }
    }
    if (writers.length || fresh.size) cut.push(a.id);
    // Con la identidad del sitio: un enlace colocado a mitad no permite borrar fuera.
    for (const f of fresh.values()) await asSite(ctx, f.slug, { op: 'remove', path: f.rel }).catch(() => {});
    fresh.clear();
    // Tras cortar o borrar, el espacio libre ha cambiado: se vuelve a medir en la siguiente pasada.
    measured.set(a.id, { free, next: 0, busy: true });
  }
  await writeLoginLimits(ctx, accounts);
  return cut;
}

/** Revisa cada segundo (cuatro veces por segundo con sesiones); sin ellas solo mira la lista de procesos. */
export function startSftpGuard(ctx: Ctx, log: (msg: string) => void): () => void {
  let timer: NodeJS.Timeout;
  let stopped = false;
  const tick = async () => {
    walkMs = 0;
    try {
      for (const id of await enforce(ctx)) log(`SFTP: sesiones cerradas, la cuenta ${id} superó su cuota de disco`);
    } catch (e) {
      log(`Vigilancia SFTP: ${e instanceof Error ? e.message : e}`);
    }
    const busy = [...measured.values()].some((m) => m.busy);
    // En árboles enormes se espacia para no acaparar el disco.
    const delay = busy ? Math.max(200, walkMs) : Math.max(1000, walkMs * 4);
    if (!stopped) timer = setTimeout(() => void tick(), Math.min(15_000, delay));
  };
  timer = setTimeout(() => void tick(), 1000);
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
