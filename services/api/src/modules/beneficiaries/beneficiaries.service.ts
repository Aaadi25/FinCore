import { pool, withTx } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { audit } from '../audit/audit.service.js';
import type { AuthContext } from '../../middleware/auth.js';

const present = (b: any) => ({
  id: b.id,
  displayName: b.display_name,
  targetWalletId: b.target_wallet_id,
  currency: b.currency,
  maskedRecipient: b.email ? b.email.replace(/^(.).*(@.*)$/, '$1***$2') : undefined,
  status: b.status,
  createdAt: b.created_at,
});

export async function listBeneficiaries(auth: AuthContext) {
  const { rows } = await pool.query(
    `SELECT b.*, w.currency, u.email FROM beneficiaries b JOIN wallets w ON w.id = b.target_wallet_id
       JOIN customers c ON c.id = w.customer_id JOIN users u ON u.id = c.user_id
      WHERE b.customer_id = $1 AND b.status = 'active' ORDER BY b.created_at DESC`,
    [auth.customerId],
  );
  return rows.map(present);
}

/** Adding a payee is a sensitive action: route requires step-up re-authentication. */
export async function addBeneficiary(auth: AuthContext, input: { recipientEmail: string; currency: string; displayName: string }, ctx: { requestId?: string }) {
  return withTx(async (c) => {
    const t = await c.query(
      `SELECT w.* FROM wallets w JOIN customers cu ON cu.id = w.customer_id JOIN users u ON u.id = cu.user_id
        WHERE u.email = $1 AND w.currency = $2 AND w.tenant_id = $3 AND w.status = 'active' ORDER BY w.created_at LIMIT 1`,
      [input.recipientEmail, input.currency, auth.tenantId],
    );
    // Same error for "no such user" and "no wallet" to avoid account enumeration
    if (!t.rows[0]) throw new AppError('NOT_FOUND', 'No eligible recipient wallet found');
    if (t.rows[0].customer_id === auth.customerId) throw new AppError('VALIDATION_FAILED', 'You cannot add your own wallet as a beneficiary');
    const dup = await c.query(`SELECT 1 FROM beneficiaries WHERE customer_id = $1 AND target_wallet_id = $2 AND status = 'active'`, [auth.customerId, t.rows[0].id]);
    if (dup.rowCount) throw new AppError('CONFLICT', 'Beneficiary already exists');
    const b = await c.query(
      `INSERT INTO beneficiaries(tenant_id, customer_id, display_name, target_wallet_id) VALUES ($1,$2,$3,$4) RETURNING *`,
      [auth.tenantId, auth.customerId, input.displayName, t.rows[0].id],
    );
    await audit(c, { tenantId: auth.tenantId, actorId: auth.userId, actorRole: auth.role, action: 'beneficiary.added', resourceType: 'beneficiary', resourceId: b.rows[0].id, requestId: ctx.requestId });
    return present({ ...b.rows[0], currency: input.currency, email: input.recipientEmail });
  });
}

export async function removeBeneficiary(auth: AuthContext, id: string) {
  const r = await pool.query(`UPDATE beneficiaries SET status = 'removed' WHERE id = $1 AND customer_id = $2 AND status = 'active' RETURNING id`, [id, auth.customerId]);
  if (!r.rowCount) throw new AppError('NOT_FOUND', 'Beneficiary not found');
  await audit(pool, { tenantId: auth.tenantId, actorId: auth.userId, actorRole: auth.role, action: 'beneficiary.removed', resourceType: 'beneficiary', resourceId: id });
}
