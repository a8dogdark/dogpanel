import { cronMatches, parseCron, type SystemMetrics } from '@dogpanel/shared';
import type { Db } from './db.js';
import type { AgentClient } from './lib/agent-client.js';
import { CHECK_EVERY_MS, checkRelease, readRelease } from './lib/panel-release.js';
import { applyRetention, makeRoomForScheduled, performBackup } from './lib/backup-runner.js';

/**
 * Programador interno de la API (un tick por minuto):
 *  - muestrea métricas del sistema (historial de 7 días);
 *  - ejecuta backups programados y aplica la retención;
 *  - limpia sesiones expiradas, tareas y auditoría antigua.
 */
export function startScheduler(
  db: Db,
  agent: AgentClient,
  log: (msg: string) => void,
  usage?: () => Promise<void>,
  panel: { paused?: () => Promise<boolean>; releaseFetch?: typeof fetch; everyMinute?: () => Promise<void>; background?: Array<() => Promise<unknown>> } = {},
): () => void {
  let running = false;
  const running_backups = new Set<string>();

  async function sampleMetrics() {
    const m = await agent.call<SystemMetrics>('system.metrics', {}, { timeoutMs: 10_000 });
    const root = m.disks.find((d) => d.mount === '/') ?? m.disks[0];
    await db.query(
      'INSERT INTO metric_samples (ts, cpu, mem_used, mem_total, disk_used, disk_total, net_rx, net_tx) VALUES (date_trunc(\'minute\', now()),$1,$2,$3,$4,$5,$6,$7) ON CONFLICT (ts) DO NOTHING',
      [m.cpu.usage, m.memory.used, m.memory.total, root?.used ?? 0, root?.total ?? 0, m.network.rxBytes, m.network.txBytes],
    );
  }

  async function runSchedules(now: Date) {
    const res = await db.query<{ id: string; site_id: string; schedule: string; retention: number; include_databases: boolean; last_run_at: Date | null }>(
      'SELECT id, site_id, schedule, retention, include_databases, last_run_at FROM backup_schedules WHERE enabled',
    );
    for (const s of res.rows) {
      let due: boolean;
      try {
        due = cronMatches(parseCron(s.schedule), now);
      } catch {
        continue;
      }
      const lastMinute = s.last_run_at ? Math.floor(new Date(s.last_run_at).getTime() / 60_000) : -1;
      if (!due || lastMinute === Math.floor(now.getTime() / 60_000) || running_backups.has(s.id)) continue;
      running_backups.add(s.id);
      await db.query('UPDATE backup_schedules SET last_run_at = now() WHERE id = $1', [s.id]);
      void (async () => {
        try {
          const dbIds = s.include_databases
            ? (await db.query<{ id: string }>('SELECT id FROM databases WHERE site_id = $1', [s.site_id])).rows.map((x) => x.id)
            : [];
          await makeRoomForScheduled(db, agent, s.site_id, s.id);
          await performBackup(db, agent, { siteId: s.site_id, databaseIds: dbIds, includeFiles: true, kind: 'scheduled', scheduleId: s.id, actor: 'scheduler' });
          const removed = await applyRetention(db, agent, s.id, s.retention);
          log(`Backup programado ${s.id} completado (retención: ${removed} eliminados)`);
        } catch (e) {
          log(`Backup programado ${s.id} falló: ${e instanceof Error ? e.message : e}`);
        } finally {
          running_backups.delete(s.id);
        }
      })();
    }
  }

  async function cleanup() {
    await db.query('DELETE FROM sessions WHERE expires_at < now()');
    await db.query("DELETE FROM metric_samples WHERE ts < now() - interval '7 days'");
    await db.query("DELETE FROM tasks WHERE created_at < now() - interval '30 days'");
    await db.query("DELETE FROM audit_log WHERE created_at < now() - interval '365 days'");
  }

  async function tick() {
    if (running) return;
    running = true;
    const now = new Date();
    try {
      // Durante la actualización del panel no se escribe nada en la base de datos.
      if (await panel.paused?.()) return;
      // Versiones nuevas de DOGPANEL: solo se detectan; instalar lo autoriza un administrador.
      const { checkedAt } = await readRelease(db);
      if (!checkedAt || now.getTime() - Date.parse(checkedAt) >= CHECK_EVERY_MS) {
        await checkRelease(db, panel.releaseFetch).catch((e: unknown) => log(`Versiones de DOGPANEL: ${e instanceof Error ? e.message : e}`));
      }
      // Sin esperar: consultar repositorios puede tardar minutos. Cada tarea evita solaparse consigo misma.
      for (const job of panel.background ?? []) void job().catch((e: unknown) => log(`Tarea periódica: ${e instanceof Error ? e.message : e}`));
      await sampleMetrics().catch((e: unknown) => log(`Métricas: ${e instanceof Error ? e.message : e}`));
      await panel.everyMinute?.().catch((e: unknown) => log(`Almacenamiento: ${e instanceof Error ? e.message : e}`));
      await runSchedules(now).catch((e: unknown) => log(`Programador de backups: ${e instanceof Error ? e.message : e}`));
      // Disco y tráfico de las cuentas, cada 5 minutos.
      if (usage && now.getMinutes() % 5 === 0) await usage().catch((e: unknown) => log(`Consumo: ${e instanceof Error ? e.message : e}`));
      if (now.getMinutes() === 0) await cleanup().catch(() => {});
    } finally {
      running = false;
    }
  }

  // Alinear al inicio de cada minuto.
  let interval: NodeJS.Timeout | null = null;
  const first = setTimeout(() => {
    void tick();
    interval = setInterval(() => void tick(), 60_000);
  }, 60_000 - (Date.now() % 60_000) + 500);
  void tick();
  return () => {
    clearTimeout(first);
    if (interval) clearInterval(interval);
  };
}
