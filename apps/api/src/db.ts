import { promises as fs } from 'node:fs';
import path from 'node:path';
import pg from 'pg';

/**
 * Abstracción mínima de base de datos. Producción: PostgreSQL mediante `pg`.
 * Desarrollo y pruebas: PGlite (PostgreSQL compilado a WASM) con `pglite:<dir>`
 * o `pglite:memory`. Todas las consultas son parametrizadas ($1, $2...).
 */
export interface Db {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  kind: 'pg' | 'pglite';
}

// Devolver bigint/numeric como number (tamaños de archivo, contadores).
pg.types.setTypeParser(20, (v) => Number(v));

function pgDb(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10, idleTimeoutMillis: 30_000, application_name: 'dogpanel-api' });
  const wrap = (client: pg.Pool | pg.PoolClient): Db['query'] =>
    async (sql, params = []) => {
      const r = await client.query(sql, params as unknown[]);
      return { rows: r.rows, rowCount: r.rowCount ?? 0 };
    };
  return {
    kind: 'pg',
    query: wrap(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: Db = { kind: 'pg', query: wrap(client), transaction: (f) => f(tx), close: async () => {} };
        const out = await fn(tx);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

async function pgliteDb(target: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const dataDir = target === 'memory' ? undefined : path.resolve(target);
  if (dataDir) await fs.mkdir(dataDir, { recursive: true });
  const lite = dataDir ? new PGlite(dataDir) : new PGlite();
  await lite.waitReady;
  // PGlite es monoconexión: serializamos las transacciones.
  let chain: Promise<unknown> = Promise.resolve();
  type Q = { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> };
  const wrap = (c: Q): Db['query'] =>
    async <T>(sql: string, params: unknown[] = []) => {
      const r = await c.query(sql, params);
      return { rows: r.rows as T[], rowCount: r.affectedRows ?? r.rows.length };
    };
  const db: Db = {
    kind: 'pglite',
    query: wrap(lite as unknown as Q),
    transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      const run = chain.then(() =>
        lite.transaction(async (t) => {
          const tx: Db = { kind: 'pglite', query: wrap(t as unknown as Q), transaction: (f) => f(tx), close: async () => {} };
          return fn(tx);
        }),
      );
      chain = run.catch(() => {});
      return run as Promise<T>;
    },
    close: () => lite.close(),
  };
  return db;
}

export async function createDb(url: string): Promise<Db> {
  if (url.startsWith('pglite:')) return pgliteDb(url.slice('pglite:'.length));
  return pgDb(url);
}

/** Ejecuta las migraciones SQL pendientes en orden, cada una en su transacción. */
export async function migrate(db: Db, dir: string, log: (m: string) => void = () => {}): Promise<string[]> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
  const files = (await fs.readdir(dir)).filter((f) => /^\d{3}_[a-z0-9_]+\.sql$/.test(f)).sort();
  const done = new Set((await db.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
  const applied: string[] = [];
  for (const f of files) {
    if (done.has(f)) continue;
    const sql = await fs.readFile(path.join(dir, f), 'utf8');
    await db.transaction(async (tx) => {
      for (const stmt of splitSql(sql)) await tx.query(stmt);
      await tx.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
    });
    log(`Migración aplicada: ${f}`);
    applied.push(f);
  }
  return applied;
}

/** Divide un script SQL en sentencias (sin soporte de $$ — no se usan en las migraciones). */
export function splitSql(sql: string): string[] {
  return sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}
