import { pool } from '../../db/pool.js';
import { analytics } from '../../lib/analyticsClient.js';
import { registerHandler } from '../../lib/queue.js';
import { logger } from '../../lib/logger.js';
import { AppError } from '../../lib/errors.js';
import { audit } from '../audit/audit.service.js';

export const ALERT_THRESHOLD = 60;

interface RiskScore {
  score: string;
  flags: string[];
  model_version: string;
  disclaimer: string;
}

/**
 * Build velocity features from the system of record, ask the analytics service for a score and
 * open an alert above threshold. Risk scores are DECISION SUPPORT ONLY — not proof of fraud.
 * Idempotent: UNIQUE(transfer_id) on risk_alerts.
 */
export async function scoreTransfer(transferId: string) {
  const t = (await pool.query(
    `SELECT t.*, s.customer_id, b.created_at AS beneficiary_created_at FROM transfers t
       JOIN wallets s ON s.id = t.source_wallet_id LEFT JOIN beneficiaries b ON b.id = t.beneficiary_id WHERE t.id = $1`,
    [transferId],
  )).rows[0];
  if (!t) return;
  const hist = await pool.query(
    `SELECT t.amount::text AS amount, t.created_at, t.destination_wallet_id FROM transfers t
       WHERE t.source_wallet_id = $1 AND t.status IN ('completed','reversed') AND t.created_at > now() - interval '30 days' ORDER BY t.created_at DESC LIMIT 500`,
    [t.source_wallet_id],
  );
  const result = await analytics().post<RiskScore>('/v1/risk/score', {
    transfer: { id: t.id, amount: String(t.amount), currency: t.currency, created_at: t.created_at, destination_id: t.destination_wallet_id, beneficiary_age_hours: t.beneficiary_created_at ? (Date.now() - new Date(t.beneficiary_created_at).getTime()) / 3.6e6 : null },
    history: hist.rows.map((h) => ({ amount: h.amount, created_at: h.created_at, destination_id: h.destination_wallet_id })),
  });
  if (Number(result.score) >= ALERT_THRESHOLD) {
    await pool.query(
      `INSERT INTO risk_alerts(tenant_id, customer_id, transfer_id, score, flags, model_version) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (transfer_id) DO NOTHING`,
      [t.tenant_id, t.customer_id, t.id, result.score, result.flags, result.model_version],
    );
    logger.info({ transferId, score: result.score }, 'risk alert opened');
  }
  return result;
}

registerHandler('risk-score-transfer', async ({ transferId }) => {
  await scoreTransfer(transferId);
});

export async function listAlerts(tenantId: string, status?: string) {
  const r = await pool.query(
    `SELECT a.*, c.full_name FROM risk_alerts a JOIN customers c ON c.id = a.customer_id
      WHERE a.tenant_id = $1 AND ($2::text IS NULL OR a.status = $2) ORDER BY a.created_at DESC LIMIT 100`,
    [tenantId, status ?? null],
  );
  return r.rows.map((a) => ({
    id: a.id, customerId: a.customer_id, customerName: a.full_name, transferId: a.transfer_id, score: a.score, flags: a.flags,
    modelVersion: a.model_version, status: a.status, reviewNote: a.review_note, createdAt: a.created_at,
    disclaimer: 'Decision support only. A risk score is not proof of fraud.',
  }));
}

export async function reviewAlert(actor: { userId: string; tenantId: string; role: string }, id: string, status: string, note: string) {
  const r = await pool.query(
    `UPDATE risk_alerts SET status = $3, review_note = $4, reviewed_by = $5 WHERE id = $1 AND tenant_id = $2 AND status = 'open' RETURNING *`,
    [id, actor.tenantId, status, note, actor.userId],
  );
  if (!r.rowCount) throw new AppError('NOT_FOUND', 'Open alert not found');
  await audit(pool, { tenantId: actor.tenantId, actorId: actor.userId, actorRole: actor.role, action: 'risk_alert.reviewed', resourceType: 'risk_alert', resourceId: id, metadata: { status } });
  return r.rows[0];
}
