import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, login, reauth, resetDb, topUp, useFakeAnalytics } from '../helpers/harness.js';
import { pool, withTx } from '../../src/db/pool.js';
import { signPayload, simulateCheckout, buildEvent } from '../../src/modules/payments/simpay.js';
import { checkInvariants } from '../../src/modules/ledger/ledger.service.js';

let seed: Awaited<ReturnType<typeof resetDb>>;
let alice: { accessToken: string };
let aliceWallet: string;
const bal = async (id: string) => (await pool.query('SELECT ledger_balance FROM wallets WHERE id = $1', [id])).rows[0].ledger_balance as string;
const key = () => `k-${Math.random().toString(36).slice(2)}-${Date.now()}`;
const postWebhook = (raw: string, sig = signPayload(raw)) => api().post('/v1/webhooks/simpay').set('content-type', 'application/json').set('simpay-signature', sig).send(raw);

beforeAll(async () => {
  seed = await resetDb();
  useFakeAnalytics();
  alice = await login('alice@demo.fincore.test');
  aliceWallet = seed.ids['alice@demo.fincore.test'].walletId!;
});

describe('Assessment 03 — double-entry ledger database', () => {
  it('ledger entries are immutable (UPDATE and DELETE rejected by trigger)', async () => {
    await topUp(alice.accessToken, aliceWallet, '50.00');
    await expect(pool.query('UPDATE ledger_entries SET amount = 1')).rejects.toThrow(/IMMUTABLE_RECORD/);
    await expect(pool.query('DELETE FROM ledger_entries')).rejects.toThrow(/IMMUTABLE_RECORD/);
    await expect(pool.query('DELETE FROM audit_log')).rejects.toThrow(/IMMUTABLE_RECORD/);
  });

  it('an unbalanced journal is rejected at COMMIT by the deferred constraint trigger', async () => {
    const acct = (await pool.query('SELECT id FROM ledger_accounts WHERE wallet_id = $1', [aliceWallet])).rows[0].id;
    await expect(
      withTx(async (c) => {
        const j = await c.query(`INSERT INTO journal_transactions(tenant_id, kind, description, reference_type, reference_id) VALUES ($1,'adjustment','bad','test',gen_random_uuid()) RETURNING id`, [seed.tenantId]);
        await c.query(`INSERT INTO ledger_entries(journal_id, account_id, direction, amount, currency) VALUES ($1,$2,'C',10,'USD')`, [j.rows[0].id, acct]);
      }),
    ).rejects.toThrow(/UNBALANCED_JOURNAL/);
  });

  it('enforces positive amounts, currency match and non-negative balances', async () => {
    const acct = (await pool.query('SELECT id FROM ledger_accounts WHERE wallet_id = $1', [aliceWallet])).rows[0].id;
    await expect(withTx(async (c) => {
      const j = await c.query(`INSERT INTO journal_transactions(tenant_id, kind, description, reference_type, reference_id) VALUES ($1,'adjustment','x','test',gen_random_uuid()) RETURNING id`, [seed.tenantId]);
      await c.query(`INSERT INTO ledger_entries(journal_id, account_id, direction, amount, currency) VALUES ($1,$2,'C',-5,'USD')`, [j.rows[0].id, acct]);
    })).rejects.toThrow(/check constraint/);
    await expect(withTx(async (c) => {
      const j = await c.query(`INSERT INTO journal_transactions(tenant_id, kind, description, reference_type, reference_id) VALUES ($1,'adjustment','x','test',gen_random_uuid()) RETURNING id`, [seed.tenantId]);
      await c.query(`INSERT INTO ledger_entries(journal_id, account_id, direction, amount, currency) VALUES ($1,$2,'C',5,'EUR')`, [j.rows[0].id, acct]);
    })).rejects.toThrow(/CURRENCY_MISMATCH/);
    await expect(pool.query(`UPDATE wallets SET ledger_balance = -1 WHERE id = $1`, [aliceWallet])).rejects.toThrow(/check constraint/);
  });

  it('a business event can only post one journal (UNIQUE reference)', async () => {
    const pi = (await pool.query('SELECT id FROM payment_intents LIMIT 1')).rows[0].id;
    await expect(pool.query(`INSERT INTO journal_transactions(tenant_id, kind, description, reference_type, reference_id) VALUES ($1,'topup','dup','payment_intent',$2)`, [seed.tenantId, pi])).rejects.toThrow(/duplicate key/);
  });
});

describe('Assessment 08 — payment provider webhooks', () => {
  it('rejects bad signatures, stale timestamps and live-mode events', async () => {
    const pi = await api().post('/v1/payment-intents').set(bearer(alice.accessToken)).set('idempotency-key', key()).send({ walletId: aliceWallet, amount: '25.00' });
    const ev = await simulateCheckout(pi.body.data.providerPaymentId, 'succeeded');
    const raw = JSON.stringify(ev);
    expect((await postWebhook(raw, 't=1,v1=' + 'a'.repeat(64))).status).toBe(400);
    expect((await postWebhook(raw, signPayload(raw, 'wrong-secret-xxxxxxxx'))).status).toBe(400);
    expect((await postWebhook(raw, signPayload(raw, undefined, Math.floor(Date.now() / 1000) - 3600))).status).toBe(400);
    expect((await postWebhook(raw.replace('"25.00"', '"2500.00"'), signPayload(raw))).status).toBe(400); // body tampered
    const live = JSON.stringify({ ...ev, livemode: true });
    expect((await postWebhook(live)).status).toBe(422);
    expect(await bal(aliceWallet)).toBe('50.0000');
  });

  it('processes a valid webhook once; replaying it (same event id) never double-credits', async () => {
    const before = Number(await bal(aliceWallet));
    const pi = await api().post('/v1/payment-intents').set(bearer(alice.accessToken)).set('idempotency-key', key()).send({ walletId: aliceWallet, amount: '40.00' });
    const ev = await simulateCheckout(pi.body.data.providerPaymentId, 'succeeded');
    const raw = JSON.stringify(ev);
    const results = await Promise.all([postWebhook(raw), postWebhook(raw), postWebhook(raw)]);
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.data.duplicate).length).toBe(2);
    expect(Number(await bal(aliceWallet)) - before).toBeCloseTo(40, 4);
    // a DIFFERENT event id for the same payment (provider retry with new id) is also not credited twice
    const ev2 = await buildEvent(pool, 'payment_intent.succeeded', ev.data.object);
    const raw2 = JSON.stringify(ev2);
    expect((await postWebhook(raw2)).status).toBe(200);
    expect(Number(await bal(aliceWallet)) - before).toBeCloseTo(40, 4);
    const pe = await pool.query('SELECT status FROM provider_events WHERE provider_event_id = $1', [ev2.id]);
    expect(pe.rows[0].status).toBe('ignored');
  });

  it('does not credit when the provider amount does not match the intent', async () => {
    const before = await bal(aliceWallet);
    const pi = await api().post('/v1/payment-intents').set(bearer(alice.accessToken)).set('idempotency-key', key()).send({ walletId: aliceWallet, amount: '30.00' });
    const ev = await buildEvent(pool, 'payment_intent.succeeded', { id: pi.body.data.providerPaymentId, merchant_ref: pi.body.data.id, amount: '300.00', currency: 'USD', status: 'succeeded' });
    await postWebhook(JSON.stringify(ev));
    expect(await bal(aliceWallet)).toBe(before);
    const pe = await pool.query('SELECT status, last_error FROM provider_events WHERE provider_event_id = $1', [ev.id]);
    expect(pe.rows[0]).toMatchObject({ status: 'failed', last_error: 'AMOUNT_MISMATCH' });
  });

  it('a failed payment leaves balance untouched', async () => {
    const before = await bal(aliceWallet);
    const pi = await api().post('/v1/payment-intents').set(bearer(alice.accessToken)).set('idempotency-key', key()).send({ walletId: aliceWallet, amount: '15.00' });
    const r = await api().post(`/v1/payment-intents/${pi.body.data.id}/simulate`).set(bearer(alice.accessToken)).send({ outcome: 'failed' });
    expect(r.status).toBe(200);
    expect((await api().get(`/v1/payment-intents/${pi.body.data.id}`).set(bearer(alice.accessToken))).body.data.status).toBe('failed');
    expect(await bal(aliceWallet)).toBe(before);
  });

  it('payment intent creation is idempotent per key', async () => {
    const k = key();
    const a = await api().post('/v1/payment-intents').set(bearer(alice.accessToken)).set('idempotency-key', k).send({ walletId: aliceWallet, amount: '10.00' });
    const b = await api().post('/v1/payment-intents').set(bearer(alice.accessToken)).set('idempotency-key', k).send({ walletId: aliceWallet, amount: '10.00' });
    expect(a.body.data.id).toBe(b.body.data.id);
  });

  it('sends a notification exactly once per business event (sandbox)', async () => {
    const n = await pool.query(`SELECT dedupe_key, count(*)::int AS c, max(status) AS status FROM notifications GROUP BY dedupe_key`);
    expect(n.rows.every((r) => r.c === 1)).toBe(true);
    expect(n.rows.some((r) => r.status === 'sent')).toBe(true);
  });
});

describe('Refunds, settlement, reconciliation (Assessments 02/08/12)', () => {
  let paymentId: string;
  let fin: { accessToken: string };
  let rt: string;
  beforeAll(async () => {
    const t = await topUp(alice.accessToken, aliceWallet, '200.00');
    paymentId = t.intent.id;
    fin = await login('finance@demo.fincore.test');
    rt = await reauth(fin.accessToken);
  });

  it('refund debits the wallet, rejects over-refund, and a provider failure compensates', async () => {
    const before = Number(await bal(aliceWallet));
    const r = await api().post('/v1/refunds').set(bearer(fin.accessToken)).set('x-reauth-token', rt).set('idempotency-key', key()).send({ paymentIntentId: paymentId, amount: '50.00', reason: 'customer request' });
    expect(r.status).toBe(201);
    expect(Number(await bal(aliceWallet))).toBeCloseTo(before - 50, 4);
    const over = await api().post('/v1/refunds').set(bearer(fin.accessToken)).set('x-reauth-token', rt).set('idempotency-key', key()).send({ paymentIntentId: paymentId, amount: '151.00', reason: 'too much' });
    expect(over.status).toBe(422);
    expect(over.body.error.code).toBe('REFUND_EXCEEDS_PAYMENT');
    const fail = await api().post(`/v1/sandbox/refunds/${r.body.data.providerRefundId}`).set(bearer(fin.accessToken)).send({ outcome: 'failed' });
    expect(fail.status).toBe(200);
    expect(Number(await bal(aliceWallet))).toBeCloseTo(before, 4); // money returned
    const customer = await api().post('/v1/refunds').set(bearer(alice.accessToken)).set('idempotency-key', key()).send({ paymentIntentId: paymentId, amount: '1.00', reason: 'self refund' });
    expect(customer.status).toBe(403);
  });

  it('failed settlement creates no journal and reconciliation flags it; paid settlement balances clearing', async () => {
    const analyst = await login('analyst@demo.fincore.test');
    const f = await api().post('/v1/sandbox/settlements').set(bearer(analyst.accessToken)).send({ outcome: 'failed' });
    expect(f.status).toBe(200);
    const s = await pool.query(`SELECT * FROM settlements WHERE status = 'failed'`);
    expect(s.rowCount).toBe(1);
    expect(s.rows[0].journal_id).toBeNull();
    const run = await api().post('/v1/ops/reconciliation/runs').set(bearer(analyst.accessToken)).send({ periodStart: new Date(Date.now() - 864e5).toISOString(), periodEnd: new Date(Date.now() + 6e4).toISOString() });
    expect(run.status).toBe(201);
    expect(run.body.data.run.status).toBe('breaks_found');
    expect(run.body.data.items.map((i: any) => i.category)).toContain('failed_settlement');
    const p = await api().post('/v1/sandbox/settlements').set(bearer(analyst.accessToken)).send({ outcome: 'paid' });
    expect(p.status).toBe(200);
    const paid = await pool.query(`SELECT * FROM settlements WHERE status = 'settled'`);
    expect(paid.rows[0].journal_id).toBeTruthy();
    expect((await checkInvariants(pool)).ok).toBe(true);
  });

  it('reconciliation fails safely when the analytics service is down', async () => {
    const { setAnalyticsClient } = await import('../../src/lib/analyticsClient.js');
    const { AppError } = await import('../../src/lib/errors.js');
    setAnalyticsClient({ post: async () => { throw new AppError('DEPENDENCY_UNAVAILABLE', 'down'); }, get: async () => { throw new Error(); } });
    const analyst = await login('analyst@demo.fincore.test');
    const run = await api().post('/v1/ops/reconciliation/runs').set(bearer(analyst.accessToken)).send({ periodStart: new Date(Date.now() - 864e5).toISOString(), periodEnd: new Date().toISOString() });
    expect(run.status).toBe(503);
    expect(run.body.error.code).toBe('DEPENDENCY_UNAVAILABLE');
    const last = await pool.query(`SELECT status FROM reconciliation_runs ORDER BY created_at DESC LIMIT 1`);
    expect(last.rows[0].status).toBe('failed');
    useFakeAnalytics();
  });
});

describe('Statements (Assessment 02/13)', () => {
  it('builds a statement whose closing balance equals the wallet balance and exports safe CSV', async () => {
    const from = new Date(Date.now() - 864e5).toISOString();
    const to = new Date(Date.now() + 6e4).toISOString();
    const r = await api().get(`/v1/wallets/${aliceWallet}/statement?from=${from}&to=${to}`).set(bearer(alice.accessToken));
    expect(r.status).toBe(200);
    expect(r.body.data.closingBalance).toBe(Number(await bal(aliceWallet)).toFixed(2));
    expect(r.body.data.openingBalance).toBe('0.00');
    const csv = await api().get(`/v1/wallets/${aliceWallet}/statement?from=${from}&to=${to}&format=csv`).set(bearer(alice.accessToken));
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toMatch(/SIMULATED statement/);
    const bad = await api().get(`/v1/wallets/${aliceWallet}/statement?from=${to}&to=${from}`).set(bearer(alice.accessToken));
    expect(bad.status).toBe(422);
  });
});

describe('Disputes (Assessment 02)', () => {
  it('customer raises, support triages but cannot resolve, finance resolves with reversal', async () => {
    const fin = await login('finance@demo.fincore.test');
    const support = await login('support@demo.fincore.test');
    const bob = seed.ids['bob@demo.fincore.test'];
    const rtA = await reauth(alice.accessToken);
    const ben = await api().post('/v1/beneficiaries').set(bearer(alice.accessToken)).set('x-reauth-token', rtA).send({ recipientEmail: 'bob@demo.fincore.test', currency: 'USD', displayName: 'Bob' });
    const t = await api().post('/v1/transfers').set(bearer(alice.accessToken)).set('idempotency-key', key()).send({ sourceWalletId: aliceWallet, beneficiaryId: ben.body.data.id, amount: '12.00' });
    const d = await api().post('/v1/disputes').set(bearer(alice.accessToken)).send({ transferId: t.body.data.transfer.id, reasonCode: 'unauthorized', description: 'I did not make this transfer to Bob.' });
    expect(d.status).toBe(201);
    const dup = await api().post('/v1/disputes').set(bearer(alice.accessToken)).send({ transferId: t.body.data.transfer.id, reasonCode: 'unauthorized', description: 'Second dispute for same transfer.' });
    expect(dup.status).toBe(409);
    const bobT = await login('bob@demo.fincore.test');
    expect((await api().get(`/v1/disputes/${d.body.data.id}`).set(bearer(bobT.accessToken))).status).toBe(404);
    void bob;
    const inv = await api().patch(`/v1/disputes/${d.body.data.id}`).set(bearer(support.accessToken)).send({ status: 'investigating', note: 'checking' });
    expect(inv.status).toBe(200);
    const deny = await api().patch(`/v1/disputes/${d.body.data.id}`).set(bearer(support.accessToken)).send({ status: 'resolved_customer_favor' });
    expect(deny.status).toBe(403);
    const skip = await api().patch(`/v1/disputes/${d.body.data.id}`).set(bearer(support.accessToken)).send({ status: 'open' });
    expect(skip.status).toBe(422);
    const rt = await reauth(fin.accessToken);
    const res = await api().patch(`/v1/disputes/${d.body.data.id}`).set(bearer(fin.accessToken)).set('x-reauth-token', rt).send({ status: 'resolved_customer_favor', note: 'upheld', reverseTransfer: true });
    expect(res.status).toBe(200);
    expect(res.body.data.reversal.status).toBe('reversed');
    expect((await checkInvariants(pool)).ok).toBe(true);
  });
});
