import type { PoolClient } from 'pg';
import { pool, withTx } from '../../db/pool.js';
import { config } from '../../config/index.js';
import { AppError } from '../../lib/errors.js';
import { Decimal, computeFee, fmt, parseAmount } from '../../lib/money.js';
import { enqueue } from '../../lib/queue.js';
import { audit } from '../audit/audit.service.js';
import { postJournal, systemAccount, walletAccount } from '../ledger/ledger.service.js';
import { createTransactionChallenge, verifyChallenge } from '../auth/auth.service.js';
import { notify, dispatchNotification } from '../notifications/notifications.service.js';
import type { AuthContext } from '../../middleware/auth.js';

/**
 * Transfer consistency engine.
 *
 * Concurrency: PESSIMISTIC row locks. Both wallets are locked with SELECT ... FOR UPDATE in a
 * deterministic order (ascending UUID) so two opposite transfers A->B and B->A cannot deadlock.
 * Balance check + ledger posting + projection update happen in ONE transaction at READ COMMITTED;
 * because the rows are locked, the balance read is the one we write against (no lost update).
 * The CHECK (ledger_balance - held_amount >= 0) constraint is a last line of defence.
 *
 * Duplicate requests: Idempotency-Key (see lib/idempotency.ts) + UNIQUE(initiated_by, idempotency_key)
 * + UNIQUE(reference_type, reference_id, kind) on journals => a retry can never post twice.
 *
 * States: pending_confirmation -> processing -> completed | failed;  completed -> reversed.
 * Enforced in code AND by the trg_transfer_transition trigger.
 */

export interface CreateTransferInput {
  sourceWalletId: string;
  beneficiaryId?: string;
  destinationWalletId?: string;
  amount: string;
  memo?: string;
}

interface Ctx {
  requestId?: string;
  ip?: string;
}

export function presentTransfer(t: any) {
  return {
    id: t.id,
    sourceWalletId: t.source_wallet_id,
    destinationWalletId: t.destination_wallet_id,
    beneficiaryId: t.beneficiary_id,
    amount: fmt(t.amount),
    fee: fmt(t.fee),
    currency: t.currency,
    memo: t.memo,
    status: t.status,
    failureCode: t.failure_code,
    journalId: t.journal_id,
    reversalJournalId: t.reversal_journal_id,
    createdAt: t.created_at,
    updatedAt: t.updated_at,
    simulated: true,
  };
}

async function lockWallets(c: PoolClient, ids: string[]) {
  const sorted = [...new Set(ids)].sort();
  const { rows } = await c.query(`SELECT * FROM wallets WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [sorted]);
  return new Map(rows.map((r) => [r.id as string, r]));
}

export async function createTransfer(auth: AuthContext, input: CreateTransferInput, idempotencyKey: string, ctx: Ctx) {
  if (!auth.customerId) throw new AppError('FORBIDDEN', 'Only customers can initiate transfers');
  let amount: Decimal;
  try {
    amount = parseAmount(input.amount);
  } catch (e) {
    throw new AppError('VALIDATION_FAILED', (e as Error).message);
  }

  const result = await withTx(async (c) => {
    // DB-level duplicate backstop
    const dup = await c.query('SELECT * FROM transfers WHERE initiated_by = $1 AND idempotency_key = $2', [auth.userId, idempotencyKey]);
    if (dup.rows[0]) return { transfer: dup.rows[0], challenge: null, duplicate: true };

    const src = await c.query('SELECT * FROM wallets WHERE id = $1 AND tenant_id = $2', [input.sourceWalletId, auth.tenantId]);
    if (!src.rows[0] || src.rows[0].customer_id !== auth.customerId) throw new AppError('NOT_FOUND', 'Source wallet not found');

    let destId: string;
    let beneficiaryId: string | null = null;
    if (input.beneficiaryId) {
      const b = await c.query(`SELECT * FROM beneficiaries WHERE id = $1 AND customer_id = $2 AND status = 'active'`, [input.beneficiaryId, auth.customerId]);
      if (!b.rows[0]) throw new AppError('NOT_FOUND', 'Beneficiary not found');
      destId = b.rows[0].target_wallet_id;
      beneficiaryId = b.rows[0].id;
    } else if (input.destinationWalletId) {
      // without a beneficiary, only transfers between the customer's own wallets are allowed
      const d = await c.query('SELECT * FROM wallets WHERE id = $1 AND tenant_id = $2', [input.destinationWalletId, auth.tenantId]);
      if (!d.rows[0] || d.rows[0].customer_id !== auth.customerId)
        throw new AppError('FORBIDDEN', 'Transfers to other customers require a saved beneficiary');
      destId = d.rows[0].id;
    } else {
      throw new AppError('VALIDATION_FAILED', 'beneficiaryId or destinationWalletId is required');
    }
    if (destId === input.sourceWalletId) throw new AppError('VALIDATION_FAILED', 'Source and destination must differ');

    const fee = computeFee(amount, config.TRANSFER_FEE_FIXED, config.TRANSFER_FEE_BPS);
    const needsConfirmation = amount.gte(config.TRANSFER_CONFIRM_THRESHOLD);
    const t = await c.query(
      `INSERT INTO transfers(tenant_id, initiated_by, source_wallet_id, destination_wallet_id, beneficiary_id, amount, fee, currency, memo, status, idempotency_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [auth.tenantId, auth.userId, input.sourceWalletId, destId, beneficiaryId, amount.toFixed(4), fee.toFixed(4), src.rows[0].currency, input.memo ?? null,
       needsConfirmation ? 'pending_confirmation' : 'processing', idempotencyKey],
    );
    await audit(c, { tenantId: auth.tenantId, actorId: auth.userId, actorRole: auth.role, action: 'transfer.created', resourceType: 'transfer', resourceId: t.rows[0].id, requestId: ctx.requestId, ip: ctx.ip, metadata: { amount: fmt(amount), needsConfirmation } });
    if (needsConfirmation) {
      const challenge = await createTransactionChallenge(c, auth.userId, t.rows[0].id);
      return { transfer: t.rows[0], challenge, duplicate: false };
    }
    return { transfer: t.rows[0], challenge: null, duplicate: false };
  });

  if (result.duplicate || result.challenge) return { transfer: presentTransfer(result.transfer), confirmation: result.challenge };
  const executed = await executeTransfer(result.transfer.id, auth, ctx);
  return { transfer: executed, confirmation: null };
}

/** Confirm a large transfer with the transaction OTP (simulated). */
export async function confirmTransfer(auth: AuthContext, transferId: string, challengeId: string, code: string, ctx: Ctx) {
  await withTx(async (c) => {
    const t = await c.query('SELECT * FROM transfers WHERE id = $1 AND initiated_by = $2 FOR UPDATE', [transferId, auth.userId]);
    if (!t.rows[0]) throw new AppError('NOT_FOUND', 'Transfer not found');
    if (t.rows[0].status !== 'pending_confirmation') throw new AppError('INVALID_STATE_TRANSITION', `Transfer is ${t.rows[0].status}`);
    const context = await verifyChallenge(c, challengeId, auth.userId, code, 'transaction');
    if (context.transferId !== transferId) throw new AppError('MFA_INVALID', 'Verification code does not belong to this transfer');
    await c.query(`UPDATE transfers SET status = 'processing' WHERE id = $1`, [transferId]);
  });
  return executeTransfer(transferId, auth, ctx);
}

async function dailyOutflow(c: PoolClient, walletId: string): Promise<Decimal> {
  const r = await c.query(
    `SELECT COALESCE(SUM(amount + fee),0) AS s FROM transfers
      WHERE source_wallet_id = $1 AND status = 'completed' AND created_at >= date_trunc('day', now())`,
    [walletId],
  );
  return new Decimal(r.rows[0].s);
}

/** Atomic double-entry execution. Business failures are persisted as status=failed (then surfaced). */
export async function executeTransfer(transferId: string, auth: AuthContext, ctx: Ctx) {
  const outcome = await withTx(async (c) => {
    const tr = await c.query('SELECT * FROM transfers WHERE id = $1 FOR UPDATE', [transferId]);
    const t = tr.rows[0];
    if (t.status !== 'processing') return { t, failure: null as null | { code: string; message: string } };
    const wallets = await lockWallets(c, [t.source_wallet_id, t.destination_wallet_id]);
    const src = wallets.get(t.source_wallet_id);
    const dst = wallets.get(t.destination_wallet_id);
    const amount = new Decimal(t.amount);
    const fee = new Decimal(t.fee);
    const total = amount.plus(fee);

    let failure: { code: string; message: string } | null = null;
    if (src.status !== 'active' || dst.status !== 'active') failure = { code: 'WALLET_NOT_ACTIVE', message: 'A wallet in this transfer is not active' };
    else if (src.currency !== dst.currency) failure = { code: 'CURRENCY_MISMATCH', message: 'Cross-currency transfers are not supported' };
    else if (new Decimal(src.ledger_balance).minus(src.held_amount).lt(total)) failure = { code: 'INSUFFICIENT_FUNDS', message: 'Insufficient available balance' };
    else if ((await dailyOutflow(c, src.id)).plus(total).gt(config.TRANSFER_DAILY_LIMIT)) failure = { code: 'LIMIT_EXCEEDED', message: 'Daily transfer limit exceeded' };

    if (failure) {
      const f = await c.query(`UPDATE transfers SET status = 'failed', failure_code = $2 WHERE id = $1 RETURNING *`, [t.id, failure.code]);
      await audit(c, { tenantId: t.tenant_id, actorId: auth.userId, actorRole: auth.role, action: 'transfer.failed', resourceType: 'transfer', resourceId: t.id, requestId: ctx.requestId, metadata: { code: failure.code } });
      return { t: f.rows[0], failure };
    }

    const srcAcct = await walletAccount(c, src.id);
    const dstAcct = await walletAccount(c, dst.id);
    const entries = [
      { accountId: srcAcct, direction: 'D' as const, amount: total, currency: t.currency },
      { accountId: dstAcct, direction: 'C' as const, amount, currency: t.currency },
    ];
    if (fee.gt(0)) entries.push({ accountId: await systemAccount(c, t.tenant_id, 'FEE_REVENUE', t.currency), direction: 'C', amount: fee, currency: t.currency });
    const journalId = await postJournal(c, {
      tenantId: t.tenant_id,
      kind: 'transfer',
      description: `Transfer ${t.id}`,
      referenceType: 'transfer',
      referenceId: t.id,
      entries,
    });
    const done = await c.query(`UPDATE transfers SET status = 'completed', journal_id = $2 WHERE id = $1 RETURNING *`, [t.id, journalId]);
    await audit(c, { tenantId: t.tenant_id, actorId: auth.userId, actorRole: auth.role, action: 'transfer.completed', resourceType: 'transfer', resourceId: t.id, requestId: ctx.requestId, metadata: { journalId } });
    const n1 = await notify(c, t.initiated_by, 'email', 'transfer_sent', { transferId: t.id, amount: fmt(amount) }, `transfer_sent:${t.id}`);
    return { t: done.rows[0], failure: null, notifications: [n1].filter(Boolean) as string[] };
  });

  if (outcome.failure) {
    throw new AppError(outcome.failure.code as any, outcome.failure.message, { transfer: presentTransfer(outcome.t) });
  }
  // post-commit side effects (idempotent jobs, deterministic job ids)
  if ('notifications' in outcome) {
    for (const id of outcome.notifications ?? []) await dispatchNotification(id).catch(() => undefined);
    if (outcome.t.status === 'completed') await enqueue('risk-score-transfer', { transferId: outcome.t.id }, `risk:${outcome.t.id}`).catch(() => undefined);
  }
  return presentTransfer(outcome.t);
}

/**
 * Reversal = new compensating journal (original entries are immutable). Requires the recipient to
 * still hold the funds; otherwise it fails safely with INSUFFICIENT_FUNDS and ops must handle it
 * via dispute/adjustment. Only one reversal per journal (unique index uq_single_reversal).
 */
export async function reverseTransfer(transferId: string, actor: { userId: string; role: string; tenantId: string }, reason: string, ctx: Ctx) {
  return withTx(async (c) => {
    const tr = await c.query('SELECT * FROM transfers WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [transferId, actor.tenantId]);
    const t = tr.rows[0];
    if (!t) throw new AppError('NOT_FOUND', 'Transfer not found');
    if (t.status === 'reversed') return presentTransfer(t); // idempotent
    if (t.status !== 'completed') throw new AppError('INVALID_STATE_TRANSITION', `Only completed transfers can be reversed (is ${t.status})`);
    const wallets = await lockWallets(c, [t.source_wallet_id, t.destination_wallet_id]);
    const dst = wallets.get(t.destination_wallet_id);
    const amount = new Decimal(t.amount);
    const fee = new Decimal(t.fee);
    if (new Decimal(dst.ledger_balance).minus(dst.held_amount).lt(amount))
      throw new AppError('INSUFFICIENT_FUNDS', 'Recipient no longer holds the funds; reversal requires manual adjustment');
    const entries = [
      { accountId: await walletAccount(c, t.destination_wallet_id), direction: 'D' as const, amount, currency: t.currency },
      { accountId: await walletAccount(c, t.source_wallet_id), direction: 'C' as const, amount: amount.plus(fee), currency: t.currency },
    ];
    if (fee.gt(0)) entries.push({ accountId: await systemAccount(c, t.tenant_id, 'FEE_REVENUE', t.currency), direction: 'D', amount: fee, currency: t.currency });
    const journalId = await postJournal(c, {
      tenantId: t.tenant_id,
      kind: 'reversal',
      description: `Reversal of transfer ${t.id}: ${reason}`.slice(0, 300),
      referenceType: 'transfer',
      referenceId: t.id,
      reversesId: t.journal_id,
      entries,
    });
    const r = await c.query(`UPDATE transfers SET status = 'reversed', reversal_journal_id = $2 WHERE id = $1 RETURNING *`, [t.id, journalId]);
    await audit(c, { tenantId: t.tenant_id, actorId: actor.userId, actorRole: actor.role, action: 'transfer.reversed', resourceType: 'transfer', resourceId: t.id, requestId: ctx.requestId, ip: ctx.ip, metadata: { reason, journalId } });
    return presentTransfer(r.rows[0]);
  });
}

export async function getTransfer(id: string, auth: AuthContext, staff: boolean) {
  const { rows } = await pool.query(
    `SELECT t.* FROM transfers t
       JOIN wallets s ON s.id = t.source_wallet_id JOIN wallets d ON d.id = t.destination_wallet_id
      WHERE t.id = $1 AND t.tenant_id = $2 AND ($3::boolean OR s.customer_id = $4 OR d.customer_id = $4)`,
    [id, auth.tenantId, staff, auth.customerId],
  );
  if (!rows[0]) throw new AppError('NOT_FOUND', 'Transfer not found');
  return presentTransfer(rows[0]);
}

export async function listTransfers(auth: AuthContext, staff: boolean, q: { limit: number; cursor: { ts: string; id: string } | null; status?: string; walletId?: string }) {
  const args: unknown[] = [auth.tenantId, staff, auth.customerId, q.limit + 1];
  let where = '';
  if (q.status) {
    args.push(q.status);
    where += ` AND t.status = $${args.length}`;
  }
  if (q.walletId) {
    args.push(q.walletId);
    where += ` AND (t.source_wallet_id = $${args.length} OR t.destination_wallet_id = $${args.length})`;
  }
  if (q.cursor) {
    args.push(q.cursor.ts, q.cursor.id);
    where += ` AND (t.created_at, t.id) < ($${args.length - 1}::timestamptz, $${args.length}::uuid)`;
  }
  const { rows } = await pool.query(
    `SELECT t.* FROM transfers t
       JOIN wallets s ON s.id = t.source_wallet_id JOIN wallets d ON d.id = t.destination_wallet_id
      WHERE t.tenant_id = $1 AND ($2::boolean OR s.customer_id = $3 OR d.customer_id = $3) ${where}
      ORDER BY t.created_at DESC, t.id DESC LIMIT $4`,
    args,
  );
  return rows;
}
