import { ensureSiteFolder } from '../site-folders.js';
import { randomBytes } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { AgentError, chown, ensureDir, type Ctx } from '../context.js';
import { exists } from '../fsutil.js';
import { runTransient } from '../transient.js';
import { maria, pg, ident, grantPattern, dumpCommand, type Engine } from './databases.js';

/**
 * Importación y exportación de bases de datos de clientes.
 *
 * Un volcado SQL es código que escribe el cliente: nunca se ejecuta como superusuario.
 * Se ejecuta con un usuario de base de datos limitado a ESA base, dentro de una unidad
 * systemd con usuario desechable, sin red exterior y sin intérprete de órdenes
 * (así ni "\!" de psql consigue nada).
 */

const MAX_SQL_BYTES = 2 * 1024 ** 3;

const password = () => randomBytes(24).toString('base64url');

async function workDir(ctx: Ctx): Promise<string> {
  const base = path.join(ctx.config.stateDir, 'import');
  await ensureDir(base, 0o700);
  return fs.mkdtemp(path.join(base, 'w-'));
}

/** Ejecuta `file` contra la base con credenciales restringidas. `owner` = usuario de la base (PostgreSQL). */
export async function importSql(ctx: Ctx, engine: Engine, database: string, file: string, owner: string | null): Promise<void> {
  const db = ident(database);
  const pass = password();
  const dir = await workDir(ctx);
  const tmpRole = `dp_imp_${randomBytes(5).toString('hex')}`;
  try {
    let command: string[];
    let env: string;
    if (engine === 'postgresql') {
      if (!owner) throw new AgentError('NO_DB_OWNER', 'Asigne primero a la base un usuario con todos los permisos');
      const o = ident(owner);
      // Miembro del dueño de la base y con ese rol activo: los objetos quedan a su nombre.
      await pg(ctx, `SET password_encryption = 'scram-sha-256';\nCREATE ROLE "${tmpRole}" LOGIN PASSWORD '${pass}' IN ROLE "${o}";\nALTER ROLE "${tmpRole}" SET role = '${o}';`);
      env = `PGPASSWORD=${pass}\n`;
      command = ['/usr/bin/env', 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', tmpRole, '-d', db];
    } else {
      // Usuario de importación permanente por base (los disparadores y vistas quedan a su nombre).
      const user = `dp_imp_${db}`.slice(0, 32);
      await maria(
        ctx,
        `CREATE USER IF NOT EXISTS '${user}'@'localhost' IDENTIFIED BY '${pass}';\nALTER USER '${user}'@'localhost' IDENTIFIED BY '${pass}';\nGRANT ALL PRIVILEGES ON \`${grantPattern(db)}\`.* TO '${user}'@'localhost';`,
      );
      env = `MYSQL_PWD=${pass}\n`;
      command = ['/usr/bin/env', 'mariadb', '--binary-mode', '--protocol=socket', '-u', user, db];
      if (!(await exists('/usr/bin/mariadb'))) command[1] = 'mysql';
    }
    // El archivo de entorno lo lee systemd como root: la contraseña no aparece en la unidad ni en `ps`.
    // Copia propia: systemd la abre como entrada estándar y con SELinux solo puede leer archivos
    // creados aquí (los de una restauración llevan otra etiqueta).
    const input = path.join(dir, 'input.sql');
    await fs.copyFile(file, input);
    // La salida va a un archivo: en systemd 239 el journal pierde la de procesos tan breves y
    // el cliente no sabría qué línea de su volcado falló.
    const errors = path.join(dir, 'errors.log');
    const envFile = path.join(dir, 'env');
    await fs.writeFile(envFile, env, { mode: 0o600 });
    const props = [
      'DynamicUser=yes', `EnvironmentFile=${envFile}`, `StandardInput=file:${input}`, `StandardOutput=file:${errors}`, `StandardError=file:${errors}`, 'ProtectSystem=strict', 'ProtectHome=true',
      'PrivateTmp=true', 'NoNewPrivileges=true', 'IPAddressDeny=any', 'IPAddressAllow=localhost', 'MemoryMax=512M', 'TasksMax=32',
      'RuntimeMaxSec=3600', `InaccessiblePaths=-${path.dirname(ctx.config.sitesRoot)} -${ctx.config.backupDir} -${ctx.config.homesRoot}`,
      // Sin intérprete de órdenes: "\\!", "\\copy ... program" y "\\o |orden" de psql no pueden ejecutar nada.
      'InaccessiblePaths=-/usr/bin/sh -/usr/bin/bash -/usr/bin/dash',
    ];
    const r = await runTransient(ctx, props.flatMap((x) => ['-p', x]), command, 3_700_000);
    if (r.code !== 0) {
      const output = await fs.readFile(errors, 'utf8').catch(() => '');
      const tail = `${output}\n${r.stdout}${r.stderr}`.trim().split('\n').slice(-6).join('\n');
      throw new AgentError('IMPORT_FAILED', `La importación falló:\n${tail}`);
    }
  } finally {
    if (engine === 'postgresql') await pg(ctx, `DROP ROLE IF EXISTS "${tmpRole}";`).catch(() => '');
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Importa un volcado (.sql o .sql.gz) que el cliente subió a la carpeta de su sitio. */
export async function importFile(ctx: Ctx, p: { engine: Engine; name: string; slug: string; path: string; owner: string | null }) {
  const site = ctx.siteDir(p.slug);
  const source = path.join(site, p.path);
  if (!source.startsWith(site + path.sep) || !/\.sql(\.gz)?$/.test(p.path)) throw new AgentError('BAD_PATH', 'Indique un archivo .sql o .sql.gz del sitio');
  const dir = await workDir(ctx);
  try {
    const sql = path.join(dir, 'import.sql');
    // Se lee con el usuario del sitio: un enlace a un archivo ajeno no se puede abrir.
    const reader = p.path.endsWith('.gz') ? ['gzip', '-dc', '--', source] : ['cat', '--', source];
    const out = createWriteStream(sql, { mode: 0o600 });
    const r = await ctx.exec.runToStream('runuser', ['-u', ctx.siteUser(p.slug), '--', ...reader], out, { mutating: true, timeoutMs: 1_800_000, maxBytes: MAX_SQL_BYTES });
    if (r.dryRun) return { imported: p.name, dryRun: true };
    await importSql(ctx, p.engine, p.name, sql, p.owner);
    return { imported: p.name, dryRun: false };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** Deja un volcado comprimido en backups/ del sitio: el cliente lo descarga, nadie más lo ve. */
export async function exportFile(ctx: Ctx, p: { engine: Engine; name: string; slug: string }) {
  const site = ctx.siteDir(p.slug);
  const backups = path.join(site, 'backups'); // carpeta de root: el cliente no puede sustituir entradas
  if (!(await exists(site))) throw new AgentError('SITE_NOT_FOUND', 'El sitio no existe');
  await ensureSiteFolder(ctx, p.slug, 'backups', 0o2750);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const file = path.join(backups, `${p.name}-${stamp}.sql`);
  const cmd = dumpCommand(p.engine, p.name);
  const out = createWriteStream(file, { mode: 0o640, flags: 'wx' });
  const r = await ctx.exec.runToStream(cmd.bin, cmd.args, out, { mutating: true, timeoutMs: 3_600_000 });
  if (r.dryRun) {
    await fs.rm(file, { force: true });
    return { path: `backups/${path.basename(file)}`, dryRun: true };
  }
  await chown(ctx, file, `root:${ctx.siteUser(p.slug)}`);
  return { path: `backups/${path.basename(file)}`, dryRun: false };
}
