import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { pool, type Db } from '../../db/pool.js';
import { config } from '../../config/index.js';
import { Decimal } from '../../lib/money.js';

/**
 * SimPay — a SIMULATED payment provider running in test mode (no real money, no card data).
 * It mimics the behaviour of hosted providers (Stripe-like): create payment -> customer completes
 * checkout -> provider sends a signed webhook. A real provider (e.g. Stripe test mode) can replace
 * this module behind the same `PaymentProvider` interface; see docs/INTEGRATIONS.md.
 */
export interface PaymentProvider {
  createPayment(merchantRef: string, amount: string, currency: string): Promise<{ providerPaymentId: string }>;
  createRefund(providerPaymentId: string, amount: string): Promise<{ providerRefundId: string }>;
}

const rid = (p: string) => `${p}_${randomBytes(8).toString('hex')}`;

export const simpay: PaymentProvider = {
  async createPayment(merchantRef, amount, currency) {
    const id = rid('pay');
    await pool.query(`INSERT INTO simpay.payments(id, merchant_ref, amount, currency, status) VALUES ($1,$2,$3,$4,'pending')`, [id, merchantRef, amount, currency]);
    return { providerPaymentId: id };
  },
  async createRefund(providerPaymentId, amount) {
    const id = rid('re');
    await pool.query(`INSERT INTO simpay.refunds(id, payment_id, amount, status) VALUES ($1,$2,$3,'pending')`, [id, providerPaymentId, amount]);
    return { providerRefundId: id };
  },
};

let provider: PaymentProvider = simpay;
export const getProvider = () => provider;
export const setProvider = (p: PaymentProvider) => (provider = p);

/** Signature header format: `t=<unix>,v1=<hex(HMAC_SHA256(secret, "<t>.<rawBody>"))>` */
export function signPayload(rawBody: string, secret = config.WEBHOOK_SECRET_SIMPAY, t = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${sig}`;
}

export function verifySignature(rawBody: string, header: string | undefined, secret = config.WEBHOOK_SECRET_SIMPAY, toleranceSec = config.WEBHOOK_TOLERANCE_SEC, now = Date.now()): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=') as [string, string]));
  const t = Number(parts.t);
  if (!Number.isInteger(t) || !parts.v1 || !/^[a-f0-9]{64}$/.test(parts.v1)) return false;
  if (Math.abs(now / 1000 - t) > toleranceSec) return false; // replay window
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const given = Buffer.from(parts.v1, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Build (and persist provider-side) a webhook event. Event ids are stable so replays reuse them. */
export async function buildEvent(db: Db, type: string, object: Record<string, unknown>, eventId = rid('evt')) {
  const event = { id: eventId, type, created: Math.floor(Date.now() / 1000), livemode: false, data: { object } };
  await db.query(`INSERT INTO simpay.outbound_events(id, type, payload) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING`, [eventId, type, event]);
  return event;
}

/** Test-mode: customer "completes checkout" at the provider. */
export async function simulateCheckout(providerPaymentId: string, outcome: 'succeeded' | 'failed') {
  const r = await pool.query(`UPDATE simpay.payments SET status = $2 WHERE id = $1 AND status = 'pending' RETURNING *`, [providerPaymentId, outcome]);
  const p = r.rows[0] ?? (await pool.query('SELECT * FROM simpay.payments WHERE id = $1', [providerPaymentId])).rows[0];
  return buildEvent(pool, outcome === 'succeeded' ? 'payment_intent.succeeded' : 'payment_intent.payment_failed', {
    id: p.id,
    merchant_ref: p.merchant_ref,
    amount: new Decimal(p.amount).toFixed(2),
    currency: p.currency,
    status: outcome,
  });
}
