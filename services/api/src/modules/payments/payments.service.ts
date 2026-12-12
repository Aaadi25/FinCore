import { z } from 'zod';
import { pool, withTx } from '../../db/pool.js';
import { AppError } from '../../lib/errors.js';
import { Decimal, fmt, parseAmount } from '../../lib/money.js';
import { enqueue, registerHandler } from '../../lib/queue.js';
import { logger } from '../../lib/logger.js';
import { audit } from '../audit/audit.service.js';
import { postJournal, systemAccount, walletAccount } from '../ledger/ledger.service.js';
import { notify, dispatchNotification } from '../notifications/notifications.service.js';
import { getProvider, verifySignature, buildEvent } from './simpay.js';
import type { AuthContext } from '../../middleware/auth.js';

export function presentIntent(p: any) {
  return {
    id: p.id,
    walletId: p.wallet_id,
    amount: fmt(p.amount),
    refundedAmount: fmt(p.refunded_amount),
    currency: p.currency,
    status: p.status,
    provider: p.provider,
    providerPaymentId: p.provider_payment_id,
    testMode: true,
    createdAt: p.created_at,
  };
}

export async function createPaymentIntent(auth: AuthContext, walletId: string, amountStr: string, idempotencyKey: string) {
  if (!auth.customerId) throw new AppError('FORBIDDEN', 'Only customers can top up wallets');
  let amount: Decimal;
  try {
    amount = parseAmount(amountStr);
  } catch (e) {
    throw new AppError('VALIDATION_FAILED', (e as Error).message);
  }
  if (amount.gt(5000)) throw new AppError('LIMIT_EXCEEDED', 'Single top-up limit is 5000.00 (simulated)');
  const w = await pool.query('SELECT * FROM wallets WHERE id = $1 AND tenant_id = $2 AND customer_id = $3', [walletId, auth.tenantId, auth.customerId]);
  if (!w.rows[0]) throw new AppError('NOT_FOUND', 'Wallet not found');
  if (w.rows[0].status !== 'active') throw new AppError('WALLET_NOT_ACTIVE', 'Wallet is not active');

  const existing = await pool.query('SELECT * FROM payment_intents WHERE customer_id = $1 AND idempotency_key = $2', [auth.customerId, idempotencyKey]);
  if (existing.rows[0]) return presentIntent(existing.rows[0]);

  const pi = await pool.query(
    `INSERT INTO payment_intents(tenant_id, customer_id, wallet_id, amount, currency, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
    [auth.tenantId, auth.customerId, walletId, amount.toFixed(4), w.rows[0].currency, idempotencyKey],
  );
  // External call OUTSIDE any DB transaction; bounded by provider timeouts. On failure the intent stays
  // requires_payment with no provider id and can be retried safely with the same Idempotency-Key.
  try {
    const { providerPaymentId } = await getProvider().createPayment(pi.rows[0].id, amount.toFixed(2), w.rows[0].currency);
    const u = await pool.query(`UPDATE payment_intents SET provider_payment_id = $2, status = 'processing', updated_at = now() WHERE id = $1 RETURNING *`, [pi.rows[0].id, providerPaymentId]);
    await audit(pool, { tenantId: auth.tenantId, actorId: auth.userId, actorRole: auth.role, action: 'payment_intent.created', resourceType: 'payment_intent', resourceId: pi.rows[0].id, metadata: { amount: fmt(amount) } });
    return presentIntent(u.rows[0]);
  } catch (err) {
    logger.warn({ err, intent: pi.rows[0].id }, 'provider createPayment failed');
    throw new AppError('DEPENDENCY_UNAVAILABLE', 'Payment provider is unavailable, please retry');
  }
}

// ------------------------------------------------------------------ webhooks

const eventSchema = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9]+$/),
  type: z.string().max(64),
  created: z.number().int(),
  livemode: z.literal(false), // reject anything that claims to be live money
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});

/**
 * Ingest a provider webhook: verify signature over the RAW body, validate, store once
 * (UNIQUE(provider, provider_event_id)), then process asynchronously. Duplicates return 200
 * so the provider stops retrying, but are never processed twice.
 */
export async function ingestWebhook(rawBody: string, signature: string | undefined) {
  if (!verifySignature(rawBody, signature)) throw new AppError('WEBHOOK_SIGNATURE_INVALID', 'Invalid webhook signature');
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    throw new AppError('VALIDATION_FAILED', 'Webhook body is not valid JSON');
  }
  const parsed = eventSchema.safeParse(json);
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', 'Webhook payload failed validation');
  const ev = parsed.data;
  const ins = await pool.query(
    `INSERT INTO provider_events(provider, provider_event_id, type, payload) VALUES ('simpay',$1,$2,$3)
     ON CONFLICT (provider, provider_event_id) DO NOTHING RETURNING id`,
    [ev.id, ev.type, ev],
  );
  if (!ins.rowCount) {
    logger.info({ eventId: ev.id }, 'duplicate webhook ignored');
    return { received: true, duplicate: true };
  }
  await enqueue('process-provider-event', { eventRowId: ins.rows[0].id }, `pe:${ev.id}`);
  return { received: true, duplicate: false };
}

const piObject = z.object({ id: z.string(), merchant_ref: z.uuid(), amount: z.string(), currency: z.string().length(3) });
const refundObject = z.object({ id: z.string(), payment_id: z.string(), amount: z.string() });
const settlementObject = z.object({
  id: z.string(),
  currency: z.string().length(3),
  gross_amount: z.string(),
  fee_amount: z.string(),
  payment_ids: z.array(z.string()),
  failure_reason: z.string().optional(),
});

/** Idempotent event processor (runs in worker). Row lock on the event serialises duplicates. */
export async function processProviderEvent(eventRowId: string) {
  const notifs: string[] = [];
  await withTx(async (c) => {
    const er = await c.query('SELECT * FROM provider_events WHERE id = $1 FOR UPDATE', [eventRowId]);
    const ev = er.rows[0];
    if (!ev || ev.status === 'processed' || ev.status === 'ignored') return;
    await c.query('UPDATE provider_events SET attempts = attempts + 1 WHERE id = $1', [ev.id]);
    const obj = ev.payload.data.object;
    let status: 'processed' | 'ignored' | 'failed' = 'processed';
    let lastError: string | null = null;

    switch (ev.type) {
      case 'payment_intent.succeeded': {
        const o = piObject.parse(obj);
        const pr = await c.query('SELECT * FROM payment_intents WHERE id = $1 FOR UPDATE', [o.merchant_ref]);
        const pi = pr.rows[0];
        if (!pi || pi.provider_payment_id !== o.id) {
          status = 'failed';
          lastError = 'UNKNOWN_PAYMENT';
          break;
        }
        if (pi.status === 'succeeded' || pi.journal_id) {
          status = 'ignored'; // already credited by an earlier (differently-id'd) event
          break;
        }
        if (!new Decimal(o.amount).eq(pi.amount) || o.currency !== pi.currency) {
          status = 'failed';
          lastError = 'AMOUNT_MISMATCH'; // surfaces in reconciliation; never credit a mismatched amount
          break;
        }
        await c.query('SELECT id FROM wallets WHERE id = $1 FOR UPDATE', [pi.wallet_id]);
        const journalId = await postJournal(c, {
          tenantId: pi.tenant_id,
          kind: 'topup',
          description: `Top-up via SimPay ${o.id}`,
          referenceType: 'payment_intent',
          referenceId: pi.id,
          entries: [
            { accountId: await systemAccount(c, pi.tenant_id, 'PROVIDER_CLEARING', pi.currency), direction: 'D', amount: new Decimal(pi.amount), currency: pi.currency },
            { accountId: await walletAccount(c, pi.wallet_id), direction: 'C', amount: new Decimal(pi.amount), currency: pi.currency },
          ],
        });
        await c.query(`UPDATE payment_intents SET status = 'succeeded', journal_id = $2, updated_at = now() WHERE id = $1`, [pi.id, journalId]);
        const u = await c.query('SELECT user_id FROM customers WHERE id = $1', [pi.customer_id]);
        const n = await notify(c, u.rows[0].user_id, 'email', 'topup_succeeded', { paymentIntentId: pi.id, amount: fmt(pi.amount) }, `topup:${pi.id}`);
        if (n) notifs.push(n);
        await audit(c, { tenantId: pi.tenant_id, action: 'payment_intent.succeeded', resourceType: 'payment_intent', resourceId: pi.id, metadata: { providerEventId: ev.provider_event_id, journalId } });
        break;
      }
      case 'payment_intent.payment_failed': {
        const o = piObject.parse(obj);
        await c.query(`UPDATE payment_intents SET status = 'failed', updated_at = now() WHERE id = $1 AND status IN ('requires_payment','processing')`, [o.merchant_ref]);
        break;
      }
      case 'refund.succeeded': {
        const o = refundObject.parse(obj);
        await c.query(`UPDATE refunds SET status = 'succeeded' WHERE provider_refund_id = $1 AND status = 'pending'`, [o.id]);
        break;
      }
      case 'refund.failed': {
        const o = refundObject.parse(obj);
        const rr = await c.query(`SELECT r.*, p.wallet_id, p.currency FROM refunds r JOIN payment_intents p ON p.id = r.payment_intent_id WHERE r.provider_refund_id = $1 FOR UPDATE OF r`, [o.id]);
        const r = rr.rows[0];
        if (!r || r.status !== 'pending') {
          status = 'ignored';
          break;
        }
        // compensate: return money to the wallet with a reversal journal
        await c.query('SELECT id FROM wallets WHERE id = $1 FOR UPDATE', [r.wallet_id]);
        await postJournal(c, {
          tenantId: r.tenant_id,
          kind: 'reversal',
          description: `Refund ${r.id} failed at provider`,
          referenceType: 'refund',
          referenceId: r.id,
          reversesId: r.journal_id,
          entries: [
            { accountId: await systemAccount(c, r.tenant_id, 'PROVIDER_CLEARING', r.currency), direction: 'D', amount: new Decimal(r.amount), currency: r.currency },
            { accountId: await walletAccount(c, r.wallet_id), direction: 'C', amount: new Decimal(r.amount), currency: r.currency },
          ],
        });
        await c.query(`UPDATE refunds SET status = 'failed' WHERE id = $1`, [r.id]);
        await c.query(
          `UPDATE payment_intents SET refunded_amount = refunded_amount - $2,
             status = CASE WHEN refunded_amount - $2 = 0 THEN 'succeeded'::payment_intent_status ELSE 'partially_refunded'::payment_intent_status END,
             updated_at = now() WHERE id = $1`,
          [r.payment_intent_id, r.amount],
        );
        break;
      }
      case 'settlement.paid':
      case 'settlement.failed': {
        const o = settlementObject.parse(obj);
        const t = await c.query('SELECT tenant_id FROM payment_intents WHERE provider_payment_id = ANY($1) LIMIT 1', [o.payment_ids]);
        const tenantId = t.rows[0]?.tenant_id;
        if (!tenantId) {
          status = 'failed';
          lastError = 'UNKNOWN_SETTLEMENT_PAYMENTS';
          break;
        }
        const settled = ev.type === 'settlement.paid';
        const s = await c.query(
          `INSERT INTO settlements(tenant_id, provider, provider_settlement_id, currency, gross_amount, fee_amount, status, payment_ids, failure_reason)
           VALUES ($1,'simpay',$2,$3,$4,$5,$6,$7,$8)
           ON CONFLICT (provider, provider_settlement_id) DO UPDATE SET status = EXCLUDED.status, failure_reason = EXCLUDED.failure_reason
           WHERE settlements.status <> 'settled'
           RETURNING *`,
          [tenantId, o.id, o.currency, o.gross_amount, o.fee_amount, settled ? 'settled' : 'failed', o.payment_ids, o.failure_reason ?? null],
        );
        const row = s.rows[0];
        if (!row) {
          status = 'ignored';
          break;
        }
        if (settled && !row.journal_id) {
          const gross = new Decimal(o.gross_amount);
          const fee = new Decimal(o.fee_amount);
          const entries = [
            { accountId: await systemAccount(c, tenantId, 'SETTLEMENT_BANK', o.currency), direction: 'D' as const, amount: gross.minus(fee), currency: o.currency },
            { accountId: await systemAccount(c, tenantId, 'PROVIDER_CLEARING', o.currency), direction: 'C' as const, amount: gross, currency: o.currency },
          ];
          if (fee.gt(0)) entries.push({ accountId: await systemAccount(c, tenantId, 'PROVIDER_FEES', o.currency), direction: 'D', amount: fee, currency: o.currency });
          const jid = await postJournal(c, { tenantId, kind: 'settlement', description: `Settlement ${o.id}`, referenceType: 'settlement', referenceId: row.id, entries });
          // settlements table is mutable (not a ledger table); link the journal
          await c.query('UPDATE settlements SET journal_id = $2 WHERE id = $1', [row.id, jid]);
        }
        await audit(c, { tenantId, action: `settlement.${settled ? 'paid' : 'failed'}`, resourceType: 'settlement', resourceId: row.id, metadata: { providerSettlementId: o.id } });
        break;
      }
      default:
        status = 'ignored';
    }
    await c.query(`UPDATE provider_events SET status = $2, last_error = $3, processed_at = now() WHERE id = $1`, [ev.id, status, lastError]);
  });
  for (const n of notifs) await dispatchNotification(n).catch(() => undefined);
}

registerHandler('process-provider-event', async ({ eventRowId }) => processProviderEvent(eventRowId));

// ------------------------------------------------------------------ refunds

export async function createRefund(actor: AuthContext, paymentIntentId: string, amountStr: string, reason: string, idempotencyKey: string) {
  let amount: Decimal;
  try {
    amount = parseAmount(amountStr);
  } catch (e) {
    throw new AppError('VALIDATION_FAILED', (e as Error).message);
  }
  const existing = await pool.query('SELECT * FROM refunds WHERE requested_by = $1 AND idempotency_key = $2', [actor.userId, idempotencyKey]);
  if (existing.rows[0]) return existing.rows[0];

  const refund = await withTx(async (c) => {
    const pr = await c.query('SELECT * FROM payment_intents WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [paymentIntentId, actor.tenantId]);
    const pi = pr.rows[0];
    if (!pi) throw new AppError('NOT_FOUND', 'Payment intent not found');
    if (!['succeeded', 'partially_refunded'].includes(pi.status)) throw new AppError('INVALID_STATE_TRANSITION', `Payment is ${pi.status}`);
    if (new Decimal(pi.refunded_amount).plus(amount).gt(pi.amount)) throw new AppError('REFUND_EXCEEDS_PAYMENT', 'Refund exceeds remaining refundable amount');
    const w = await c.query('SELECT * FROM wallets WHERE id = $1 FOR UPDATE', [pi.wallet_id]);
    if (new Decimal(w.rows[0].ledger_balance).minus(w.rows[0].held_amount).lt(amount))
      throw new AppError('INSUFFICIENT_FUNDS', 'Wallet does not hold enough funds to refund');
    const r = await c.query(
      `INSERT INTO refunds(tenant_id, payment_intent_id, amount, reason, requested_by, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [actor.tenantId, pi.id, amount.toFixed(4), reason, actor.userId, idempotencyKey],
    );
    const jid = await postJournal(c, {
      tenantId: pi.tenant_id,
      kind: 'refund',
      description: `Refund ${r.rows[0].id} of payment ${pi.id}`,
      referenceType: 'refund',
      referenceId: r.rows[0].id,
      entries: [
        { accountId: await walletAccount(c, pi.wallet_id), direction: 'D', amount, currency: pi.currency },
        { accountId: await systemAccount(c, pi.tenant_id, 'PROVIDER_CLEARING', pi.currency), direction: 'C', amount, currency: pi.currency },
      ],
    });
    const newRefunded = new Decimal(pi.refunded_amount).plus(amount);
    await c.query(`UPDATE payment_intents SET refunded_amount = $2, status = $3, updated_at = now() WHERE id = $1`, [
      pi.id,
      newRefunded.toFixed(4),
      newRefunded.eq(pi.amount) ? 'refunded' : 'partially_refunded',
    ]);
    await c.query('UPDATE refunds SET journal_id = $2 WHERE id = $1', [r.rows[0].id, jid]);
    await audit(c, { tenantId: actor.tenantId, actorId: actor.userId, actorRole: actor.role, action: 'refund.created', resourceType: 'refund', resourceId: r.rows[0].id, metadata: { amount: fmt(amount), reason } });
    return { ...r.rows[0], journal_id: jid, provider_payment_id: pi.provider_payment_id };
  });
  try {
    const { providerRefundId } = await getProvider().createRefund(refund.provider_payment_id, amount.toFixed(2));
    await pool.query('UPDATE refunds SET provider_refund_id = $2 WHERE id = $1', [refund.id, providerRefundId]);
    return { ...refund, provider_refund_id: providerRefundId };
  } catch (err) {
    // money already left the wallet into clearing; refund stays pending and recon flags it
    logger.error({ err, refund: refund.id }, 'provider refund call failed; left pending for recovery');
    return refund;
  }
}

/** Test-mode helper: the provider finalises a refund and emits its webhook event. */
export async function simulateRefundOutcome(providerRefundId: string, outcome: 'succeeded' | 'failed') {
  const r = await pool.query('UPDATE simpay.refunds SET status = $2 WHERE id = $1 RETURNING *', [providerRefundId, outcome]);
  if (!r.rows[0]) throw new AppError('NOT_FOUND', 'Provider refund not found');
  return buildEvent(pool, `refund.${outcome}`, { id: r.rows[0].id, payment_id: r.rows[0].payment_id, amount: new Decimal(r.rows[0].amount).toFixed(2) });
}

/** Test-mode helper: provider settles (or fails to settle) a batch of succeeded payments. */
export async function simulateSettlement(tenantId: string, outcome: 'paid' | 'failed', feeBps = 150) {
  const ps = await pool.query(
    `SELECT sp.* FROM simpay.payments sp JOIN payment_intents pi ON pi.provider_payment_id = sp.id
      WHERE sp.status = 'succeeded' AND sp.settlement_id IS NULL AND pi.tenant_id = $1`,
    [tenantId],
  );
  if (!ps.rowCount) throw new AppError('CONFLICT', 'No unsettled provider payments');
  const gross = ps.rows.reduce((s, p) => s.plus(p.amount), new Decimal(0));
  const fee = gross.times(feeBps).div(10_000).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN);
  const sid = `st_${Date.now().toString(36)}`;
  if (outcome === 'paid') await pool.query('UPDATE simpay.payments SET settlement_id = $2 WHERE id = ANY($1)', [ps.rows.map((p) => p.id), sid]);
  return buildEvent(pool, `settlement.${outcome}`, {
    id: sid,
    currency: ps.rows[0].currency,
    gross_amount: gross.toFixed(2),
    fee_amount: fee.toFixed(2),
    payment_ids: ps.rows.map((p) => p.id),
    ...(outcome === 'failed' ? { failure_reason: 'bank_account_closed' } : {}),
  });
}
