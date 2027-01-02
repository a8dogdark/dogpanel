import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { ipSchema, jailInfo, jailSchema, type BanDetailDTO, type BansDTO, type Fail2banState, type LockedUserDTO } from '@dogpanel/shared';
import { badRequest, HttpError, notFound, parse } from '../lib/errors.js';
import { banList, syncBans } from '../lib/bans.js';
import { audit, iso } from '../lib/services.js';
import { actor, router, uuidParam } from './helpers.js';

/** Bloqueos de IP (Fail2ban) y cuentas bloqueadas por intentos fallidos. Son cosas distintas. */
export async function securityRoutes(app: FastifyInstance) {
  const r = router(app);
  const db = app.db;

  const read = async (who: string): Promise<Fail2banState> => {
    const state = await app.agent.call<Fail2banState>('security.fail2ban', {}, { timeoutMs: 120_000, actor: who });
    await syncBans(db, state);
    return state;
  };
  const blocks = (ip: string) => app.agent.call<{ jails: string[]; firewall: string[] }>('security.blocks', { ip }, { timeoutMs: 120_000 });
  const ipParam = (v: unknown) => parse(ipSchema, v);

  r.get('/security/bans', 'security:read', async (req): Promise<BansDTO> => {
    const state = await read(actor(req));
    return {
      installed: state.installed,
      running: state.running,
      jails: state.jails.map((j) => ({ name: j.name, service: jailInfo(j.name).service, currentlyBanned: j.currentlyBanned, totalBanned: j.totalBanned, totalFailed: j.totalFailed })),
      ...(await banList(db, state)),
      trusted: state.trusted,
      myIp: req.ip,
    };
  });

  r.get('/security/bans/:ip', 'security:read', async (req): Promise<BanDetailDTO & { blocks: { jails: string[]; firewall: string[] } }> => {
    const ip = ipParam((req.params as { ip: string }).ip);
    const state = await read(actor(req));
    const { active, history } = await banList(db, state, ip);
    return { ip, bans: [...active, ...history], events: state.events.filter((e) => e.ip === ip).slice(-200), blocks: await blocks(ip) };
  });

  r.post('/security/bans', 'security:write', async (req) => {
    const b = parse(z.object({ ip: ipSchema, jail: jailSchema }).strict(), req.body);
    if (b.ip === req.ip) throw badRequest('Es la dirección desde la que está conectado: bloquearla le dejaría fuera');
    await app.agent.call('security.ban', b, { actor: actor(req) });
    await read(actor(req));
    await db.query('UPDATE ip_bans SET manual = true, created_by = $3 WHERE ip = $1 AND jail = $2 AND ended_at IS NULL', [b.ip, b.jail, actor(req)]);
    await audit(db, req, 'security.ip_ban', b.ip, true, { jail: b.jail });
    return { ok: true };
  });

  r.post('/security/bans/unban', 'security:write', async (req) => {
    const b = parse(z.object({ ip: ipSchema, jail: jailSchema, all: z.boolean().default(false) }).strict(), req.body);
    await read(actor(req));
    const jails = b.all ? [...new Set([b.jail, ...(await blocks(b.ip)).jails])] : [b.jail];
    for (const jail of jails) {
      await app.agent.call('security.unban', { jail, ip: b.ip }, { timeoutMs: 120_000, actor: actor(req) });
      await db.query('UPDATE ip_bans SET ended_at = now(), ended_by = $3 WHERE ip = $1 AND jail = $2 AND ended_at IS NULL', [b.ip, jail, actor(req)]);
      await audit(db, req, 'security.ip_unban', b.ip, true, { jail });
    }
    // Se informa de lo que de verdad sigue restringiéndola.
    return { ok: true, unbanned: jails, remaining: await blocks(b.ip) };
  });

  r.put('/security/trusted', 'security:write', async (req) => {
    const b = parse(z.object({ ips: z.array(ipSchema).max(100) }).strict(), req.body);
    await app.agent.call('security.trusted', b, { timeoutMs: 120_000, actor: actor(req) });
    await audit(db, req, 'security.trusted_ips', null, true, { ips: b.ips });
    return { ok: true };
  });

  // ───────────── Cuentas bloqueadas ─────────────

  r.get('/security/locked-users', 'security:read', async (): Promise<LockedUserDTO[]> => {
    const res = await db.query<{ id: string; username: string; role: LockedUserDTO['role']; failed_attempts: number; mfa_failed: number; locked_until: Date; ip: string | null }>(
      `SELECT u.id, u.username, u.role, u.failed_attempts, u.mfa_failed, u.locked_until,
              (SELECT a.ip FROM audit_log a WHERE a.action LIKE 'auth.%' AND NOT a.success AND lower(a.target) = lower(u.username) ORDER BY a.created_at DESC LIMIT 1) AS ip
         FROM users u WHERE u.locked_until > now() ORDER BY u.locked_until DESC`,
    );
    return res.rows.map((u) => ({
      id: u.id,
      username: u.username,
      role: u.role,
      failedAttempts: u.failed_attempts,
      reason: u.failed_attempts > 0 ? 'Intentos de inicio de sesión con contraseña incorrecta' : 'Códigos de doble factor incorrectos',
      lockedUntil: iso(u.locked_until)!,
      lastAttemptIp: u.ip,
    }));
  });

  r.post('/security/locked-users/:id/unlock', 'security:write', async (req) => {
    const u = (await db.query<{ id: string; username: string; role: string }>('SELECT id, username, role FROM users WHERE id = $1', [uuidParam(req)])).rows[0];
    if (!u) throw notFound('Usuario');
    if (u.role !== 'client' && req.user!.role !== 'admin') throw new HttpError(403, 'FORBIDDEN', 'Solo la cuenta principal desbloquea a otro administrador');
    await db.query('UPDATE users SET failed_attempts = 0, mfa_failed = 0, locked_until = NULL, updated_at = now() WHERE id = $1', [u.id]);
    await audit(db, req, 'security.user_unlock', u.username);
    return { ok: true };
  });
}
