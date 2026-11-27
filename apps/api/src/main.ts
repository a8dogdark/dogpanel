import { loadConfig } from './config.js';
import { createDb, migrate } from './db.js';
import { createAgentClient } from './lib/agent-client.js';
import { buildApp } from './app.js';
import { startScheduler } from './scheduler.js';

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
  const stop = config.schedulerEnabled ? startScheduler(db, agent, (m) => app.log.info(m)) : () => {};
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`DOGPANEL API escuchando en http://${config.host}:${config.port} (bd=${db.kind})`);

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
