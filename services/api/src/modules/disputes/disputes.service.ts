import { pool, withTx } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { audit } from '../audit/audit.service.js';
import { can } from '../auth/permissions.js';
import { reverseTransfer } from '../transfers/transfers.service.js';
import type { AuthContext } from '../../middleware/auth.js';

export const present = (d: any) => ({
  id: d.id,
  customerId: d.customer_id,
  transferId: d.transfer_id,
  paymentIntentId: d.payment_intent_id,
  reasonCode: d.reason_code,
  description: d.description,
  status: d.status,
  assignedTo: d.assigned_to,
  resolutionNote: d.resolution_note,
  createdAt: d.created_at,
  updatedAt: d.updated_at,
});

const TRANSITIONS: Record<string, string[]> = {
  open: ['investigating', 'resolved_rejected'],
  investigating: ['escalated', 'resolved_customer_favor', 'resolved_rejected'],
  escalated: ['resolved_customer_favor', 'resolved_rejected'],
};

export async function createDispute(auth: AuthContext, input: { transferId?: string; paymentIntentId?: string; reasonCode: string; description: string }) {
  if (!auth.customerId) throw new AppError('FORBIDDEN', 'Only customers can raise disputes');
  if (!!input.transferId === !!input.paymentIntentId) throw new AppError('VALIDATION_FAILED', 'Provide exactly one of transferId or paymentIntentId');
  return withTx(async (c) => {
    if (input.transferId) {
      const t = await c.query(
        `SELECT t.id FROM transfers t JOIN wallets s ON s.id = t.source_wallet_id WHERE t.id = $1 AND s.customer_id = $2 AND t.status IN ('completed','reversed')`,
        [input.transferId, auth.customerId],
      );
      if (!t.rowCount) throw new AppError('NOT_FOUND', 'Transfer not found or not disputable');
    } else {
      const p = await c.query(`SELECT id FROM payment_intents WHERE id = $1 AND customer_id = $2`, [input.paymentIntentId, auth.customerId]);
      if (!p.rowCount) throw new AppError('NOT_FOUND', 'Payment not found');
    }
    const d = await c.query(
      `INSERT INTO disputes(tenant_id, customer_id, transfer_id, payment_intent_id, reason_code, description) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [auth.tenantId, auth.customerId, input.transferId ?? null, input.paymentIntentId ?? null, input.reasonCode, input.description],
    );
    await audit(c, { tenantId: auth.tenantId, actorId: auth.userId, actorRole: auth.role, action: 'dispute.opened', resourceType: 'dispute', resourceId: d.rows[0].id });
    return present(d.rows[0]);
  });
}

export async function listDisputes(auth: AuthContext, staff: boolean, status?: string, limit = 50) {
  const { rows } = await pool.query(
    `SELECT * FROM disputes WHERE tenant_id = $1 AND ($2::boolean OR customer_id = $3) AND ($4::text IS NULL OR status::text = $4)
      ORDER BY created_at DESC LIMIT $5`,
    [auth.tenantId, staff, auth.customerId, status ?? null, limit],
  );
  return rows.map(present);
}

export async function getDispute(auth: AuthContext, id: string, staff: boolean) {
  const { rows } = await pool.query(`SELECT * FROM disputes WHERE id = $1 AND tenant_id = $2 AND ($3::boolean OR customer_id = $4)`, [id, auth.tenantId, staff, auth.customerId]);
  if (!rows[0]) throw new AppError('NOT_FOUND', 'Dispute not found');
  return present(rows[0]);
}

/**
 * Staff workflow. Resolving in the customer's favour with reverseTransfer=true performs a ledger
 * reversal and needs `dispute:resolve` (finance_admin) — support agents can only triage.
 */
export async function updateDispute(auth: AuthContext, id: string, input: { status: string; note?: string; reverseTransfer?: boolean }, ctx: { requestId?: string }) {
  if (input.status.startsWith('resolved_') && !can(auth.role, 'dispute:resolve'))
    throw new AppError('FORBIDDEN', 'Only finance administrators can resolve disputes');
  const d = await withTx(async (c) => {
    const r = await c.query('SELECT * FROM disputes WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [id, auth.tenantId]);
    const cur = r.rows[0];
    if (!cur) throw new AppError('NOT_FOUND', 'Dispute not found');
    if (!(TRANSITIONS[cur.status] ?? []).includes(input.status))
      throw new AppError('INVALID_STATE_TRANSITION', `Cannot move dispute from ${cur.status} to ${input.status}`);
    const u = await c.query(
      `UPDATE disputes SET status = $2, resolution_note = COALESCE($3, resolution_note), assigned_to = COALESCE(assigned_to, $4), updated_at = now() WHERE id = $1 RETURNING *`,
      [id, input.status, input.note ?? null, auth.userId],
    );
    await audit(c, { tenantId: auth.tenantId, actorId: auth.userId, actorRole: auth.role, action: 'dispute.status_changed', resourceType: 'dispute', resourceId: id, requestId: ctx.requestId, metadata: { from: cur.status, to: input.status } });
    return u.rows[0];
  });
  let reversal = null;
  if (input.status === 'resolved_customer_favor' && input.reverseTransfer && d.transfer_id) {
    reversal = await reverseTransfer(d.transfer_id, { userId: auth.userId, role: auth.role, tenantId: auth.tenantId }, `dispute ${id}`, ctx);
  }
  return { dispute: present(d), reversal };
}
