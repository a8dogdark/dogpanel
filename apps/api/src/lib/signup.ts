import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { checkPasswordPolicy, type SignupSettings } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { prefixFromUsername } from './accounts.js';
import { badRequest, conflict } from './errors.js';

/**
 * Sello del formulario de registro: firmado por el servidor, con la hora en que se pidió. Un envío
 * sin sello, con uno falso o más rápido de lo que tarda una persona se rechaza.
 */
export function formToken(key: Buffer, now = Date.now()): string {
  return `${now}.${createHmac('sha256', key).update(`signup:${now}`).digest('hex')}`;
}
export function checkFormToken(key: Buffer, token: string, minMs: number): void {
  const [at, mac] = token.split('.');
  const expected = createHmac('sha256', key).update(`signup:${at}`).digest('hex');
  const valid = !!mac && mac.length === expected.length && timingSafeEqual(Buffer.from(mac), Buffer.from(expected));
  const age = Date.now() - Number(at);
  if (!valid || age > 2 * 3_600_000) throw badRequest('El formulario caducó. Recargue la página y vuelva a intentarlo.');
  if (age < minMs) throw badRequest('El formulario se envió demasiado rápido. Espere unos segundos y vuelva a enviarlo.');
}

const SETTINGS_KEY = 'signup';

/** Por defecto el registro público está DESACTIVADO: crea usuarios y sitios reales y debe habilitarlo el administrador. */
export const DEFAULT_SIGNUP: SignupSettings = {
  enabled: false,
  freeDomainSuffix: 'dogpanel.test',
  terms: [
    'Al registrarse acepta usar el servicio conforme a la ley y sin perjudicar a otros clientes ni al servidor.',
    'No se permite enviar correo no solicitado, alojar contenido ilícito o programas maliciosos, ni intentar acceder a recursos ajenos.',
    'El incumplimiento puede suponer la suspensión del servicio. Usted es responsable de sus contenidos, de sus contraseñas y de conservar copias propias de sus datos.',
    'Los planes de pago se activan cuando la administración confirma la solicitud.',
  ].join('\n\n'),
};

export async function getSignupSettings(db: Db): Promise<SignupSettings> {
  const r = await db.query<{ value: Partial<SignupSettings> }>('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
  return { ...DEFAULT_SIGNUP, ...(r.rows[0]?.value ?? {}) };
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

export interface ServicePlan {
  id: string;
  price_cents: number;
  currency: string;
}

/** Dominio libre para un servicio nuevo: el propio o uno de prueba derivado del usuario. */
export async function serviceDomain(db: Db, username: string, wanted: string | undefined): Promise<string> {
  const suffix = (await getSignupSettings(db)).freeDomainSuffix;
  const taken = async (d: string) =>
    (await db.query("SELECT 1 FROM sites WHERE domain = $1 UNION SELECT 1 FROM domains WHERE name = $1 UNION SELECT 1 FROM orders WHERE domain = $1 AND status = 'pending'", [d])).rows.length > 0;
  if (wanted) {
    if (await taken(wanted)) throw conflict('Ese dominio ya está en uso');
    return wanted;
  }
  let domain = `${username}.${suffix}`;
  for (let i = 2; await taken(domain); i++) domain = `${username}-${i}.${suffix}`;
  return domain;
}

/**
 * Alta de un servicio para un usuario: cuenta de hosting y solicitud. El plan gratuito queda activo;
 * el de pago queda pendiente hasta que la administración lo confirme (no hay pasarela de pago).
 */
export async function createService(db: Db, userId: string, username: string, plan: ServicePlan, domain: string): Promise<{ accountId: string; token: string; free: boolean }> {
  let prefix = prefixFromUsername(username);
  for (let i = 1; (await db.query('SELECT 1 FROM accounts WHERE prefix = $1', [prefix])).rows.length; i++) {
    prefix = `${prefixFromUsername(username).slice(0, 8 - String(i).length)}${i}`;
  }
  const free = plan.price_cents === 0;
  const token = randomBytes(16).toString('hex');
  const a = await db.query<{ id: string }>('INSERT INTO accounts (user_id, plan_id, prefix, status) VALUES ($1,$2,$3,$4) RETURNING id', [userId, plan.id, prefix, free ? 'active' : 'pending_payment']);
  const accountId = a.rows[0]!.id;
  await db.query('INSERT INTO orders (token, account_id, plan_id, domain, amount_cents, currency, status) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
    token, accountId, plan.id, domain, plan.price_cents, plan.currency, free ? 'paid' : 'pending',
  ]);
  return { accountId, token, free };
}

/**
 * Activa una cuenta pendiente: marca su solicitud como aprobada, fija el vencimiento según el periodo
 * del plan y crea el sitio solicitado. Si el sitio no se puede aplicar, la cuenta queda activa y se informa.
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
