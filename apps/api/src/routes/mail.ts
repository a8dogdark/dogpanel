import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { mailAddressSchema, servicePasswordSchema, type MailboxDTO } from '@dogpanel/shared';
import { badRequest, conflict, HttpError, isUniqueViolation, notFound, parse } from '../lib/errors.js';
import { randomServicePassword } from '../lib/password.js';
import { audit, iso } from '../lib/services.js';
import { withAccountLock } from '../lib/accounts.js';
import { requireFeature, syncMail } from '../lib/hosting.js';
import { actor, ensureOwned, router, scopeOf, uuidParam } from './helpers.js';

const quota = z.coerce.number().int().min(16).max(102400);

export async function mailRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  /** Cuenta que aloja el dominio (null = sitio del servidor). El buzón es de esa cuenta. */
  async function domainOwner(req: FastifyRequest, domain: string): Promise<string | null> {
    const row = (
      await db.query<{ account_id: string | null }>(
        `SELECT account_id FROM sites WHERE domain = $1
         UNION ALL SELECT s.account_id FROM domains d JOIN sites s ON s.id = d.site_id WHERE d.name = $1 LIMIT 1`,
        [domain],
      )
    ).rows[0];
    if (!row) throw notFound('Dominio');
    ensureOwned(req, row.account_id, 'Dominio');
    return row.account_id;
  }

  async function mailboxFor(req: FastifyRequest, id: string) {
    const m = (await db.query<{ address: string; account_id: string | null }>('SELECT address, account_id FROM mailboxes WHERE id = $1', [id])).rows[0];
    if (!m) throw notFound('Buzón');
    ensureOwned(req, m.account_id, 'Buzón');
    return m;
  }

  r.get('/mail', 'mail:read', async (req): Promise<{ installed: boolean; mailboxes: MailboxDTO[] }> => {
    const status = await app.agent.call<{ components: Record<string, string> }>('versions.status', {});
    const res = await db.query<{ id: string; address: string; quota_mb: number; created_at: Date }>(
      'SELECT id, address, quota_mb, created_at FROM mailboxes WHERE ($1::uuid IS NULL OR account_id = $1) ORDER BY address',
      [scopeOf(req)],
    );
    return {
      installed: status.components?.MAIL === '1',
      mailboxes: res.rows.map((m) => ({ id: m.id, address: m.address, quotaMb: m.quota_mb, createdAt: iso(m.created_at)! })),
    };
  });

  r.post('/mail', 'mail:write', async (req, reply) => {
    const b = parse(z.object({ address: mailAddressSchema, password: servicePasswordSchema.optional(), quotaMb: quota.default(512) }), req.body);
    const owner = await domainOwner(req, b.address.split('@')[1]!);
    const password = b.password ?? randomServicePassword();
    await withAccountLock(owner, async () => {
      if (owner) {
        await requireFeature(db, owner, 'mail');
        const p = (
          await db.query<{ max_mailboxes: number | null; disk_mb: number | null; used: number; quotas: number }>(
            `SELECT p.max_mailboxes, p.disk_mb, (SELECT count(*) FROM mailboxes WHERE account_id = a.id)::int AS used,
                    (SELECT COALESCE(sum(quota_mb), 0) FROM mailboxes WHERE account_id = a.id)::int AS quotas
               FROM accounts a JOIN plans p ON p.id = a.plan_id WHERE a.id = $1`,
            [owner],
          )
        ).rows[0]!;
        if (p.max_mailboxes !== null && p.used >= p.max_mailboxes) throw new HttpError(403, 'LIMIT_REACHED', `Su plan permite hasta ${p.max_mailboxes} buzones`);
        if (p.disk_mb !== null && p.quotas + b.quotaMb > p.disk_mb) throw new HttpError(403, 'QUOTA_EXCEEDED', 'La suma de las cuotas de correo supera el disco de su plan');
      }
      const { hash } = await app.agent.call<{ hash: string }>('mail.hash', { password });
      try {
        await db.query('INSERT INTO mailboxes (account_id, address, password_hash, quota_mb) VALUES ($1,$2,$3,$4)', [owner, b.address, hash, b.quotaMb]);
      } catch (e) {
        if (isUniqueViolation(e)) throw conflict('El buzón ya existe');
        throw e;
      }
      try {
        await syncMail(app, actor(req));
      } catch (e) {
        await db.query('DELETE FROM mailboxes WHERE address = $1', [b.address]);
        throw e;
      }
    });
    await audit(db, req, 'mail.create', b.address);
    return reply.status(201).send({ ok: true, generatedPassword: b.password ? null : password });
  });

  r.patch('/mail/:id', 'mail:write', async (req) => {
    const id = uuidParam(req);
    const b = parse(z.object({ password: servicePasswordSchema.optional(), quotaMb: quota.optional() }), req.body);
    const m = await mailboxFor(req, id);
    if (!b.password && !b.quotaMb) throw badRequest('No hay cambios que aplicar');
    const hash = b.password ? (await app.agent.call<{ hash: string }>('mail.hash', { password: b.password })).hash : null;
    await db.query('UPDATE mailboxes SET password_hash = COALESCE($2, password_hash), quota_mb = COALESCE($3, quota_mb) WHERE id = $1', [id, hash, b.quotaMb ?? null]);
    await syncMail(app, actor(req));
    await audit(db, req, 'mail.update', m.address);
    return { ok: true };
  });

  r.del('/mail/:id', 'mail:write', async (req) => {
    const id = uuidParam(req);
    const m = await mailboxFor(req, id);
    await db.query('DELETE FROM mailboxes WHERE id = $1', [id]);
    await syncMail(app, actor(req));
    await audit(db, req, 'mail.delete', m.address);
    return { ok: true };
  });

  /** Registros que debe publicar el dominio para que el correo se entregue y no caiga en spam. */
  r.get('/mail/dns/:domain', 'mail:read', async (req) => {
    const domain = parse(mailAddressSchema, `x@${(req.params as { domain: string }).domain}`).split('@')[1]!;
    await domainOwner(req, domain);
    const { dkim } = await syncMail(app, actor(req));
    const status = await app.agent.call<{ components: Record<string, string> }>('versions.status', {});
    const host = status.components?.MAIL_HOSTNAME ?? `mail.${domain}`;
    return {
      records: [
        { name: '@', type: 'MX', value: host, priority: 10 },
        { name: '@', type: 'TXT', value: 'v=spf1 mx -all', priority: null },
        ...(dkim[domain] ? [{ name: 'dogpanel._domainkey', type: 'TXT', value: dkim[domain], priority: null }] : []),
        { name: '_dmarc', type: 'TXT', value: `v=DMARC1; p=quarantine; rua=mailto:postmaster@${domain}`, priority: null },
      ],
    };
  });
}
