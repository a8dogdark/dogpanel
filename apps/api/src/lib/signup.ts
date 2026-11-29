import { randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { checkPasswordPolicy, type SignupSettings } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { conflict } from './errors.js';

const SETTINGS_KEY = 'signup';

/** Por defecto el registro público está DESACTIVADO: crea usuarios y sitios reales y debe habilitarlo el administrador. */
export const DEFAULT_SIGNUP: SignupSettings = { enabled: false, freeDomainSuffix: 'dogpanel.test', paymentsMode: 'test' };

export async function getSignupSettings(db: Db): Promise<SignupSettings> {
  const r = await db.query<{ value: Partial<SignupSettings> }>('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
  return { ...DEFAULT_SIGNUP, ...(r.rows[0]?.value ?? {}), paymentsMode: 'test' };
}

export async function saveSignupSettings(db: Db, s: SignupSettings): Promise<void> {
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2::jsonb)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [SETTINGS_KEY, JSON.stringify(s)],
  );
}

/** Nombres que un visitante no puede tomar (evitan suplantar al personal o servicios del servidor). */
export const SIGNUP_RESERVED = new Set([
  'root', 'admin', 'administrator', 'administrador', 'postgres', 'mysql', 'mariadb', 'nginx', 'apache', 'daemon', 'nobody',
  'dogpanel', 'www', 'mail', 'ftp', 'smtp', 'ns1', 'ns2', 'panel', 'api', 'soporte', 'support', 'ayuda', 'help', 'billing',
  'pagos', 'ventas', 'sales', 'test', 'prueba', 'demo', 'cliente', 'client', 'staff', 'system', 'sistema',
]);

/** Nombre de usuario público: minúsculas, números y guion (sirve también como subdominio del dominio de prueba). */
export const SIGNUP_USER_RE = /^[a-z][a-z0-9-]{2,19}$/;

const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGIT = '23456789';
const SYMBOL = '!@#$%*-_=+?';

/** Contraseña temporal aleatoria (16 caracteres, cumple la política del panel). */
export function generatePanelPassword(username: string): string {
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
 * Activa una cuenta que esperaba el pago: marca el pedido como pagado y crea el sitio del pedido.
 * Si el sitio no se puede aplicar, la cuenta queda activa y se informa del error.
 */
export async function activateAccount(
  app: FastifyInstance,
  req: FastifyRequest,
  accountId: string,
  provider: string,
): Promise<{ siteError: string | null }> {
  const db = app.db;
  const acc = (await db.query<{ status: string }>('SELECT status FROM accounts WHERE id = $1', [accountId])).rows[0];
  if (!acc || acc.status !== 'pending_payment') throw conflict('La cuenta no está pendiente de pago');
  const order = (
    await db.query<{ id: string; domain: string | null }>(
      "SELECT id, domain FROM orders WHERE account_id = $1 AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
      [accountId],
    )
  ).rows[0];
  await db.query("UPDATE accounts SET status = 'active', updated_at = now() WHERE id = $1", [accountId]);
  if (order) await db.query("UPDATE orders SET status = 'paid', provider = $2, paid_at = now() WHERE id = $1", [order.id, provider]);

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
