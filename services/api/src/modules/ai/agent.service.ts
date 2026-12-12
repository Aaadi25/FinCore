import { pool } from '../../db/pool.js';
import { analytics } from '../../lib/analyticsClient.js';
import { AppError } from '../../lib/errors.js';
import { fmt } from '../../lib/money.js';
import { withIdempotency } from '../../lib/idempotency.js';
import { audit } from '../audit/audit.service.js';
import { updateDispute } from '../disputes/disputes.service.js';
import type { AuthContext } from '../../middleware/auth.js';
import { aiEnabled } from './assistant.service.js';
import { aiMetrics } from './metrics.js';

/**
 * Bridge to the Python dispute-triage agent. The agent (FastAPI) owns run state/checkpoints;
 * Express owns authorization and is the ONLY component that moves money. The agent can only
 * *propose* a reversal; execution requires an approval decided by a finance_admin, and Express
 * re-verifies the approver's role from its own database before executing.
 */
export async function startAgentRun(auth: AuthContext, disputeId: string, requestId: string) {
  if (!(await aiEnabled('ai.agent'))) throw new AppError('AI_DISABLED', 'Agent workflows are disabled. Disputes can still be handled manually.');
  const d = await pool.query('SELECT id FROM disputes WHERE id = $1 AND tenant_id = $2', [disputeId, auth.tenantId]);
  if (!d.rowCount) throw new AppError('NOT_FOUND', 'Dispute not found');
  return analytics().post('/v1/agent/runs', { workflow: 'dispute_triage', subject_id: disputeId, tenant_id: auth.tenantId, actor: { user_id: auth.userId, role: auth.role } }, { requestId, retries: 0, timeoutMs: 20000 });
}

export async function getAgentRun(auth: AuthContext, runId: string, requestId: string) {
  return analytics().get(`/v1/agent/runs/${runId}?tenant_id=${auth.tenantId}`, { requestId });
}

export async function decideAgentRun(auth: AuthContext, runId: string, approvalId: string, decision: 'approved' | 'rejected', requestId: string) {
  const out = await analytics().post(
    `/v1/agent/runs/${runId}/decision`,
    { approval_id: approvalId, decision, tenant_id: auth.tenantId, actor: { user_id: auth.userId, role: auth.role } },
    { requestId, retries: 0, timeoutMs: 20000 },
  );
  await audit(pool, { tenantId: auth.tenantId, actorId: auth.userId, actorRole: auth.role, action: `agent.approval_${decision}`, resourceType: 'agent_run', resourceId: runId, requestId, metadata: { approvalId } });
  return out;
}

// ------------------------------------------------------------- internal endpoints used by agent tools

/** Minimised, read-only context for the agent (no emails, no phone numbers). Tenant-scoped. */
export async function disputeContext(tenantId: string, disputeId: string) {
  const d = await pool.query('SELECT * FROM disputes WHERE id = $1 AND tenant_id = $2', [disputeId, tenantId]);
  if (!d.rows[0]) throw new AppError('NOT_FOUND', 'Dispute not found');
  const dispute = d.rows[0];
  let transfer = null;
  let recent: any[] = [];
  if (dispute.transfer_id) {
    const t = await pool.query('SELECT * FROM transfers WHERE id = $1', [dispute.transfer_id]);
    transfer = t.rows[0];
    const r = await pool.query(
      `SELECT amount, status, created_at, destination_wallet_id = $2 AS same_destination FROM transfers WHERE source_wallet_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [transfer.source_wallet_id, transfer.destination_wallet_id],
    );
    recent = r.rows;
  }
  const alerts = dispute.transfer_id ? await pool.query('SELECT score, flags FROM risk_alerts WHERE transfer_id = $1', [dispute.transfer_id]) : { rows: [] };
  return {
    dispute: { id: dispute.id, status: dispute.status, reason_code: dispute.reason_code, description: dispute.description, created_at: dispute.created_at },
    transfer: transfer && { id: transfer.id, amount: fmt(transfer.amount), currency: transfer.currency, status: transfer.status, created_at: transfer.created_at, has_beneficiary: !!transfer.beneficiary_id },
    recent_transfers: recent.map((r) => ({ amount: fmt(r.amount), status: r.status, created_at: r.created_at, same_destination: r.same_destination })),
    risk_alert: alerts.rows[0] ?? null,
  };
}

export async function executeApprovedAction(input: {
  tenantId: string;
  approvalId: string;
  runId: string;
  approverUserId: string;
  idempotencyKey: string;
  action: { type: 'reverse_transfer'; dispute_id: string; transfer_id: string; reason: string };
}) {
  const approver = await pool.query('SELECT id, role, tenant_id FROM users WHERE id = $1', [input.approverUserId]);
  const u = approver.rows[0];
  if (!u || u.tenant_id !== input.tenantId || u.role !== 'finance_admin') {
    aiMetrics.toolCalls.inc({ tool: 'execute_reversal', outcome: 'forbidden' });
    throw new AppError('FORBIDDEN', 'Approver is not authorised to execute this action');
  }
  const d = await pool.query('SELECT * FROM disputes WHERE id = $1 AND tenant_id = $2', [input.action.dispute_id, input.tenantId]);
  if (!d.rows[0] || d.rows[0].transfer_id !== input.action.transfer_id) throw new AppError('VALIDATION_FAILED', 'Action does not match dispute');
  const auth: AuthContext = { userId: u.id, tenantId: u.tenant_id, role: 'finance_admin', customerId: null };
  const res = await withIdempotency(`agent:${input.tenantId}`, input.idempotencyKey, input.action, async () => {
    // dispute must be in a state that allows resolution; move to investigating first if still open
    if (d.rows[0].status === 'open') await updateDispute(auth, d.rows[0].id, { status: 'investigating', note: 'Agent triage' }, {});
    const out = await updateDispute(auth, d.rows[0].id, { status: 'resolved_customer_favor', note: `Approved agent proposal ${input.approvalId}: ${input.action.reason}`.slice(0, 500), reverseTransfer: true }, {});
    await audit(pool, { tenantId: input.tenantId, actorId: u.id, actorRole: 'finance_admin', action: 'agent.action_executed', resourceType: 'dispute', resourceId: d.rows[0].id, metadata: { runId: input.runId, approvalId: input.approvalId, proposed: input.action } });
    return { status: 200, body: { dispute: out.dispute, reversal: out.reversal } };
  });
  aiMetrics.toolCalls.inc({ tool: 'execute_reversal', outcome: res.replayed ? 'replayed' : 'ok' });
  return { ...(res.body as object), replayed: res.replayed };
}
