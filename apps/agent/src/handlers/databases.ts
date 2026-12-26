import { DB_IDENT_RE, RESERVED_NAMES } from '@dogpanel/shared';
import { AgentError, type Ctx } from '../context.js';
import { hasBinary } from '../exec.js';
import { inspectById } from '../software.js';
import { unitStatus } from './services.js';

/**
 * Gestión de MariaDB/MySQL y PostgreSQL.
 *
 * - Los identificadores ya llegan validados por DB_IDENT_RE (a-z0-9_), y se
 *   revalidan aquí (defensa en profundidad) antes de entrecomillarlos.
 * - Las contraseñas llegan con un juego de caracteres sin comillas ni barras
 *   invertidas, por lo que el literal '...' es seguro.
 * - El SQL se envía por stdin (nunca en argv, para no exponer contraseñas en `ps`).
 * - Se conecta como root (unix_socket) en MariaDB y como `postgres` (peer) en PostgreSQL.
 */

export type Engine = 'mariadb' | 'postgresql';

export function ident(v: string): string {
  if (!DB_IDENT_RE.test(v) || RESERVED_NAMES.has(v)) throw new AgentError('BAD_IDENT', `Identificador inválido: ${v}`);
  return v;
}

function pwLiteral(pw: string): string {
  if (/['"\\\s]/.test(pw)) throw new AgentError('BAD_PASSWORD', 'Contraseña con caracteres no permitidos');
  return `'${pw}'`;
}

function mariaBin(): 'mariadb' | 'mysql' {
  return hasBinary('mariadb') ? 'mariadb' : 'mysql';
}

export async function maria(ctx: Ctx, sql: string, mutating = true): Promise<string> {
  if (!hasBinary('mariadb') && !hasBinary('mysql') && !ctx.exec.isSandbox) {
    throw new AgentError('ENGINE_NOT_INSTALLED', 'MariaDB/MySQL no está instalado');
  }
  const r = await ctx.exec.run(mariaBin(), ['--batch', '--skip-column-names', '--protocol=socket'], { stdin: sql, mutating, timeoutMs: 120_000 });
  return r.stdout;
}

export async function pg(ctx: Ctx, sql: string, db = 'postgres', mutating = true): Promise<string> {
  if (!hasBinary('psql') && !ctx.exec.isSandbox) throw new AgentError('ENGINE_NOT_INSTALLED', 'PostgreSQL no está instalado');
  const r = await ctx.exec.run('runuser', ['-u', 'postgres', '--', 'psql', '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-d', ident2(db)], {
    stdin: sql,
    mutating,
    timeoutMs: 120_000,
  });
  return r.stdout;
}

/** Igual que ident() pero admite la BD de mantenimiento `postgres`. */
function ident2(v: string): string {
  return v === 'postgres' ? v : ident(v);
}

export async function status(ctx: Ctx) {
  const engine = async (id: 'mariadb' | 'postgresql') => {
    const c = (await inspectById(ctx, id))!;
    const service = c.installed ? await unitStatus(ctx, id) : null;
    return { installed: c.installed, state: c.state, detail: c.detail, version: c.version, service: service && !service.installed && id === 'mariadb' ? await unitStatus(ctx, 'mysql') : service };
  };
  return { mariadb: await engine('mariadb'), postgresql: await engine('postgresql') };
}

export async function list(ctx: Ctx, p: { engine: Engine }) {
  if (ctx.exec.isSandbox) return { databases: [], dryRun: true };
  if (p.engine === 'mariadb') {
    const out = await maria(
      ctx,
      "SELECT s.schema_name, COALESCE(SUM(t.data_length + t.index_length),0) FROM information_schema.schemata s LEFT JOIN information_schema.tables t ON t.table_schema = s.schema_name WHERE s.schema_name NOT IN ('mysql','information_schema','performance_schema','sys') GROUP BY s.schema_name;",
      false,
    );
    return {
      databases: out
        .split('\n')
        .filter(Boolean)
        .map((l) => {
          const [name, size] = l.split('\t');
          return { name, sizeBytes: Number(size ?? 0) };
        }),
    };
  }
  const out = await pg(ctx, "SELECT datname, pg_database_size(datname) FROM pg_database WHERE NOT datistemplate AND datname NOT IN ('postgres','dogpanel');", 'postgres', false);
  return {
    databases: out
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [name, size] = l.split('|');
        return { name, sizeBytes: Number(size ?? 0) };
      }),
  };
}

/** Número de tablas de una base (para no instalar encima de datos existentes). */
export async function tableCount(ctx: Ctx, p: { name: string }) {
  const n = ident(p.name);
  const out = await maria(ctx, `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = '${n}';`, false);
  return { tables: Number(out.trim() || 0) };
}

export async function create(ctx: Ctx, p: { engine: Engine; name: string }) {
  const n = ident(p.name);
  if (p.engine === 'mariadb') await maria(ctx, `CREATE DATABASE \`${n}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
  else await pg(ctx, `CREATE DATABASE "${n}" ENCODING 'UTF8' TEMPLATE template0;\nREVOKE ALL ON DATABASE "${n}" FROM PUBLIC;`);
  return { created: n, dryRun: ctx.exec.isSandbox };
}

export async function drop(ctx: Ctx, p: { engine: Engine; name: string }) {
  const n = ident(p.name);
  if (p.engine === 'mariadb') await maria(ctx, `DROP DATABASE IF EXISTS \`${n}\`;\nDROP USER IF EXISTS '${`dp_imp_${n}`.slice(0, 32)}'@'localhost';`);
  else await pg(ctx, `DROP DATABASE IF EXISTS "${n}" WITH (FORCE);`);
  return { dropped: n, dryRun: ctx.exec.isSandbox };
}

export async function userCreate(ctx: Ctx, p: { engine: Engine; username: string; password: string }) {
  const u = ident(p.username);
  if (p.engine === 'mariadb') await maria(ctx, `CREATE USER '${u}'@'localhost' IDENTIFIED BY ${pwLiteral(p.password)};`);
  else await pg(ctx, `SET password_encryption = 'scram-sha-256';\nCREATE ROLE "${u}" LOGIN PASSWORD ${pwLiteral(p.password)};`);
  return { created: u, dryRun: ctx.exec.isSandbox };
}

export async function userPassword(ctx: Ctx, p: { engine: Engine; username: string; password: string }) {
  const u = ident(p.username);
  if (p.engine === 'mariadb') await maria(ctx, `ALTER USER '${u}'@'localhost' IDENTIFIED BY ${pwLiteral(p.password)};`);
  else await pg(ctx, `SET password_encryption = 'scram-sha-256';\nALTER ROLE "${u}" PASSWORD ${pwLiteral(p.password)};`);
  return { updated: u, dryRun: ctx.exec.isSandbox };
}

export async function userDrop(ctx: Ctx, p: { engine: Engine; username: string }) {
  const u = ident(p.username);
  if (p.engine === 'mariadb') await maria(ctx, `DROP USER IF EXISTS '${u}'@'localhost';`);
  else await pg(ctx, `DROP ROLE IF EXISTS "${u}";`);
  return { dropped: u, dryRun: ctx.exec.isSandbox };
}

/** En GRANT de MariaDB, "_" y "%" son comodines: sin escaparlos, "ana_a_b" alcanzaría "anaxa_b". */
export const grantPattern = (db: string) => db.replace(/[_%]/g, '\\$&');

export async function grant(ctx: Ctx, p: { engine: Engine; database: string; username: string; privileges: 'all' | 'readonly' }) {
  const d = ident(p.database);
  const u = ident(p.username);
  if (p.engine === 'mariadb') {
    const privs = p.privileges === 'all' ? 'ALL PRIVILEGES' : 'SELECT, SHOW VIEW';
    // Revocar primero (falla si no había permisos previos: se ignora) y luego conceder.
    await revokeMaria(ctx, d, u);
    await maria(ctx, `GRANT ${privs} ON \`${grantPattern(d)}\`.* TO '${u}'@'localhost';\nFLUSH PRIVILEGES;`);
  } else if (p.privileges === 'all') {
    await pg(ctx, `GRANT ALL PRIVILEGES ON DATABASE "${d}" TO "${u}";\nALTER DATABASE "${d}" OWNER TO "${u}";`);
    await pg(ctx, `ALTER SCHEMA public OWNER TO "${u}";`, d);
  } else {
    await pg(ctx, `GRANT CONNECT ON DATABASE "${d}" TO "${u}";`);
    await pg(
      ctx,
      `GRANT USAGE ON SCHEMA public TO "${u}";\nGRANT SELECT ON ALL TABLES IN SCHEMA public TO "${u}";\nALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO "${u}";`,
      d,
    );
  }
  return { granted: true, dryRun: ctx.exec.isSandbox };
}

/** Retira el permiso escapado y también el de versiones anteriores (sin escapar). */
async function revokeMaria(ctx: Ctx, db: string, user: string): Promise<void> {
  for (const pattern of new Set([grantPattern(db), db])) {
    await maria(ctx, `REVOKE ALL PRIVILEGES ON \`${pattern}\`.* FROM '${user}'@'localhost';\nFLUSH PRIVILEGES;`).catch(() => '');
  }
}

export async function revoke(ctx: Ctx, p: { engine: Engine; database: string; username: string }) {
  const d = ident(p.database);
  const u = ident(p.username);
  if (p.engine === 'mariadb') {
    await revokeMaria(ctx, d, u);
  } else {
    await pg(ctx, `ALTER DATABASE "${d}" OWNER TO postgres;\nREVOKE ALL ON DATABASE "${d}" FROM "${u}";`);
    await pg(ctx, `ALTER SCHEMA public OWNER TO pg_database_owner;\nREVOKE ALL ON ALL TABLES IN SCHEMA public FROM "${u}";\nREVOKE ALL ON SCHEMA public FROM "${u}";`, d).catch(() => '');
  }
  return { revoked: true, dryRun: ctx.exec.isSandbox };
}

/** Comandos de volcado (usados por backups). */
export function dumpCommand(engine: Engine, name: string): { bin: string; args: string[] } {
  const n = ident(name);
  if (engine === 'mariadb') {
    return { bin: hasBinary('mariadb-dump') ? 'mariadb-dump' : 'mysqldump', args: ['--single-transaction', '--routines', '--triggers', '--databases', n] };
  }
  // Sin --create ni propietarios: el volcado se puede restaurar con un usuario sin privilegios.
  return { bin: 'runuser', args: ['-u', 'postgres', '--', 'pg_dump', '--clean', '--if-exists', '--no-owner', '--no-privileges', '-d', n] };
}

export function restoreCommand(engine: Engine): { bin: string; args: string[] } {
  if (engine === 'mariadb') return { bin: mariaBin(), args: ['--protocol=socket'] };
  return { bin: 'runuser', args: ['-u', 'postgres', '--', 'psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres'] };
}
