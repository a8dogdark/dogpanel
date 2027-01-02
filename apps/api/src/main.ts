import { loadConfig } from './config.js';
import { createDb, migrate } from './db.js';
import { createAgentClient } from './lib/agent-client.js';
import { buildApp } from './app.js';
import { enforceUsage, upgradeSites } from './lib/hosting.js';
import { reconcileTasks } from './lib/task-log.js';
import { startScheduler } from './scheduler.js';
import { watchBans } from './lib/bans.js';
import { dailyUpdateCheck } from './lib/system-updates.js';
import { resetReservations, storageTick, syncSftpGuard } from './lib/storage.js';

async function main() {
  const config = loadConfig();
  const db = await createDb(config.databaseUrl);
  await migrate(db, config.migrationsDir, (m) => console.log(m));
  const agent = createAgentClient(config.agentSocket, config.agentSecret);
  const app = await buildApp({
    config,
    db,
    agent,
    logger: {
      level: config.logLevel,
      redact: ['req.headers.cookie', 'req.headers["x-csrf-token"]', 'req.body.password'],
    },
  });
  // Si la API arranca en plena actualización, sigue sin admitir cambios hasta que termine.
  await app.maintenance.refresh();
  const stop = config.schedulerEnabled
    ? startScheduler(db, agent, (m) => app.log.info(m), () => enforceUsage(app, (m) => app.log.info(m)), {
        paused: () => app.maintenance.isActive(),
        releaseFetch: config.releaseFetch,
        everyMinute: () => storageTick(app),
        // Bloqueos de Fail2ban (cada minuto) y actualizaciones del sistema (una vez al día).
        background: [() => watchBans(app), () => dailyUpdateCheck(app)],
      })
    : () => {};
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`DOGPANEL API escuchando en http://${config.host}:${config.port} (bd=${db.kind})`);

  // Espera al agente (arranca antes, pero puede tardar unos segundos) y migra los sitios.
  void (async () => {
    for (let i = 0; i < 30; i++) {
      try {
        await agent.call('agent.ping', {});
        await resetReservations(app);
        await syncSftpGuard(app);
        await reconcileTasks(app, (m) => app.log.info(m));
        await upgradeSites(app, (m) => app.log.info(m));
        return;
      } catch (e) {
        app.log.warn(`Actualización de sitios pendiente: ${e instanceof Error ? e.message : e}`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  })();

  const shutdown = async () => {
    stop();
    await app.close();
    await db.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
}

main().catch((e: unknown) => {
  console.error('Error fatal de la API:', e instanceof Error ? e.message : e);
  process.exit(1);
});
