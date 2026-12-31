import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  CLOUDFLARE_STATUS_LABEL,
  cloudflareTokenSchema,
  cloudflareZoneSchema,
  domainInZone,
  type CloudflareDTO,
  type CloudflareStatus,
} from '@dogpanel/shared';
import { cloudflareKey, probeToken } from '../lib/cloudflare.js';
import { HttpError, parse } from '../lib/errors.js';
import { requireFeature } from '../lib/hosting.js';
import { audit, iso } from '../lib/services.js';
import { decryptSecret, encryptSecret } from '../lib/totp.js';
import { router, siteFor, uuidParam } from './helpers.js';

interface Row {
  token_enc: string;
  token_hint: string;
  account_id: string | null;
  account_name: string | null;
  zone_id: string | null;
  zone_name: string | null;
  status: CloudflareStatus;
  checked_at: Date;
}

/** Propietario de una conexión: el panel (siteId null) o un sitio concreto. */
interface Target {
  siteId: string | null;
  domain: string | null;
  accountId: string | null;
}

const RATE = { rateLimit: { max: 10, timeWindow: '1 minute' } };

export async function cloudflareRoutes(app: FastifyInstance) {
  const db = app.db;
  const r = router(app);
  const key = cloudflareKey(app.cfg.mfaKey);
  const owner = (t: Target) => `cloudflare:${t.siteId ?? 'panel'}`;
  const probe = (token: string) => probeToken(token, app.cfg.cloudflareFetch);

  const load = async (t: Target) =>
    (await db.query<Row>('SELECT * FROM cloudflare_connections WHERE site_id IS NOT DISTINCT FROM $1::uuid', [t.siteId])).rows[0];

  const dto = (t: Target, row: Row | undefined): CloudflareDTO => ({
    status: row?.status ?? 'not_configured',
    tokenHint: row?.token_hint ?? null,
    accountId: row?.account_id ?? null,
    accountName: row?.account_name ?? null,
    zoneId: row?.zone_id ?? null,
    zoneName: row?.zone_name ?? null,
    checkedAt: row ? iso(row.checked_at) : null,
    domain: t.domain,
  });

  const stored = async (t: Target) => {
    const row = await load(t);
    if (!row) throw new HttpError(409, 'CLOUDFLARE_NOT_CONFIGURED', 'Cloudflare no está configurado');
    return { row, token: decryptSecret(key, owner(t), row.token_enc) };
  };

  const failed = (status: CloudflareStatus) =>
    new HttpError(422, `CLOUDFLARE_${status.toUpperCase()}`, `Cloudflare: ${CLOUDFLARE_STATUS_LABEL[status]}`);

  /** Las zonas que sirven para este propietario: en un sitio, solo las de su dominio. */
  const usable = <Z extends { name: string }>(t: Target, zones: Z[]) => (t.domain ? zones.filter((z) => domainInZone(t.domain!, z.name)) : zones);

  function mount(base: string, readPerm: 'settings:write' | 'domains:read', writePerm: 'settings:write' | 'domains:write', target: (req: FastifyRequest, needPlan: boolean) => Promise<Target>) {
    r.get(base, readPerm, async (req) => {
      const t = await target(req, true);
      return dto(t, await load(t));
    });

    r.put(base, writePerm, async (req) => {
      const t = await target(req, true);
      const { token } = parse(cloudflareTokenSchema, req.body);
      const found = await probe(token);
      // Solo se guarda un token que funciona; uno malo no sustituye al anterior.
      if (found.status !== 'connected') throw failed(found.status);
      await db.query('DELETE FROM cloudflare_connections WHERE site_id IS NOT DISTINCT FROM $1::uuid', [t.siteId]);
      await db.query('INSERT INTO cloudflare_connections (site_id, token_enc, token_hint, status) VALUES ($1, $2, $3, $4)', [
        t.siteId,
        encryptSecret(key, owner(t), token),
        token.slice(-4),
        found.status,
      ]);
      await audit(db, req, 'cloudflare.connect', t.domain ?? 'panel');
      return dto(t, await load(t));
    }, RATE);

    r.get(`${base}/zones`, readPerm, async (req) => {
      const t = await target(req, true);
      const { token } = await stored(t);
      const found = await probe(token);
      if (found.status !== 'connected') throw failed(found.status);
      return { zones: usable(t, found.zones) };
    }, RATE);

    r.put(`${base}/zone`, writePerm, async (req) => {
      const t = await target(req, true);
      const { zoneId } = parse(cloudflareZoneSchema, req.body);
      const { token } = await stored(t);
      const found = await probe(token);
      if (found.status !== 'connected') throw failed(found.status);
      const zone = found.zones.find((z) => z.id === zoneId);
      if (!zone) throw new HttpError(404, 'NOT_FOUND', 'Zona no disponible con este token');
      if (!usable(t, [zone]).length) {
        throw new HttpError(422, 'CLOUDFLARE_ZONE_MISMATCH', `La zona ${zone.name} no corresponde al dominio ${t.domain}`);
      }
      await db.query(
        `UPDATE cloudflare_connections SET account_id = $2, account_name = $3, zone_id = $4, zone_name = $5, status = 'connected', checked_at = now()
         WHERE site_id IS NOT DISTINCT FROM $1::uuid`,
        [t.siteId, zone.accountId, zone.accountName, zone.id, zone.name],
      );
      await audit(db, req, 'cloudflare.zone', t.domain ?? 'panel', true, { zone: zone.name });
      return dto(t, await load(t));
    }, RATE);

    r.post(`${base}/check`, writePerm, async (req) => {
      const t = await target(req, true);
      const { row, token } = await stored(t);
      const found = await probe(token);
      let status = found.status;
      if (status === 'connected' && row.zone_id && !found.zones.some((z) => z.id === row.zone_id)) status = 'insufficient_permissions';
      await db.query('UPDATE cloudflare_connections SET status = $2, checked_at = now() WHERE site_id IS NOT DISTINCT FROM $1::uuid', [t.siteId, status]);
      return dto(t, await load(t));
    }, RATE);

    // Retirar la conexión siempre se permite, aunque el plan ya no incluya la función.
    r.del(base, writePerm, async (req) => {
      const t = await target(req, false);
      await db.query('DELETE FROM cloudflare_connections WHERE site_id IS NOT DISTINCT FROM $1::uuid', [t.siteId]);
      await audit(db, req, 'cloudflare.disconnect', t.domain ?? 'panel');
      return { ok: true };
    });
  }

  mount('/integrations/cloudflare', 'settings:write', 'settings:write', async () => ({ siteId: null, domain: null, accountId: null }));

  mount('/sites/:id/cloudflare', 'domains:read', 'domains:write', async (req, needPlan) => {
    const s = await siteFor(db, req, uuidParam(req));
    if (needPlan) await requireFeature(db, s.account_id, 'cloudflare');
    return { siteId: s.id, domain: s.domain, accountId: s.account_id };
  });
}
