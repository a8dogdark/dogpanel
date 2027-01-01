import { spawn } from 'node:child_process';
import { AgentError, type Ctx } from './context.js';
import { siteFsOp, SiteFsError, type ExtractProgress, type SiteFsOp } from './sitefs.js';

export const HELPER_FLAG = '--site-fs';
/** Línea de avance que el auxiliar intercala en stderr. */
const PROGRESS = '\x01P ';

interface Reply {
  ok: boolean;
  data?: unknown;
  code?: string;
  message?: string;
}

function toReply(e: unknown): Reply {
  if (e instanceof SiteFsError) return { ok: false, code: e.code, message: e.message };
  const code = (e as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EPERM') return { ok: false, code: 'PERMISSION_DENIED', message: 'El usuario del sitio no tiene permiso sobre esa ruta' };
  if (code === 'ENOSPC' || code === 'EDQUOT') return { ok: false, code: 'NO_SPACE', message: 'No queda espacio en el disco' };
  if (code === 'ENOENT') return { ok: false, code: 'NOT_FOUND', message: 'No encontrado' };
  return { ok: false, code: 'FS_ERROR', message: e instanceof Error ? e.message : String(e) };
}

/** Modo auxiliar (ya sin privilegios): lee la operación por stdin y responde por stdout. */
export async function runSiteFsHelper(root: string): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  let reply: Reply;
  try {
    process.umask(0o027);
    reply = { ok: true, data: await siteFsOp(root, JSON.parse(Buffer.concat(chunks).toString('utf8')) as SiteFsOp, (p) => process.stderr.write(`${PROGRESS}${JSON.stringify(p)}\n`)) };
  } catch (e) {
    reply = toReply(e);
  }
  process.stdout.write(JSON.stringify(reply));
}

async function idOf(ctx: Ctx, flag: '-u' | '-g', user: string): Promise<number> {
  const r = await ctx.exec.run('id', [flag, user]);
  const n = Number(r.stdout.trim());
  if (!Number.isInteger(n) || n <= 0) throw new AgentError('NO_SITE_USER', `El usuario ${user} del sitio no existe`);
  return n;
}

/** Ejecuta una operación de archivos con la identidad del usuario del sitio. */
export async function asSite<T>(ctx: Ctx, slug: string, q: SiteFsOp, onProgress?: (p: ExtractProgress) => void): Promise<T> {
  const root = ctx.siteDir(slug);
  let reply: Reply;
  // Sandbox y desarrollo: no hay usuarios de sitio ni privilegios que soltar.
  if (ctx.config.mode !== 'production' || process.getuid?.() !== 0) {
    try {
      reply = { ok: true, data: await siteFsOp(root, q, onProgress) };
    } catch (e) {
      reply = toReply(e);
    }
  } else {
    const user = ctx.siteUser(slug);
    const uid = await idOf(ctx, '-u', user);
    const gid = await idOf(ctx, '-g', user);
    reply = await new Promise<Reply>((resolve, reject) => {
      // Node vacía los grupos suplementarios al cambiar de uid/gid siendo root.
      const child = spawn(process.execPath, [...process.execArgv, process.argv[1]!, HELPER_FLAG, root], {
        uid,
        gid,
        cwd: root,
        env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 6 * 3600_000,
      });
      const out: Buffer[] = [];
      let err = '';
      let line = '';
      child.stdout.on('data', (d: Buffer) => out.push(d));
      child.stderr.on('data', (d: Buffer) => {
        const lines = (line + d.toString()).split('\n');
        line = lines.pop()!.slice(-2000);
        for (const l of lines) {
          if (!l.startsWith(PROGRESS)) err = `${err}${l}\n`.slice(-2000);
          else onProgress?.(JSON.parse(l.slice(PROGRESS.length)) as ExtractProgress);
        }
      });
      child.on('error', reject);
      child.stdin.on('error', () => {});
      child.on('close', () => {
        try {
          resolve(JSON.parse(Buffer.concat(out).toString('utf8')) as Reply);
        } catch {
          reject(new AgentError('FS_HELPER', `No se pudo operar como ${user}: ${`${err}${line}`.trim().slice(-300) || 'sin respuesta'}`));
        }
      });
      child.stdin.end(JSON.stringify(q));
    });
  }
  if (!reply.ok) throw new AgentError(reply.code ?? 'FS_ERROR', reply.message ?? 'Error de archivos');
  return reply.data as T;
}
