import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { domainSchema, type PublicConfigDTO, type PublicOrderDTO, type PublicPlanDTO, type SignupResultDTO } from '@dogpanel/shared';
import { limitsDTO, prefixFromUsername, type PlanLimitRow } from '../lib/accounts.js';
import { badRequest, conflict, HttpError, isUniqueViolation, notFound, parse } from '../lib/errors.js';
import { hashPassword } from '../lib/password.js';
import { audit } from '../lib/services.js';
import { activateAccount, generatePanelPassword, getSignupSettings, SIGNUP_RESERVED, SIGNUP_USER_RE } from '../lib/signup.js';
import { router } from './helpers.js';

interface PublicPlanRow extends PlanLimitRow {
  id: string;
  name: string;
  description: string | null;
  price_cents: number;
  currency: string;
  billing_period: 'monthly' | 'yearly';
}

const PUBLIC_PLAN_SQL = `SELECT p.id, p.name, p.description, p.price_cents, p.currency, p.billing_period,
  p.disk_mb, p.max_sites, p.max_subdomains, p.max_databases, p.max_sftp, p.max_cron, p.max_backups, p.max_apps, p.app_memory_mb
  FROM plans p WHERE p.public`;

const publicPlanDTO = (p: PublicPlanRow): PublicPlanDTO => ({
  id: p.id,
  name: p.name,
  description: p.description,
  priceCents: p.price_cents,
  currency: p.currency,
  billingPeriod: p.billing_period,
  ...limitsDTO(p),
});

const orderToken = z.string().regex(/^[a-f0-9]{32}$/);

/** Rutas sin sesión: página de planes, registro y pago. */
export async function publicRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  r.get('/public/config', 'public', async (): Promise<PublicConfigDTO> => {
    const s = await getSignupSettings(db);
    return { ...s, signupEnabled: s.enabled };
  });

  r.get('/public/plans', 'public', async (): Promise<PublicPlanDTO[]> => {
    if (!(await getSignupSettings(db)).enabled) return [];
    const res = await db.query<PublicPlanRow>(`${PUBLIC_PLAN_SQL} ORDER BY p.price_cents, lower(p.name)`);
    return res.rows.map(publicPlanDTO);
  });

  const signupBody = z.object({
    planId: z.string().uuid(),
    username: z.string().trim().toLowerCase(),
    email: z.string().trim().toLowerCase().email('Escriba un correo válido, por ejemplo nombre@ejemplo.com').max(200),
    domain: domainSchema.optional().or(z.literal('').transform(() => undefined)),
  });

  r.post(
    '/public/signup',
    'public',
    async (req, reply): Promise<SignupResultDTO> => {
      const settings = await getSignupSettings(db);
      if (!settings.enabled) throw new HttpError(403, 'SIGNUP_DISABLED', 'El registro de nuevas cuentas no está disponible por ahora');
      const b = parse(signupBody, req.body);
      // El límite estricto es de cuentas creadas: corregir un dato mal escrito no lo consume.
      const recent = await db.query("SELECT 1 FROM audit_log WHERE action = 'signup.create' AND ip = $1 AND created_at > now() - interval '1 hour' LIMIT 5", [req.ip]);
      if (recent.rows.length >= 5) throw new HttpError(429, 'RATE_LIMITED', 'Se crearon demasiadas cuentas desde su conexión. Vuelva a probar en una hora.');

      if (!SIGNUP_USER_RE.test(b.username)) throw badRequest('Usuario inválido: 3 a 20 caracteres, minúsculas, números y guion, empezando con una letra');
      if (SIGNUP_RESERVED.has(b.username)) throw conflict('Ese nombre de usuario no está disponible');

      const plan = (await db.query<PublicPlanRow>(`${PUBLIC_PLAN_SQL} AND p.id = $1`, [b.planId])).rows[0];
      if (!plan) throw notFound('Plan');

      if ((await db.query('SELECT 1 FROM users WHERE lower(username) = $1', [b.username])).rows.length) throw conflict('Ese nombre de usuario ya está en uso');
      if ((await db.query("SELECT 1 FROM users WHERE role = 'client' AND lower(email) = $1", [b.email])).rows.length) {
        throw conflict('Ya existe una cuenta con ese correo');
      }

      // Sin dominio propio: dominio de prueba usuario.<sufijo> (mientras el servicio está en pruebas).
      const domain = b.domain ?? `${b.username}.${settings.freeDomainSuffix}`;
      const taken = await db.query('SELECT 1 FROM sites WHERE domain = $1 UNION SELECT 1 FROM domains WHERE name = $1 UNION SELECT 1 FROM orders WHERE domain = $1 AND status = $2', [domain, 'pending']);
      if (taken.rows.length) throw conflict('Ese dominio ya está en uso');

      let prefix = prefixFromUsername(b.username);
      for (let i = 1; (await db.query('SELECT 1 FROM accounts WHERE prefix = $1', [prefix])).rows.length; i++) {
        prefix = `${prefixFromUsername(b.username).slice(0, 8 - String(i).length)}${i}`;
      }

      const free = plan.price_cents === 0;
      const password = generatePanelPassword(b.username);
      const token = randomBytes(16).toString('hex');
      let accountId: string;
      try {
        accountId = await db.transaction(async (tx) => {
          const u = await tx.query<{ id: string }>(
            "INSERT INTO users (username, email, role, password_hash, must_change_password) VALUES ($1,$2,'client',$3,true) RETURNING id",
            [b.username, b.email, await hashPassword(password)],
          );
          const a = await tx.query<{ id: string }>('INSERT INTO accounts (user_id, plan_id, prefix, status) VALUES ($1,$2,$3,$4) RETURNING id', [
            u.rows[0]!.id,
            plan.id,
            prefix,
            free ? 'active' : 'pending_payment',
          ]);
          await tx.query('INSERT INTO orders (token, account_id, plan_id, domain, amount_cents, currency, status) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
            token,
            a.rows[0]!.id,
            plan.id,
            domain,
            plan.price_cents,
            plan.currency,
            free ? 'paid' : 'pending',
          ]);
          return a.rows[0]!.id;
        });
      } catch (e) {
        if (isUniqueViolation(e)) throw conflict('El usuario o el correo ya están registrados');
        throw e;
      }
      await audit(db, req, 'signup.create', b.username, true, { plan: plan.name, domain, free });

      let siteError: string | null = null;
      if (free) {
        try {
          await app.createSite(req, { domain, type: 'php' }, accountId);
        } catch (e) {
          siteError = e instanceof Error ? e.message : String(e);
        }
      }
      return reply.status(201).send({
        username: b.username,
        generatedPassword: password,
        domain,
        status: free ? 'active' : 'pending_payment',
        order: free ? null : { token, amountCents: plan.price_cents, currency: plan.currency },
        siteError,
      });
    },
    { rateLimit: { max: 30, timeWindow: '1 hour' } },
  );

  async function loadOrder(token: string) {
    const o = (
      await db.query<{
        id: string;
        account_id: string;
        status: 'pending' | 'paid' | 'cancelled';
        amount_cents: number;
        currency: string;
        domain: string | null;
        plan_name: string;
        billing_period: 'monthly' | 'yearly';
        username: string;
      }>(
        `SELECT o.id, o.account_id, o.status, o.amount_cents, o.currency, o.domain, p.name AS plan_name, p.billing_period, u.username
           FROM orders o JOIN plans p ON p.id = o.plan_id JOIN accounts a ON a.id = o.account_id JOIN users u ON u.id = a.user_id
          WHERE o.token = $1`,
        [token],
      )
    ).rows[0];
    if (!o) throw notFound('Pedido');
    return o;
  }

  r.get('/public/orders/:token', 'public', async (req): Promise<PublicOrderDTO> => {
    const token = parse(orderToken, (req.params as { token: string }).token);
    const o = await loadOrder(token);
    const s = await getSignupSettings(db);
    return {
      token,
      status: o.status,
      planName: o.plan_name,
      amountCents: o.amount_cents,
      currency: o.currency,
      billingPeriod: o.billing_period,
      username: o.username,
      domain: o.domain,
      paymentsMode: s.paymentsMode,
    };
  });

  /**
   * Pago en MODO DE PRUEBAS: no se cobra nada. Para cobrar de verdad hay que conectar una pasarela
   * (Stripe, Mercado Pago, Flow, Webpay…): su confirmación (webhook) debe llamar a activateAccount().
   */
  r.post(
    '/public/orders/:token/pay',
    'public',
    async (req) => {
      const token = parse(orderToken, (req.params as { token: string }).token);
      const o = await loadOrder(token);
      if (o.status !== 'pending') throw conflict('Este pedido ya fue pagado');
      if ((await getSignupSettings(db)).paymentsMode !== 'test') throw badRequest('Los pagos reales aún no están configurados');
      const { siteError } = await activateAccount(app, req, o.account_id, 'test');
      await audit(db, req, 'signup.pay_test', o.username, true, { amountCents: o.amount_cents });
      return { ok: true, status: 'active', siteError };
    },
    { rateLimit: { max: 20, timeWindow: '1 hour' } },
  );
}
