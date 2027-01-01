import type { Db } from '../db.js';
import { HttpError } from './errors.js';
import { verifyPassword } from './password.js';
import { decryptSecret, hashRecoveryCode, matchTotp, newRecoveryCodes } from './totp.js';

/** Intentos por tanda antes de bloquear; el bloqueo se duplica en cada tanda (máximo 24 h). */
export const MFA_ATTEMPTS = 8;
const LOCK_MINUTES = 15;

export async function notify(db: Db, userId: string, message: string): Promise<void> {
  await db.query('INSERT INTO user_notices (user_id, message) VALUES ($1, $2)', [userId, message]);
}

/**
 * Reserva un intento ANTES de comprobar el código (así las peticiones en paralelo no se saltan
 * el límite). Al acertar, clearAttempts.
 */
export async function reserveAttempt(db: Db, userId: string): Promise<void> {
  const r = await db.query<{ mfa_failed: number }>(
    `UPDATE users SET mfa_failed = mfa_failed + 1,
       locked_until = CASE WHEN (mfa_failed + 1) % $2::int = 0
         THEN now() + (LEAST($3::int * power(2, (mfa_failed + 1) / $2::int - 1), 1440)::text || ' minutes')::interval
         ELSE locked_until END
     WHERE id = $1 AND (locked_until IS NULL OR locked_until <= now()) RETURNING mfa_failed`,
    [userId, MFA_ATTEMPTS, LOCK_MINUTES],
  );
  if (!r.rows[0]) throw new HttpError(429, 'ACCOUNT_LOCKED', 'Demasiados códigos incorrectos: la cuenta está bloqueada temporalmente.');
  if (r.rows[0].mfa_failed % MFA_ATTEMPTS === 0) {
    await notify(db, userId, 'Se alcanzó el límite de códigos de segundo factor. Si no fue usted, alguien conoce su contraseña: cámbiela.');
  }
}

export async function clearAttempts(db: Db, userId: string): Promise<void> {
  await db.query('UPDATE users SET mfa_failed = 0, failed_attempts = 0, locked_until = NULL WHERE id = $1', [userId]);
}

/** Reautenticación: la contraseña actual, con el mismo límite de intentos que el segundo factor. */
export async function confirmPassword(db: Db, userId: string, value: string): Promise<void> {
  const u = (await db.query<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = $1', [userId])).rows[0]!;
  await reserveAttempt(db, userId);
  if (!(await verifyPassword(value, u.password_hash))) throw new HttpError(400, 'INVALID_PASSWORD', 'La contraseña es incorrecta');
  await clearAttempts(db, userId);
}

/**
 * Comprueba el segundo factor (código TOTP o de recuperación) y lo consume: ninguno de los dos
 * puede volver a usarse. Devuelve el tipo usado, o null si no vale.
 */
export async function consumeFactor(db: Db, key: Buffer, userId: string, factor: { code?: string; recoveryCode?: string }): Promise<'totp' | 'recovery' | null> {
  await reserveAttempt(db, userId);
  let used: 'totp' | 'recovery' | null = null;
  if (factor.code) {
    const u = (await db.query<{ totp_secret: string | null }>('SELECT totp_secret FROM users WHERE id = $1 AND totp_enabled_at IS NOT NULL', [userId])).rows[0];
    const step = u?.totp_secret ? matchTotp(decryptSecret(key, userId, u.totp_secret), factor.code) : null;
    if (step !== null) {
      const r = await db.query('UPDATE users SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id', [userId, step]);
      if (r.rows.length) used = 'totp';
    }
  } else if (factor.recoveryCode) {
    const r = await db.query('UPDATE recovery_codes SET used_at = now() WHERE user_id = $1 AND code_hash = $2 AND used_at IS NULL RETURNING code_hash', [
      userId,
      hashRecoveryCode(key, factor.recoveryCode),
    ]);
    if (r.rows.length) used = 'recovery';
  }
  if (used) await clearAttempts(db, userId);
  return used;
}

/** Sustituye los códigos anteriores; los nuevos solo existen en claro en esta respuesta. */
export async function issueRecoveryCodes(db: Db, key: Buffer, userId: string): Promise<string[]> {
  const codes = newRecoveryCodes();
  await db.query('DELETE FROM recovery_codes WHERE user_id = $1', [userId]);
  for (const c of codes) await db.query('INSERT INTO recovery_codes (user_id, code_hash) VALUES ($1, $2)', [userId, hashRecoveryCode(key, c)]);
  return codes;
}

/** Quita el segundo factor: el usuario tendrá que registrar otro en su próximo acceso. */
export async function resetMfa(db: Db, userId: string): Promise<void> {
  await db.query('UPDATE users SET totp_secret = NULL, totp_enabled_at = NULL, totp_last_step = NULL, mfa_failed = 0, failed_attempts = 0, locked_until = NULL WHERE id = $1', [userId]);
  await db.query('DELETE FROM recovery_codes WHERE user_id = $1', [userId]);
  await db.query('DELETE FROM sessions WHERE user_id = $1', [userId]);
}
