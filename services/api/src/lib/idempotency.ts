import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { pool } from '../db/pool.js';
import { AppError } from './errors.js';
import { canonical } from '../modules/audit/audit.service.js';

const KEY_RE = /^[A-Za-z0-9_:.-]{8,100}$/;

export function requireIdempotencyKey(req: Request): string {
  const key = req.header('idempotency-key');
  if (!key) throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header is required for this operation');
  if (!KEY_RE.test(key)) throw new AppError('VALIDATION_FAILED', 'Idempotency-Key must be 8-100 chars [A-Za-z0-9_:.-]');
  return key;
}

export interface IdemResult {
  status: number;
  body: unknown;
  replayed: boolean;
}

/**
 * Exactly-once semantics for a client-supplied key:
 *  - first request claims the key (INSERT ... ON CONFLICT DO NOTHING) and executes;
 *  - concurrent duplicate gets 409 IDEMPOTENCY_IN_PROGRESS (safe to retry later);
 *  - completed duplicate replays the stored response (no second debit);
 *  - same key + different payload => 422 IDEMPOTENCY_KEY_REUSED.
 * Business 4xx outcomes are stored (deterministic replay); 5xx/unexpected releases the key.
 */
export async function withIdempotency(
  scope: string,
  key: string,
  payload: unknown,
  fn: () => Promise<{ status: number; body: unknown }>,
): Promise<IdemResult> {
  const hash = createHash('sha256').update(canonical(payload)).digest('hex');
  const claim = await pool.query(
    `INSERT INTO idempotency_keys(scope, key, request_hash) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key`,
    [scope, key, hash],
  );
  if (!claim.rowCount) {
    const { rows } = await pool.query('SELECT * FROM idempotency_keys WHERE scope = $1 AND key = $2', [scope, key]);
    const row = rows[0];
    if (row.request_hash !== hash) throw new AppError('IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was used with a different request body');
    if (row.status === 'in_progress') throw new AppError('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still processing');
    return { status: row.response_code, body: row.response_body, replayed: true };
  }
  try {
    const out = await fn();
    await pool.query(`UPDATE idempotency_keys SET status='completed', response_code=$3, response_body=$4 WHERE scope=$1 AND key=$2`, [
      scope,
      key,
      out.status,
      JSON.stringify(out.body),
    ]);
    return { ...out, replayed: false };
  } catch (err) {
    if (err instanceof AppError && err.status < 500) {
      const body = { error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } };
      await pool.query(`UPDATE idempotency_keys SET status='completed', response_code=$3, response_body=$4 WHERE scope=$1 AND key=$2`, [
        scope,
        key,
        err.status,
        JSON.stringify(body),
      ]);
    } else {
      await pool.query('DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2', [scope, key]);
    }
    throw err;
  }
}
