import { randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { checkPasswordPolicy } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { conflict } from './errors.js';

/** Sufijo de los dominios de prueba. Los subdominios que cuelgan de él no pertenecen a ninguna cuenta. */
export async function freeDomainSuffix(db: Db): Promise<string> {
  // Se conserva el valor que hubiera guardado una versión anterior del panel.
  const r = await db.query<{ value: { freeDomainSuffix?: string } }>("SELECT value FROM settings WHERE key = 'signup'");
  return r.rows[0]?.value?.freeDomainSuffix ?? 'dogpanel.test';
}

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT = '23456789';
const SYMBOL = '!@#$%*-_=+?';

/** Contraseña temporal aleatoria (16 caracteres, cumple la política del panel). */
export function temporaryPassword(username: string): string {
  const pick = (set: string) => set[randomInt(set.length)]!;
  for (;;) {
    const chars = [pick(UPPER), pick(LOWER), pick(DIGIT), pick(SYMBOL)];
    const all = UPPER + LOWER + DIGIT + SYMBOL;
    while (chars.length < 16) chars.push(pick(all));
    for (let i = chars.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [chars[i], chars[j]] = [chars[j]!, chars[i]!];
    }
    const pw = chars.join('');
    if (checkPasswordPolicy(pw, username).ok) return pw;
  }
}

/**
 * Activa una solicitud que quedó pendiente con el antiguo registro público: marca la solicitud como
 * aprobada, fija el vencimiento según el periodo del plan y crea el sitio solicitado.
 */
export async function activateAccount(
  app: FastifyInstance,
  req: FastifyRequest,
  accountId: string,
  provider: string,
): Promise<{ siteError: string | null }> {
  const db = app.db;
  const acc = (
    await db.query<{ status: string; user_id: string; billing_period: 'monthly' | 'yearly'; price_cents: number; plan_name: string }>(
      'SELECT a.status, a.user_id, p.billing_period, p.price_cents, p.name AS plan_name FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = $1',
      [accountId],
    )
  ).rows[0];
  if (!acc || acc.status !== 'pending_payment') throw conflict('La cuenta no está pendiente de pago');
  const order = (
    await db.query<{ id: string; domain: string | null }>("SELECT id, domain FROM orders WHERE account_id = $1 AND status <> 'paid' ORDER BY created_at DESC LIMIT 1", [accountId])
  ).rows[0];
  await db.query(
    `UPDATE accounts SET status = 'active', updated_at = now(),
       expires_at = CASE WHEN $2::int > 0 THEN now() + ($3::text)::interval ELSE expires_at END WHERE id = $1`,
    [accountId, acc.price_cents, acc.billing_period === 'yearly' ? '1 year' : '1 month'],
  );
  if (order) await db.query("UPDATE orders SET status = 'paid', provider = $2, paid_at = now(), decided_at = now() WHERE id = $1", [order.id, provider]);
  await db.query('INSERT INTO user_notices (user_id, message) VALUES ($1, $2)', [acc.user_id, `Su servicio del plan ${acc.plan_name} está activo.`]);

  let siteError: string | null = null;
  const hasSite = (await db.query('SELECT 1 FROM sites WHERE account_id = $1', [accountId])).rows.length > 0;
  if (order?.domain && !hasSite) {
    try {
      await app.createSite(req, { domain: order.domain, type: 'php' }, accountId);
    } catch (e) {
      siteError = e instanceof Error ? e.message : String(e);
    }
  }
  return { siteError };
}
