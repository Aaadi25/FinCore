import pg from 'pg';
import { config } from '../config/index.js';
import { logger } from '../lib/logger.js';

// NUMERIC -> string (never float). BIGINT -> string as well.
pg.types.setTypeParser(1700, (v) => v);

export const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
  statement_timeout: 10_000,
});

pool.on('error', (err) => logger.error({ err }, 'pg pool error'));

export type Db = pg.Pool | pg.PoolClient;

/**
 * Run fn inside a transaction. Retries automatically on serialization failures / deadlocks
 * (SQLSTATE 40001 / 40P01) because the whole unit of work is replayed atomically — safe by design.
 */
export async function withTx<T>(fn: (c: pg.PoolClient) => Promise<T>, opts: { retries?: number } = {}): Promise<T> {
  const retries = opts.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err: any) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((err?.code === '40001' || err?.code === '40P01') && attempt < retries) {
        logger.warn({ attempt, code: err.code }, 'retrying transaction');
        await new Promise((r) => setTimeout(r, 20 * 2 ** attempt + Math.random() * 20));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}
