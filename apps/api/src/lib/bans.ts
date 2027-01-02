import type { FastifyInstance } from 'fastify';
import { jailInfo, WEB_ATTACK_JAIL, type BanDTO, type BanEvent, type Fail2banState } from '@dogpanel/shared';
import type { Db } from '../db.js';
import { iso } from './services.js';

/**
 * Historial de bloqueos. Fail2ban solo recuerda los vigentes: aquí se anota cuándo aparece y
 * cuándo desaparece cada uno, para poder consultarlo aunque sus registros hayan rotado.
 */

interface BanRow {
  id: string;
  ip: string;
  jail: string;
  banned_at: Date;
  expires_at: Date | null;
  ended_at: Date | null;
  ended_by: string | null;
  manual: boolean;
  created_by: string | null;
}

/** Dos horas de bloqueo que difieren en esto son el mismo bloqueo visto por dos fuentes. */
const SAME_MS = 10_000;

export async function syncBans(db: Db, state: Fail2banState, now = new Date()): Promise<void> {
  // Con Fail2ban detenido no se sabe nada: no se da ningún bloqueo por terminado.
  if (!state.running) return;
  const open = (await db.query<BanRow>('SELECT * FROM ip_bans WHERE ended_at IS NULL')).rows;
  const seen = new Set<string>();
  for (const jail of state.jails) {
    for (const ban of jail.banned) {
      const row = open.find((r) => r.ip === ban.ip && r.jail === jail.name);
      if (row && (!ban.bannedAt || Math.abs(new Date(row.banned_at).getTime() - Date.parse(ban.bannedAt)) < SAME_MS)) {
        seen.add(String(row.id));
        continue;
      }
      // Volvió a bloquearse: el anterior se cierra más abajo.
      await db.query(
        `INSERT INTO ip_bans (ip, jail, banned_at, expires_at) VALUES ($1,$2,$3,$4)
         ON CONFLICT (ip, jail, banned_at) DO UPDATE SET expires_at = EXCLUDED.expires_at, ended_at = NULL, ended_by = NULL`,
        [ban.ip, jail.name, ban.bannedAt ?? now.toISOString(), ban.expiresAt],
      );
    }
  }
  for (const row of open) {
    if (seen.has(String(row.id))) continue;
    const expired = row.expires_at !== null && new Date(row.expires_at).getTime() <= now.getTime();
    await db.query('UPDATE ip_bans SET ended_at = $2, ended_by = $3 WHERE id = $1', [row.id, expired ? new Date(row.expires_at!).toISOString() : now.toISOString(), expired ? 'expirado' : 'fail2ban']);
  }
  await db.query("DELETE FROM ip_bans WHERE ended_at < now() - interval '365 days'");
}

const detections = (events: BanEvent[], ip: string, jail: string): number =>
  events.filter((e) => e.ip === ip && e.jail === jail && e.type === (jail === WEB_ATTACK_JAIL ? 'Attack' : 'Found')).length;

function reasonFor(events: BanEvent[], ip: string, jail: string): string {
  const base = jailInfo(jail).reason;
  const rules = jail === WEB_ATTACK_JAIL ? [...new Set(events.filter((e) => e.ip === ip && e.type === 'Attack').map((e) => e.rule))] : [];
  return rules.length ? `${base}: ${rules.join(', ')}` : base;
}

/** Vigentes e historial, juntando lo anotado en la base con lo que aún dicen los registros. */
export async function banList(db: Db, state: Fail2banState, ip?: string): Promise<{ active: BanDTO[]; history: BanDTO[] }> {
  const rows = (await db.query<BanRow>('SELECT * FROM ip_bans WHERE ($1::text IS NULL OR ip = $1) ORDER BY banned_at DESC LIMIT 1000', [ip ?? null])).rows;
  const dto = (jail: string, address: string, extra: Partial<BanDTO>): BanDTO => ({
    ip: address,
    jail,
    service: jailInfo(jail).service,
    reason: reasonFor(state.events, address, jail),
    bannedAt: null,
    expiresAt: null,
    endedAt: null,
    endedBy: null,
    active: false,
    events: detections(state.events, address, jail),
    manual: false,
    createdBy: null,
    ...extra,
  });
  const fromRow = (r: BanRow, active: boolean) =>
    dto(r.jail, r.ip, { bannedAt: iso(r.banned_at), expiresAt: iso(r.expires_at), endedAt: iso(r.ended_at), endedBy: r.ended_by, active, manual: r.manual, createdBy: r.created_by });

  const active: BanDTO[] = [];
  for (const jail of state.jails) {
    for (const ban of jail.banned) {
      if (ip && ban.ip !== ip) continue;
      const row = rows.find((r) => r.ip === ban.ip && r.jail === jail.name && !r.ended_at);
      active.push(row ? fromRow(row, true) : dto(jail.name, ban.ip, { bannedAt: ban.bannedAt, expiresAt: ban.expiresAt, active: true }));
    }
  }
  const known = (e: { ip: string; jail: string; at: string }) =>
    rows.some((r) => r.ip === e.ip && r.jail === e.jail && Math.abs(new Date(r.banned_at).getTime() - Date.parse(e.at)) < SAME_MS) ||
    active.some((a) => a.ip === e.ip && a.jail === e.jail && a.bannedAt && Math.abs(Date.parse(a.bannedAt) - Date.parse(e.at)) < SAME_MS);
  const logged = state.events
    .filter((e) => e.type === 'Ban' && (!ip || e.ip === ip) && !known(e))
    .map((e) => {
      const end = state.events.find((u) => u.type === 'Unban' && u.ip === e.ip && u.jail === e.jail && u.at >= e.at);
      return dto(e.jail, e.ip, { bannedAt: e.at, endedAt: end?.at ?? null });
    });
  const history = [...rows.filter((r) => r.ended_at).map((r) => fromRow(r, false)), ...logged].sort((a, b) => (b.bannedAt ?? '').localeCompare(a.bannedAt ?? ''));
  active.sort((a, b) => (b.bannedAt ?? '').localeCompare(a.bannedAt ?? ''));
  return { active, history: history.slice(0, 500) };
}

const watching = new WeakSet<Db>();

/** Anota los bloqueos nuevos y los terminados aunque nadie tenga abierta la pantalla. */
export async function watchBans(app: FastifyInstance): Promise<void> {
  if (watching.has(app.db)) return;
  watching.add(app.db);
  try {
    await syncBans(app.db, await app.agent.call<Fail2banState>('security.fail2ban', {}, { timeoutMs: 120_000, actor: 'scheduler' }));
  } finally {
    watching.delete(app.db);
  }
}
