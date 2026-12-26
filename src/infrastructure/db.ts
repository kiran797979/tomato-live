import { Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import type { Env } from '../config/env.js';

export interface Database {
  pool: Pool;
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[],
  ): Promise<QueryResult<T>>;
  withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

function shouldUsePostgresSsl(databaseUrl: string): boolean {
  try {
    const parsed = new URL(databaseUrl);
    const sslMode = parsed.searchParams.get('sslmode');
    if (sslMode === 'disable') return false;
    if (sslMode === 'require' || sslMode === 'verify-full' || sslMode === 'verify-ca') {
      return true;
    }
    const host = parsed.hostname;
    return host !== '127.0.0.1' && host !== 'localhost';
  } catch {
    return false;
  }
}

export function createDatabase(env: Env): Database {
  const useSsl = shouldUsePostgresSsl(env.DATABASE_URL);
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: env.PG_POOL_MAX,
    idleTimeoutMillis: env.PG_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: env.PG_CONNECTION_TIMEOUT_MS,
    ...(useSsl ? { ssl: { rejectUnauthorized: true } } : {}),
  });

  return {
    pool,
    async query<T extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: unknown[],
    ): Promise<QueryResult<T>> {
      return pool.query<T>(text, params);
    },
    async withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    },
    async ping(): Promise<boolean> {
      await pool.query('SELECT 1');
      return true;
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}
