import { promises as fs } from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.js';
import { Executor } from './exec.js';
import { closeInterrupted } from './operations.js';
import { detectPlatform } from './platform.js';
import { createCtx } from './context.js';
import { createAgentServer, listenOnSocket } from './server.js';
import { startSftpGuard } from './sftp-guard.js';
import { HELPER_FLAG, runSiteFsHelper } from './sitefs-run.js';

async function main() {
  // Proceso auxiliar sin privilegios para las operaciones de archivos de un sitio.
  if (process.argv[2] === HELPER_FLAG) return runSiteFsHelper(process.argv[3]!);

  const config = loadConfig();
  if (config.mode === 'production' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    console.error('El agente en modo producción debe ejecutarse como root (lo gestiona systemd).');
    process.exit(1);
  }
  const platform = await detectPlatform();
  const exec = new Executor(config.mode === 'sandbox', (cmd, args) => {
    console.log(`[sandbox] (no ejecutado) ${cmd} ${args.join(' ')}`);
  });

  if (config.mode === 'sandbox') {
    for (const d of [config.sitesRoot, config.backupDir, config.logDir, config.stateDir]) await fs.mkdir(d, { recursive: true });
  }

  await closeInterrupted(config.stateDir);

  const server = createAgentServer({ config, exec, platform });
  await listenOnSocket(server, config.socketPath);

  if (config.socketGroup && config.mode === 'production') {
    const g = await exec.run('getent', ['group', config.socketGroup], { allowFailure: true });
    const gid = Number(g.stdout.split(':')[2]);
    if (Number.isFinite(gid)) {
      // Solo root y el grupo del panel pueden atravesar el directorio y usar el socket.
      await fs.chown(path.dirname(config.socketPath), 0, gid);
      await fs.chmod(path.dirname(config.socketPath), 0o750);
      await fs.chown(config.socketPath, 0, gid);
    }
  }

  console.log(
    `DOGPANEL agente escuchando en ${config.socketPath} (modo=${config.mode}, so=${platform.prettyName}, systemd=${platform.systemd})`,
  );

  if (config.mode === 'production') startSftpGuard(createCtx(config, exec, platform, 'sftp-guard'), (m) => console.log(m));

  const shutdown = () => {
    console.log('Deteniendo agente…');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e: unknown) => {
  console.error('Error fatal del agente:', e instanceof Error ? e.message : e);
  process.exit(1);
});
