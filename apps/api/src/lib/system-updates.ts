import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { BootDTO, UpdateCheck } from '@dogpanel/shared';
import { iso } from './services.js';

/** Última comprobación de actualizaciones del sistema. Solo detecta: instalar lo decide el administrador. */

export const OS_CHECK_EVERY_MS = 24 * 3600_000;
/** Tras un fallo (sin red, gestor ocupado) no se espera un día entero. */
const OS_RETRY_MS = 3600_000;
/** Bases de datos con una comprobación automática en marcha (evita dos gestores a la vez). */
const checking = new WeakSet<object>();

export const autoCheckRunning = (app: FastifyInstance): boolean => checking.has(app.db);

export interface UpdateState {
  checkedAt: string | null;
  attemptedAt: string | null;
  result: UpdateCheck | null;
  error: string | null;
}

export async function readUpdateState(app: FastifyInstance): Promise<UpdateState> {
  const r = (await app.db.query<{ checked_at: Date | null; attempted_at: Date | null; result: UpdateCheck | null; error: string | null }>('SELECT * FROM system_update_state')).rows[0];
  return { checkedAt: iso(r?.checked_at), attemptedAt: iso(r?.attempted_at), result: r?.result ?? null, error: r?.error ?? null };
}

/** Un fallo no borra el último resultado bueno: el aviso de pendientes se mantiene. */
export async function saveCheck(app: FastifyInstance, ok: boolean, value: unknown): Promise<void> {
  if (ok) {
    await app.db.query(
      `INSERT INTO system_update_state (id, checked_at, attempted_at, result, error) VALUES (true, now(), now(), $1::jsonb, NULL)
       ON CONFLICT (id) DO UPDATE SET checked_at = now(), attempted_at = now(), result = EXCLUDED.result, error = NULL`,
      [JSON.stringify(value)],
    );
  } else {
    await app.db.query(
      `INSERT INTO system_update_state (id, attempted_at, error) VALUES (true, now(), $1)
       ON CONFLICT (id) DO UPDATE SET attempted_at = now(), error = EXCLUDED.error`,
      [String(value).slice(0, 2000)],
    );
  }
}

/** Arrancado después de la última comprobación: el aviso de reinicio y la lista pueden no valer ya. */
export async function rebootedSince(app: FastifyInstance, checkedAt: string | null): Promise<boolean> {
  if (!checkedAt) return false;
  const boot = await app.agent.call<BootDTO>('system.boot', {}, { timeoutMs: 10_000 }).catch(() => null);
  return boot !== null && Date.parse(boot.bootedAt) > Date.parse(checkedAt);
}

/** Una vez al día desde el programador. Devuelve true si llegó a consultar. */
export async function dailyUpdateCheck(app: FastifyInstance, now = new Date()): Promise<boolean> {
  if (checking.has(app.db)) return false;
  checking.add(app.db);
  try {
    const state = await readUpdateState(app);
    const wait = state.error ? OS_RETRY_MS : OS_CHECK_EVERY_MS;
    const recent = state.attemptedAt !== null && now.getTime() - Date.parse(state.attemptedAt) < wait;
    if (recent && !(await rebootedSince(app, state.checkedAt))) return false;
    const busy = await app.db.query("SELECT 1 FROM tasks WHERE status = 'running' AND type IN ('updates.check','updates.apply','software.install')");
    if (busy.rows.length) return false;
    // Anotado antes de empezar: un reinicio del panel no la repite en bucle.
    await app.db.query('INSERT INTO system_update_state (id, attempted_at) VALUES (true, now()) ON CONFLICT (id) DO UPDATE SET attempted_at = now()');
    try {
      await saveCheck(app, true, await app.agent.call<UpdateCheck>('updates.check', { operationId: randomUUID() }, { timeoutMs: 1_800_000, actor: 'scheduler' }));
    } catch (e) {
      await saveCheck(app, false, e instanceof Error ? e.message : e);
    }
    return true;
  } finally {
    checking.delete(app.db);
  }
}
