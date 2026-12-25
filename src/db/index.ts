import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { config } from '../config.js';
import { SCHEMA } from './schema.js';

export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** Postgres when DATABASE_URL is set (Neon, Supabase), embedded PGlite otherwise. */
export async function openDb(url = config.databaseUrl, dir = process.env.PGLITE_DIR): Promise<Db> {
  if (url) {
    const pool = new pg.Pool({ connectionString: url, max: 10 });
    await pool.query(SCHEMA);
    const q = (c: pg.Pool | pg.PoolClient): Queryable => ({
      query: async (sql, params) => (await c.query(sql, params as any[])).rows as any,
    });
    return {
      ...q(pool),
      async tx(fn) {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn(q(c));
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        } finally {
          c.release();
        }
      },
      close: () => pool.end(),
    };
  }
  const lite = dir ? new PGlite(dir) : new PGlite();
  await lite.exec(SCHEMA);
  return {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
    tx: (fn) =>
      lite.transaction((t) =>
        fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any }),
      ) as any,
    close: () => lite.close(),
  };
}
