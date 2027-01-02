import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { checkPasswordPolicy, permissionsFor, staffUiPermissions, type MeDTO, type SessionDTO, type UserDTO } from '@dogpanel/shared';
import { badRequest, HttpError, notFound, parse } from '../lib/errors.js';
import { dummyVerify, hashPassword, verifyPassword } from '../lib/password.js';
import { audit, createSession, fromPortal, iso, cookieName, sessionCookie } from '../lib/services.js';
import { getSystemInfo } from '../lib/sysinfo.js';
import { router } from './helpers.js';

/** Se admiten tres fallos seguidos; el cuarto bloquea la cuenta (no la IP: de eso se ocupa Fail2ban). */
const MAX_FAILED = 4;
const LOCK_MINUTES = 15;

interface UserRow {
  id: string;
  username: string;
  email: string | null;
  role: UserDTO['role'];
  is_active: boolean;
  must_change_password: boolean;
  created_at: Date;
  last_login_at: Date | null;
}

const userDTO = (r: UserRow): UserDTO => ({
  id: r.id,
  username: r.username,
  email: r.email,
  role: r.role,
  isActive: r.is_active,
  mustChangePassword: r.must_change_password,
  createdAt: iso(r.created_at)!,
  lastLoginAt: iso(r.last_login_at),
});

const USER_COLS = 'id, username, email, role, is_active, must_change_password, created_at, last_login_at';

export async function authRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  r.post(
    '/auth/login',
    'public',
    async (req, reply) => {
      const body = parse(z.object({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) }), req.body);
      const res = await db.query<UserRow & { password_hash: string; failed_attempts: number; locked_until: Date | null; totp_enabled_at: Date | null }>(
        `SELECT ${USER_COLS}, password_hash, failed_attempts, locked_until, totp_enabled_at FROM users WHERE lower(username) = lower($1)`,
        [body.username],
      );
      const u = res.rows[0];
      const fail = async (reason: string) => {
        await audit(db, req, 'auth.login', body.username, false, { reason });
        throw new HttpError(401, 'INVALID_CREDENTIALS', 'Usuario o contraseña incorrectos');
      };
      if (!u) {
        await dummyVerify(body.password);
        return fail('usuario inexistente');
      }
      if (u.locked_until && new Date(u.locked_until).getTime() > Date.now()) {
        await audit(db, req, 'auth.login', u.username, false, { reason: 'cuenta bloqueada' });
        throw new HttpError(429, 'ACCOUNT_LOCKED', `Cuenta bloqueada temporalmente por intentos fallidos. Intente en ${LOCK_MINUTES} minutos.`);
      }
      const ok = await verifyPassword(body.password, u.password_hash);
      if (!ok || !u.is_active) {
        if (!ok) {
          // Un bloqueo ya cumplido empieza la cuenta de nuevo.
          const failed = (u.locked_until ? 0 : u.failed_attempts) + 1;
          await db.query(
            `UPDATE users SET failed_attempts = $2::int, locked_until = CASE WHEN $2::int >= $3::int THEN now() + ($4::text || ' minutes')::interval END WHERE id = $1`,
            [u.id, failed, MAX_FAILED, String(LOCK_MINUTES)],
          );
        }
        return fail(ok ? 'cuenta desactivada' : 'contraseña incorrecta');
      }
      // El portal público es solo para clientes; el personal entra por el panel. Mismo mensaje: no revela nada.
      if (fromPortal(req) && u.role !== 'client') return fail('el personal no entra por el portal público');
      // La contraseña no basta: la sesión es provisional y los contadores solo se reinician al
      // completar el segundo factor.
      const { token, csrfToken } = await createSession(db, u.id, req.ip, req.headers['user-agent'] ?? null, app.cfg.sessionTtlHours);
      reply.setCookie(cookieName(req), token, sessionCookie(app.cfg));
      req.user = { id: u.id, username: u.username, role: u.role, mustChangePassword: u.must_change_password, adminPermissions: [], accountId: null, accountStatus: null };
      await audit(db, req, 'auth.login', u.username, true, { step: 'contraseña' });
      return { ok: true, mfa: u.totp_enabled_at ? 'verify' : 'setup', csrfToken, mustChangePassword: u.must_change_password };
    },
    { rateLimit: { max: 10, timeWindow: '1 minute' } },
  );

  r.post(
    '/auth/logout',
    'authenticated',
    async (req, reply) => {
      await db.query('DELETE FROM sessions WHERE id = $1', [req.session!.id]);
      reply.clearCookie(cookieName(req), { path: '/' });
      await audit(db, req, 'auth.logout', req.user!.username);
      return { ok: true };
    },
    { allowPasswordChange: true, mfaStep: true },
  );

  r.get(
    '/auth/me',
    'authenticated',
    async (req): Promise<MeDTO> => {
      const res = await db.query<UserRow>(`SELECT ${USER_COLS} FROM users WHERE id = $1`, [req.user!.id]);
      const mfa = req.session!.mfaOk ? 'ok' : req.session!.enrolled ? 'verify' : 'setup';
      const notices =
        mfa === 'ok'
          ? (await db.query<{ id: string; message: string; created_at: Date }>('SELECT id, message, created_at FROM user_notices WHERE user_id = $1 AND read_at IS NULL ORDER BY created_at DESC LIMIT 10', [req.user!.id])).rows
          : [];
      const service = req.user!.accountId
        ? (
            await db.query<{ id: string; status: 'active' | 'suspended' | 'pending_payment'; plan_name: string; domain: string | null }>(
              `SELECT a.id, a.status, p.name AS plan_name,
                      (SELECT domain FROM sites s WHERE s.account_id = a.id ORDER BY (s.kind <> 'subdomain') DESC, s.created_at LIMIT 1) AS domain
                 FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = $1`,
              [req.user!.accountId],
            )
          ).rows[0]
        : undefined;
      return {
        user: userDTO(res.rows[0]!),
        ...(service ? { service: { id: service.id, planName: service.plan_name, domain: service.domain, status: service.status } } : {}),
        mfa,
        notices: notices.map((n) => ({ id: n.id, message: n.message, createdAt: iso(n.created_at)! })),
        // Sin el segundo factor no hay ningún permiso.
        permissions: mfa !== 'ok' ? [] : req.user!.role === 'staff' ? staffUiPermissions(req.user!.adminPermissions) : permissionsFor(req.user!.role),
        ...(mfa === 'ok' && req.user!.role === 'staff' ? { adminPermissions: req.user!.adminPermissions as MeDTO['adminPermissions'] } : {}),
        csrfToken: req.session!.csrfToken,
        sandbox: (await getSystemInfo(app))?.agentMode === 'sandbox',
      };
    },
    { allowPasswordChange: true, mfaStep: true },
  );

  r.post(
    '/auth/change-password',
    'authenticated',
    async (req) => {
      const body = parse(z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().max(256) }), req.body);
      const res = await db.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [req.user!.id]);
      if (!(await verifyPassword(body.currentPassword, res.rows[0]!.password_hash))) {
        await audit(db, req, 'auth.change_password', req.user!.username, false);
        throw new HttpError(400, 'INVALID_PASSWORD', 'La contraseña actual es incorrecta');
      }
      const policy = checkPasswordPolicy(body.newPassword, req.user!.username);
      if (!policy.ok) throw badRequest(policy.errors.join('. '));
      if (body.newPassword === body.currentPassword) throw badRequest('La nueva contraseña debe ser distinta');
      await db.query('UPDATE users SET password_hash = $2, must_change_password = false, updated_at = now() WHERE id = $1', [
        req.user!.id,
        await hashPassword(body.newPassword),
      ]);
      // Cerrar el resto de sesiones del usuario.
      await db.query('DELETE FROM sessions WHERE user_id = $1 AND id <> $2', [req.user!.id, req.session!.id]);
      await audit(db, req, 'auth.change_password', req.user!.username, true);
      return { ok: true };
    },
    { allowPasswordChange: true, rateLimit: { max: 10, timeWindow: '1 minute' } },
  );

  r.get('/auth/sessions', 'authenticated', async (req): Promise<SessionDTO[]> => {
    const res = await db.query<{ id: string; ip: string; user_agent: string; created_at: Date; last_seen_at: Date }>(
      'SELECT id, ip, user_agent, created_at, last_seen_at FROM sessions WHERE user_id = $1 AND mfa_ok AND expires_at > now() ORDER BY last_seen_at DESC',
      [req.user!.id],
    );
    return res.rows.map((s) => ({
      id: s.id.slice(0, 16),
      ip: s.ip,
      userAgent: s.user_agent,
      createdAt: iso(s.created_at)!,
      lastSeenAt: iso(s.last_seen_at)!,
      current: s.id === req.session!.id,
    }));
  });

  r.del('/auth/sessions/:id', 'authenticated', async (req) => {
    const prefix = (req.params as { id: string }).id;
    if (!/^[a-f0-9]{16}$/.test(prefix)) throw notFound('Sesión');
    await db.query("DELETE FROM sessions WHERE user_id = $1 AND id LIKE $2::text || '%' AND id <> $3", [req.user!.id, prefix, req.session!.id]);
    await audit(db, req, 'auth.revoke_session', prefix);
    return { ok: true };
  });
}
