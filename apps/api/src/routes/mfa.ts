import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { MfaStatusDTO, MfaUserDTO } from '@dogpanel/shared';
import { conflict, HttpError, notFound, parse } from '../lib/errors.js';
import { consumeFactor, issueRecoveryCodes, notify, reserveAttempt, resetMfa, clearAttempts, confirmPassword } from '../lib/mfa.js';
import { audit, createSession, iso, cookieName, sessionCookie } from '../lib/services.js';
import { decryptSecret, encryptSecret, matchTotp, newSecret, otpauthUri, qrDataUri } from '../lib/totp.js';
import { router, uuidParam } from './helpers.js';

const code = z.string().regex(/^\d{6}$/, 'El código son 6 dígitos');
const recoveryCode = z.string().min(16).max(40);
const factor = z.union([z.object({ code }).strict(), z.object({ recoveryCode }).strict()]);
const password = z.string().min(1).max(256);
const LIMIT = { rateLimit: { max: 10, timeWindow: '1 minute' } };

export async function mfaRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;
  const key = app.cfg.mfaKey;

  /** Cambia la sesión provisional por una completa con un token nuevo (contra la fijación de sesión). */
  async function promote(req: FastifyRequest, reply: FastifyReply): Promise<string> {
    await db.query('DELETE FROM sessions WHERE id = $1', [req.session!.id]);
    const s = await createSession(db, req.user!.id, req.ip, req.headers['user-agent'] ?? null, app.cfg.sessionTtlHours, true);
    await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [req.user!.id]);
    reply.setCookie(cookieName(req), s.token, sessionCookie(app.cfg));
    return s.csrfToken;
  }

  const enrolled = async (userId: string) =>
    (await db.query('SELECT 1 FROM users WHERE id = $1 AND totp_enabled_at IS NOT NULL', [userId])).rows.length > 0;

  const checkPassword = (req: FastifyRequest, value: string) => confirmPassword(db, req.user!.id, value);

  async function requireFactor(req: FastifyRequest, f: { code?: string; recoveryCode?: string }, action: string): Promise<'totp' | 'recovery'> {
    const used = await consumeFactor(db, key, req.user!.id, f);
    if (!used) {
      await audit(db, req, action, req.user!.username, false, { reason: 'segundo factor incorrecto' });
      throw new HttpError(400, 'INVALID_CODE', 'Código incorrecto, caducado o ya utilizado');
    }
    return used;
  }

  // ───────────── Alta del segundo factor (con la sesión provisional) ─────────────

  r.post(
    '/auth/mfa/setup',
    'authenticated',
    async (req) => {
      const userId = req.user!.id;
      if (await enrolled(userId)) throw conflict('El doble factor ya está configurado');
      // Atómico: dos peticiones a la vez deben mostrar el mismo secreto que se va a verificar.
      await db.query('UPDATE sessions SET totp_pending = $2 WHERE id = $1 AND totp_pending IS NULL', [req.session!.id, encryptSecret(key, userId, newSecret())]);
      const row = (await db.query<{ totp_pending: string }>('SELECT totp_pending FROM sessions WHERE id = $1', [req.session!.id])).rows[0]!;
      const secret = decryptSecret(key, userId, row.totp_pending);
      // Solo se entrega la imagen: el secreto no viaja como texto.
      return { qr: qrDataUri(otpauthUri(secret, req.user!.username)), account: req.user!.username, issuer: 'DogPanel' };
    },
    { ...LIMIT, mfaStep: true, allowPasswordChange: true },
  );

  r.post(
    '/auth/mfa/enable',
    'authenticated',
    async (req, reply) => {
      const b = parse(z.object({ code }).strict(), req.body);
      const userId = req.user!.id;
      const row = (await db.query<{ totp_pending: string | null }>('SELECT totp_pending FROM sessions WHERE id = $1', [req.session!.id])).rows[0];
      if (!row?.totp_pending) throw conflict('Genere primero el código QR');
      await reserveAttempt(db, userId);
      const secret = decryptSecret(key, userId, row.totp_pending);
      const step = matchTotp(secret, b.code);
      if (step === null) {
        await audit(db, req, 'mfa.enable', req.user!.username, false);
        throw new HttpError(400, 'INVALID_CODE', 'Código incorrecto. Compruebe la hora del teléfono e inténtelo de nuevo.');
      }
      const done = await db.query(
        'UPDATE users SET totp_secret = $2, totp_enabled_at = now(), totp_last_step = $3 WHERE id = $1 AND totp_enabled_at IS NULL RETURNING id',
        [userId, encryptSecret(key, userId, secret), step],
      );
      if (!done.rows.length) throw conflict('El doble factor ya está configurado');
      await clearAttempts(db, userId);
      const recoveryCodes = await issueRecoveryCodes(db, key, userId);
      await db.query('DELETE FROM sessions WHERE user_id = $1 AND id <> $2', [userId, req.session!.id]);
      const csrfToken = await promote(req, reply);
      await audit(db, req, 'mfa.enable', req.user!.username);
      return { recoveryCodes, csrfToken };
    },
    { ...LIMIT, mfaStep: true, allowPasswordChange: true },
  );

  r.post(
    '/auth/mfa/verify',
    'authenticated',
    async (req, reply) => {
      const b = parse(factor, req.body);
      if (req.session!.mfaOk) throw conflict('La sesión ya está verificada');
      const used = await requireFactor(req, b, 'auth.mfa');
      if (used === 'recovery') await notify(db, req.user!.id, `Se usó un código de recuperación desde ${req.ip}.`);
      const csrfToken = await promote(req, reply);
      await audit(db, req, 'auth.mfa', req.user!.username, true, { method: used });
      return { ok: true, csrfToken };
    },
    { ...LIMIT, mfaStep: true, allowPasswordChange: true },
  );

  // ───────────── Gestión propia ─────────────

  r.get('/auth/mfa/status', 'authenticated', async (req): Promise<MfaStatusDTO> => {
    const u = (
      await db.query<{ totp_enabled_at: Date | null; left: number }>(
        'SELECT totp_enabled_at, (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = users.id AND used_at IS NULL) AS left FROM users WHERE id = $1',
        [req.user!.id],
      )
    ).rows[0]!;
    return { enabledAt: iso(u.totp_enabled_at), recoveryRemaining: u.left };
  });

  r.post(
    '/auth/mfa/recovery-codes',
    'authenticated',
    async (req) => {
      const b = parse(z.object({ password, code }).strict(), req.body);
      await checkPassword(req, b.password);
      await requireFactor(req, { code: b.code }, 'mfa.recovery_codes');
      const recoveryCodes = await issueRecoveryCodes(db, key, req.user!.id);
      await audit(db, req, 'mfa.recovery_codes', req.user!.username);
      return { recoveryCodes };
    },
    LIMIT,
  );

  r.post(
    '/auth/mfa/revoke',
    'authenticated',
    async (req, reply) => {
      const b = parse(z.object({ password, code: code.optional(), recoveryCode: recoveryCode.optional() }).strict(), req.body);
      await checkPassword(req, b.password);
      await requireFactor(req, b, 'mfa.revoke');
      await resetMfa(db, req.user!.id);
      await audit(db, req, 'mfa.revoke', req.user!.username);
      reply.clearCookie(cookieName(req), { path: '/' });
      return { ok: true };
    },
    LIMIT,
  );

  r.post('/auth/notices/read', 'authenticated', async (req) => {
    await db.query('UPDATE user_notices SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [req.user!.id]);
    return { ok: true };
  });

  // ───────────── Administración (nunca devuelve secretos ni códigos) ─────────────

  r.get('/mfa/users', 'users:read', async (req): Promise<MfaUserDTO[]> => {
    // Un administrador secundario ve solo la parte que sus permisos le dejan ver.
    const mine = req.user!.adminPermissions;
    const staff = req.user!.role === 'admin' || mine.includes('admins.view');
    const clients = req.user!.role === 'admin' || mine.includes('clients.view');
    const res = await db.query<{ id: string; username: string; role: MfaUserDTO['role']; is_active: boolean; totp_enabled_at: Date | null; left: number }>(
      `SELECT id, username, role, is_active, totp_enabled_at,
         (SELECT count(*)::int FROM recovery_codes c WHERE c.user_id = users.id AND used_at IS NULL) AS left
       FROM users WHERE (role = 'client' AND $1::boolean) OR (role <> 'client' AND $2::boolean) ORDER BY role = 'client', username`,
      [clients, staff],
    );
    return res.rows.map((u) => ({ id: u.id, username: u.username, role: u.role, isActive: u.is_active, enabledAt: iso(u.totp_enabled_at), recoveryRemaining: u.left }));
  });

  /** Exige la contraseña y un código nuevo del administrador que lo hace: una sesión robada no basta. */
  r.post(
    '/mfa/users/:id/reset',
    'users:write',
    async (req) => {
      const id = uuidParam(req);
      const b = parse(z.object({ password, code, reason: z.string().trim().min(5, 'Indique el motivo').max(300) }).strict(), req.body);
      if (id === req.user!.id) throw conflict('Para su propia cuenta use «Revocar mi autenticador» en Ajustes');
      const target = (await db.query<{ username: string; role: string }>('SELECT username, role FROM users WHERE id = $1', [id])).rows[0];
      if (!target) throw notFound('Usuario');
      if (target.role !== 'client' && req.user!.role !== 'admin') throw new HttpError(403, 'FORBIDDEN', 'Solo la cuenta principal puede restablecer el doble factor de un administrador');
      await checkPassword(req, b.password);
      await requireFactor(req, { code: b.code }, 'mfa.admin_reset');
      await resetMfa(db, id);
      await notify(db, id, `El administrador ${req.user!.username} restableció su doble factor el ${new Date().toLocaleString('es')}. Motivo: ${b.reason}`);
      await audit(db, req, 'mfa.admin_reset', target.username, true, { reason: b.reason });
      return { ok: true };
    },
    LIMIT,
  );
}
