import { createHash, randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Role, TaskDTO } from '@dogpanel/shared';
import type { Db } from '../db.js';

// ───────────────────────────── Sesiones ─────────────────────────────

export interface SessionUser {
  id: string;
  username: string;
  role: Role;
  mustChangePassword: boolean;
  /** Permisos marcados (solo rol staff). Se leen en cada petición: un cambio se aplica al instante. */
  adminPermissions: string[];
  /** Cuenta de hosting (solo rol client). */
  accountId: string | null;
  accountStatus: 'active' | 'suspended' | 'pending_payment' | null;
}

export interface SessionInfo {
  id: string;
  csrfToken: string;
  user: SessionUser;
  /** Ha superado el segundo factor. Sin esto la sesión solo sirve para completarlo. */
  mfaOk: boolean;
  /** El usuario ya tiene un autenticador registrado. */
  enrolled: boolean;
}

/** Vida de la sesión que solo ha pasado la contraseña. */
const PENDING_MINUTES = 10;

export const sessionCookie = (cfg: { cookieSecure: boolean; sessionTtlHours: number }) => ({
  httpOnly: true,
  secure: cfg.cookieSecure,
  sameSite: 'strict' as const,
  path: '/',
  maxAge: cfg.sessionTtlHours * 3600,
});

export const SESSION_COOKIE = 'dp_session';

/**
 * Petición llegada por el portal público (puerto 443). Nginx escribe la cabecera en ese servidor y la
 * borra en el del panel. Allí solo se admiten cuentas de cliente: la administración no se publica.
 */
export const fromPortal = (req: Pick<FastifyRequest, 'headers'>): boolean => req.headers['x-dogpanel-portal'] === 'public';
/** Las cookies no distinguen puertos: sin nombres distintos, una sesión pisaría a la otra. */
export const cookieName = (req: Pick<FastifyRequest, 'headers'>): string => (fromPortal(req) ? 'dp_portal' : SESSION_COOKIE);

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export async function createSession(
  db: Db,
  userId: string,
  ip: string | null,
  userAgent: string | null,
  ttlHours: number,
  mfaOk = false,
): Promise<{ token: string; csrfToken: string }> {
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(24).toString('base64url');
  await db.query(
    `INSERT INTO sessions (id, user_id, csrf_token, ip, user_agent, expires_at, mfa_ok)
     VALUES ($1, $2, $3, $4, $5, now() + ($6::text || ' minutes')::interval, $7)`,
    [hashToken(token), userId, csrfToken, ip, userAgent?.slice(0, 300) ?? null, String(mfaOk ? ttlHours * 60 : PENDING_MINUTES), mfaOk],
  );
  return { token, csrfToken };
}

export async function loadSession(db: Db, token: string, idleMinutes: number): Promise<SessionInfo | null> {
  if (!token || token.length > 100) return null;
  const id = hashToken(token);
  const r = await db.query<{
    id: string;
    csrf_token: string;
    user_id: string;
    username: string;
    role: Role;
    must_change_password: boolean;
    is_active: boolean;
    account_id: string | null;
    account_status: string | null;
    last_seen_at: Date;
    expires_at: Date;
    mfa_ok: boolean;
    enrolled: boolean;
    admin_permissions: string[];
  }>(
    `SELECT s.id, s.csrf_token, s.last_seen_at, s.expires_at, s.mfa_ok, u.totp_enabled_at IS NOT NULL AS enrolled, u.id AS user_id, u.username, u.role, u.must_change_password, u.is_active,
            a.id AS account_id, a.status AS account_status,
            COALESCE((SELECT array_agg(ap.permission) FROM admin_permissions ap WHERE ap.user_id = u.id), '{}') AS admin_permissions
       FROM sessions s JOIN users u ON u.id = s.user_id
       LEFT JOIN LATERAL (
         -- El servicio elegido en la sesión; si no, el primero activo.
         SELECT id, status FROM accounts WHERE user_id = u.id
          ORDER BY (id = s.account_id) DESC NULLS LAST, (status = 'active') DESC, created_at LIMIT 1
       ) a ON true WHERE s.id = $1`,
    [id],
  );
  const s = r.rows[0];
  if (!s) return null;
  const now = Date.now();
  if (!s.is_active || new Date(s.expires_at).getTime() < now || now - new Date(s.last_seen_at).getTime() > idleMinutes * 60_000) {
    await db.query('DELETE FROM sessions WHERE id = $1', [id]);
    return null;
  }
  // Actualizar actividad como máximo una vez por minuto.
  if (now - new Date(s.last_seen_at).getTime() > 60_000) {
    await db.query('UPDATE sessions SET last_seen_at = now() WHERE id = $1', [id]);
  }
  return {
    id: s.id,
    csrfToken: s.csrf_token,
    mfaOk: s.mfa_ok && s.enrolled,
    enrolled: s.enrolled,
    user: {
      id: s.user_id,
      username: s.username,
      role: s.role,
      mustChangePassword: s.must_change_password,
      adminPermissions: s.role === 'staff' ? s.admin_permissions : [],
      accountId: s.account_id,
      accountStatus: (s.account_status as 'active' | 'suspended' | 'pending_payment' | null) ?? null,
    },
  };
}

// ───────────────────────────── Auditoría ─────────────────────────────

export async function audit(
  db: Db,
  req: Pick<FastifyRequest, 'ip'> & { user?: SessionUser | null },
  action: string,
  target: string | null,
  success = true,
  details: unknown = null,
): Promise<void> {
  // La red de seguridad de app.ts anota las operaciones que ninguna ruta haya registrado.
  (req as { audited?: boolean }).audited = true;
  await db
    .query('INSERT INTO audit_log (user_id, username, action, target, ip, success, details, actor_role) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [
      req.user?.id ?? null,
      req.user?.username ?? null,
      action,
      target,
      req.ip ?? null,
      success,
      details === null ? null : JSON.stringify(details),
      req.user?.role ?? null,
    ])
    .catch(() => {});
}

// ───────────────────────────── Tareas en segundo plano ─────────────────────────────

/**
 * Ejecuta una operación larga (backups, SSL, instalación de software) en
 * segundo plano y registra su estado en la tabla `tasks`.
 */
export async function runTask(
  db: Db,
  opts: { type: string; title: string; createdBy: string | null },
  /** Recibe el id de la tarea: es también el identificador de la operación en el agente. */
  fn: (taskId: string) => Promise<unknown>,
  onDone?: (ok: boolean, result: unknown) => Promise<void>,
): Promise<string> {
  const r = await db.query<{ id: string }>("INSERT INTO tasks (type, title, status, created_by) VALUES ($1,$2,'running',$3) RETURNING id", [
    opts.type,
    opts.title,
    opts.createdBy,
  ]);
  const id = r.rows[0]!.id;
  void (async () => {
    try {
      const result = await fn(id);
      await db.query("UPDATE tasks SET status='succeeded', result=$2, finished_at=now() WHERE id=$1", [id, JSON.stringify(result ?? null)]);
      await onDone?.(true, result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await db.query("UPDATE tasks SET status='failed', error=$2, finished_at=now() WHERE id=$1", [id, msg.slice(0, 4000)]).catch(() => {});
      await onDone?.(false, msg).catch(() => {});
    }
  })();
  return id;
}

export function taskRow(r: Record<string, unknown>): TaskDTO {
  return {
    id: String(r.id),
    type: String(r.type),
    title: String(r.title),
    status: r.status as TaskDTO['status'],
    result: r.result ?? null,
    error: (r.error as string) ?? null,
    createdBy: (r.created_by as string) ?? null,
    createdAt: new Date(r.created_at as string).toISOString(),
    finishedAt: r.finished_at ? new Date(r.finished_at as string).toISOString() : null,
  };
}

export const iso = (v: unknown): string | null => (v ? new Date(v as string).toISOString() : null);
