import { pool, withTx } from '../../db/pool.js';
import { analytics } from '../../lib/analyticsClient.js';
import { AppError } from '../../lib/errors.js';

import { audit } from '../audit/audit.service.js';
import type { AuthContext } from '../../middleware/auth.js';

interface ReconResult {
  items: { category: string; provider_ref: string | null; internal_ref: string | null; internal_amount: string | null; provider_amount: string | null; detail: string }[];
  summary: Record<string, unknown>;
}

/**
 * Reconciliation: provider-side records (simpay.* = the external statement) vs FinCore records.
 * The matching + Decimal arithmetic is done by the Python service (/v1/calc/reconcile).
 */
export async function runReconciliation(auth: AuthContext, periodStart: Date, periodEnd: Date, requestId?: string) {
  const provider = await pool.query(
    `SELECT sp.id AS provider_ref, sp.merchant_ref::text AS merchant_ref, sp.amount::text AS amount, sp.currency, sp.status, sp.settlement_id
       FROM simpay.payments sp JOIN payment_intents pi ON pi.id = sp.merchant_ref
      WHERE pi.tenant_id = $1 AND sp.created_at >= $2 AND sp.created_at < $3`,
    [auth.tenantId, periodStart, periodEnd],
  );
  const internal = await pool.query(
    `SELECT id::text AS internal_ref, provider_payment_id AS provider_ref, amount::text AS amount, currency, status::text AS status
       FROM payment_intents WHERE tenant_id = $1 AND created_at >= $2 AND created_at < $3 AND provider_payment_id IS NOT NULL`,
    [auth.tenantId, periodStart, periodEnd],
  );
  const settlements = await pool.query(
    `SELECT provider_settlement_id, status, gross_amount::text AS gross_amount, fee_amount::text AS fee_amount, payment_ids
       FROM settlements WHERE tenant_id = $1 AND created_at >= $2`,
    [auth.tenantId, periodStart],
  );
  const run = await pool.query(
    `INSERT INTO reconciliation_runs(tenant_id, provider, period_start, period_end, status, created_by) VALUES ($1,'simpay',$2,$3,'running',$4) RETURNING *`,
    [auth.tenantId, periodStart, periodEnd, auth.userId],
  );
  let result: ReconResult;
  try {
    result = await analytics().post<ReconResult>(
      '/v1/calc/reconcile',
      { provider_records: provider.rows, internal_records: internal.rows, settlements: settlements.rows },
      { requestId },
    );
  } catch (e) {
    await pool.query(`UPDATE reconciliation_runs SET status = 'failed', summary = $2 WHERE id = $1`, [run.rows[0].id, { error: (e as Error).message }]);
    throw e instanceof AppError ? e : new AppError('DEPENDENCY_UNAVAILABLE', 'Reconciliation engine unavailable');
  }
  return withTx(async (c) => {
    for (const i of result.items) {
      await c.query(
        `INSERT INTO reconciliation_items(run_id, category, provider_ref, internal_ref, internal_amount, provider_amount, detail) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [run.rows[0].id, i.category, i.provider_ref, i.internal_ref, i.internal_amount, i.provider_amount, i.detail],
      );
    }
    const breaks = result.items.filter((i) => i.category !== 'matched').length;
    const r = await c.query(`UPDATE reconciliation_runs SET status = $2, summary = $3 WHERE id = $1 RETURNING *`, [
      run.rows[0].id,
      breaks ? 'breaks_found' : 'balanced',
      result.summary,
    ]);
    await audit(c, { tenantId: auth.tenantId, actorId: auth.userId, actorRole: auth.role, action: 'recon.run', resourceType: 'reconciliation_run', resourceId: run.rows[0].id, metadata: { breaks } });
    return { run: r.rows[0], items: result.items };
  });
}

export async function getRun(tenantId: string, id: string) {
  const r = await pool.query('SELECT * FROM reconciliation_runs WHERE id = $1 AND tenant_id = $2', [id, tenantId]);
  if (!r.rows[0]) throw new AppError('NOT_FOUND', 'Reconciliation run not found');
  const items = await pool.query('SELECT * FROM reconciliation_items WHERE run_id = $1 ORDER BY id', [id]);
  return { run: r.rows[0], items: items.rows };
}

export async function listRuns(tenantId: string) {
  const r = await pool.query('SELECT * FROM reconciliation_runs WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50', [tenantId]);
  return r.rows;
}

