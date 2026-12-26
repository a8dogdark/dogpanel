import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { APP_IDS, APPS, checkPasswordPolicy, domainSchema, type PublicConfigDTO, type PublicOrderDTO, type PublicPlanDTO, type SignupResultDTO, type VersionsDTO } from '@dogpanel/shared';
import { limitsDTO, PLAN_LIMIT_COLS, type PlanLimitRow } from '../lib/accounts.js';
import { badRequest, conflict, HttpError, isUniqueViolation, notFound, parse } from '../lib/errors.js';
import { hashPassword } from '../lib/password.js';
import { audit, fromPortal } from '../lib/services.js';
import { checkFormToken, createService, formToken, getSignupSettings, serviceDomain, SIGNUP_RESERVED, SIGNUP_USER_RE } from '../lib/signup.js';
import { router } from './helpers.js';

interface PublicPlanRow extends PlanLimitRow {
  id: string;
  name: string;
  description: string | null;
  price_cents: number;
  currency: string;
  billing_period: 'monthly' | 'yearly';
  featured: boolean;
}

export const PUBLIC_PLAN_SQL = `SELECT p.id, p.name, p.description, p.price_cents, p.currency, p.billing_period, p.featured, ${PLAN_LIMIT_COLS}
  FROM plans p WHERE p.public`;

const orderToken = z.string().regex(/^[a-f0-9]{32}$/);

/** Rutas sin sesión: página de planes y registro. */
export async function publicRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  let server: { at: number; php: string[]; mail: boolean } | null = null;
  /** Qué PHP y qué correo hay de verdad en el servidor (se consulta como mucho cada 5 minutos). */
  async function serverFacts() {
    if (server && Date.now() - server.at < 300_000) return server;
    try {
      const v = await app.agent.call<VersionsDTO>('versions.status', {}, { timeoutMs: 10_000 });
      server = { at: Date.now(), php: v.php, mail: Boolean(v.components?.MAIL) };
    } catch {
      return server ?? { php: [], mail: false };
    }
    return server;
  }

  r.get('/public/config', 'public', async (req): Promise<PublicConfigDTO & { portal: boolean; formToken: string }> => {
    const s = await getSignupSettings(db);
    return { ...s, signupEnabled: s.enabled, portal: fromPortal(req), formToken: formToken(app.cfg.mfaKey) };
  });

  // Los planes publicados se muestran aunque el registro en línea esté cerrado.
  r.get('/public/plans', 'public', async (): Promise<PublicPlanDTO[]> => {
    const res = await db.query<PublicPlanRow>(`${PUBLIC_PLAN_SQL} ORDER BY p.price_cents, lower(p.name)`);
    const facts = await serverFacts();
    const off = new Set((await db.query<{ id: string }>('SELECT id FROM app_catalog WHERE NOT enabled')).rows.map((x) => x.id));
    return res.rows.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      priceCents: p.price_cents,
      currency: p.currency,
      billingPeriod: p.billing_period,
      featured: p.featured,
      ...limitsDTO(p),
      phpAvailable: p.disabled_features.includes('php') ? [] : p.php_versions.length ? facts.php.filter((v) => p.php_versions.includes(v)) : facts.php,
      apps: APP_IDS.filter((a) => !off.has(a) && !p.disabled_apps.includes(a)).map((a) => APPS[a].name),
      mailAvailable: facts.mail && !p.disabled_features.includes('mail') && p.max_mailboxes !== 0,
    }));
  });

  const signupBody = z
    .object({
      planId: z.string().uuid('Elija un plan'),
      fullName: z.string().trim().min(3, 'Escriba su nombre y apellidos').max(100).regex(/^[^\x00-\x1f<>]+$/, 'El nombre contiene caracteres no permitidos').refine((v) => v.includes(' '), 'Escriba su nombre y apellidos'),
      username: z.string().trim().toLowerCase(),
      email: z.string().trim().toLowerCase().email('Escriba un correo válido, por ejemplo nombre@ejemplo.com').max(200),
      password: z.string().max(256),
      passwordConfirm: z.string().max(256),
      acceptTerms: z.literal(true, { message: 'Debe aceptar los términos y condiciones' }),
      domain: domainSchema.optional().or(z.literal('').transform(() => undefined)),
      formToken: z.string().max(200),
      /** Campo trampa: una persona no lo ve ni lo rellena. */
      website: z.string().max(200).optional(),
    });

  r.post(
    '/public/signup',
    'public',
    async (req, reply): Promise<SignupResultDTO> => {
      const settings = await getSignupSettings(db);
      if (!settings.enabled) throw new HttpError(403, 'SIGNUP_DISABLED', 'El registro de nuevas cuentas no está disponible por ahora');
      const b = parse(signupBody, req.body);
      if (b.website) throw badRequest('No se pudo completar el registro');
      checkFormToken(app.cfg.mfaKey, b.formToken, app.cfg.signupMinFillMs);
      // El límite estricto es de cuentas creadas: corregir un dato mal escrito no lo consume.
      const recent = await db.query("SELECT 1 FROM audit_log WHERE action = 'signup.create' AND ip = $1 AND created_at > now() - interval '1 hour' LIMIT 5", [req.ip]);
      if (recent.rows.length >= 5) throw new HttpError(429, 'RATE_LIMITED', 'Se crearon demasiadas cuentas desde su conexión. Vuelva a probar en una hora.');

      if (!SIGNUP_USER_RE.test(b.username)) throw badRequest('Usuario inválido: 3 a 20 caracteres, minúsculas, números y guion, empezando con una letra');
      if (SIGNUP_RESERVED.has(b.username)) throw conflict('Ese nombre de usuario no está disponible');
      if (b.password !== b.passwordConfirm) throw badRequest('Las contraseñas no coinciden');
      const policy = checkPasswordPolicy(b.password, b.username);
      if (!policy.ok) throw badRequest(policy.errors.join('. '));

      const plan = (await db.query<PublicPlanRow>(`${PUBLIC_PLAN_SQL} AND p.id = $1`, [b.planId])).rows[0];
      if (!plan) throw notFound('Plan');

      if ((await db.query('SELECT 1 FROM users WHERE lower(username) = $1', [b.username])).rows.length) throw conflict('Ese nombre de usuario ya está en uso');
      if ((await db.query("SELECT 1 FROM users WHERE role = 'client' AND lower(email) = $1", [b.email])).rows.length) {
        throw conflict('Ya existe una cuenta con ese correo. Inicie sesión para contratar otro servicio.');
      }
      const domain = await serviceDomain(db, b.username, b.domain);

      let service: { accountId: string; token: string; free: boolean };
      let userId: string | null = null;
      try {
        const u = await db.query<{ id: string }>(
          "INSERT INTO users (username, email, role, password_hash, must_change_password, full_name, terms_accepted_at) VALUES ($1,$2,'client',$3,false,$4,now()) RETURNING id",
          [b.username, b.email, await hashPassword(b.password), b.fullName],
        );
        userId = u.rows[0]!.id;
        service = await createService(db, userId, b.username, plan, domain);
      } catch (e) {
        if (userId) await db.query('DELETE FROM users WHERE id = $1', [userId]);
        if (isUniqueViolation(e)) throw conflict('El usuario o el correo ya están registrados');
        throw e;
      }
      await audit(db, req, 'signup.create', b.username, true, { plan: plan.name, domain, free: service.free });

      let siteError: string | null = null;
      if (service.free) {
        try {
          await app.createSite(req, { domain, type: 'php' }, service.accountId);
        } catch (e) {
          siteError = e instanceof Error ? e.message : String(e);
        }
      }
      return reply.status(201).send({
        username: b.username,
        domain,
        status: service.free ? 'active' : 'pending_payment',
        order: service.free ? null : { token: service.token, amountCents: plan.price_cents, currency: plan.currency },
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
    return {
      token,
      status: o.status,
      planName: o.plan_name,
      amountCents: o.amount_cents,
      currency: o.currency,
      billingPeriod: o.billing_period,
      username: o.username,
      domain: o.domain,
    };
  });
}
