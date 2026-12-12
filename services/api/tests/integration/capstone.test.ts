import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, login, reauth, resetDb, useFakeAnalytics } from '../helpers/harness.js';
import { pool } from '../../src/db/pool.js';
import { signPayload, simulateCheckout } from '../../src/modules/payments/simpay.js';
import { checkInvariants } from '../../src/modules/ledger/ledger.service.js';

/**
 * Section 7 capstone + Assessment 15: concurrent transfers, duplicate payment webhooks,
 * failed settlement and reversal in ONE scenario. Ledger must stay balanced; retries must never
 * debit or credit twice.
 */
describe('Capstone: concurrent transfers + duplicate webhooks + failed settlement + reversal', () => {
  let seed: Awaited<ReturnType<typeof resetDb>>;
  beforeAll(async () => {
    seed = await resetDb();
    useFakeAnalytics();
  });

  it('keeps the ledger balanced and every account exact', async () => {
    const alice = await login('alice@demo.fincore.test');
    const fin = await login('finance@demo.fincore.test');
    const analyst = await login('analyst@demo.fincore.test');
    const aw = seed.ids['alice@demo.fincore.test'].walletId!;
    const bw = seed.ids['bob@demo.fincore.test'].walletId!;

    // 1. top-up 1000.00 whose webhook is delivered 5x concurrently (provider retry storm)
    const pi = await api().post('/v1/payment-intents').set(bearer(alice.accessToken)).set('idempotency-key', 'capstone-topup-1').send({ walletId: aw, amount: '1000.00' });
    const ev = await simulateCheckout(pi.body.data.providerPaymentId, 'succeeded');
    const raw = JSON.stringify(ev);
    await Promise.all(Array.from({ length: 5 }, () => api().post('/v1/webhooks/simpay').set('content-type', 'application/json').set('simpay-signature', signPayload(raw)).send(raw)));
    expect((await pool.query('SELECT ledger_balance FROM wallets WHERE id = $1', [aw])).rows[0].ledger_balance).toBe('1000.0000');

    // 2. 15 concurrent transfers of 100.00 (+0.75 fee) — only 9 fit in 1000.00
    const rt = await reauth(alice.accessToken);
    const ben = await api().post('/v1/beneficiaries').set(bearer(alice.accessToken)).set('x-reauth-token', rt).send({ recipientEmail: 'bob@demo.fincore.test', currency: 'USD', displayName: 'Bob' });
    const res = await Promise.all(Array.from({ length: 15 }, (_, i) =>
      api().post('/v1/transfers').set(bearer(alice.accessToken)).set('idempotency-key', `capstone-t-${i}`).send({ sourceWalletId: aw, beneficiaryId: ben.body.data.id, amount: '100.00' })));
    expect(res.filter((r) => r.status === 201)).toHaveLength(9);
    // client retries all 15 with the same keys: no new money movement
    const retry = await Promise.all(Array.from({ length: 15 }, (_, i) =>
      api().post('/v1/transfers').set(bearer(alice.accessToken)).set('idempotency-key', `capstone-t-${i}`).send({ sourceWalletId: aw, beneficiaryId: ben.body.data.id, amount: '100.00' })));
    expect(retry.every((r) => r.headers['idempotent-replayed'] === 'true')).toBe(true);
    expect((await pool.query('SELECT ledger_balance FROM wallets WHERE id = $1', [aw])).rows[0].ledger_balance).toBe('93.2500'); // 1000 - 9*100.75
    expect((await pool.query('SELECT ledger_balance FROM wallets WHERE id = $1', [bw])).rows[0].ledger_balance).toBe('900.0000');

    // 3. failed settlement then successful settlement
    await api().post('/v1/sandbox/settlements').set(bearer(analyst.accessToken)).send({ outcome: 'failed' });
    await api().post('/v1/sandbox/settlements').set(bearer(analyst.accessToken)).send({ outcome: 'paid' });

    // 4. reversal of one transfer, requested twice
    const first = res.find((r) => r.status === 201)!.body.data.transfer.id;
    const frt = await reauth(fin.accessToken);
    const [r1, r2] = await Promise.all([
      api().post(`/v1/transfers/${first}/reverse`).set(bearer(fin.accessToken)).set('x-reauth-token', frt).set('idempotency-key', 'capstone-rev-1').send({ reason: 'capstone reversal' }),
      api().post(`/v1/transfers/${first}/reverse`).set(bearer(fin.accessToken)).set('x-reauth-token', frt).set('idempotency-key', 'capstone-rev-2').send({ reason: 'capstone reversal' }),
    ]);
    expect([r1.status, r2.status].every((s) => s === 200)).toBe(true);
    expect((await pool.query('SELECT ledger_balance FROM wallets WHERE id = $1', [aw])).rows[0].ledger_balance).toBe('194.0000');
    expect((await pool.query('SELECT ledger_balance FROM wallets WHERE id = $1', [bw])).rows[0].ledger_balance).toBe('800.0000');

    // 5. invariants: global debits == credits, no drift, one journal per business event
    const inv = await checkInvariants(pool);
    expect(inv).toMatchObject({ ok: true, balanced: true, walletsWithDrift: [], unbalancedJournals: [] });
    const topups = await pool.query(`SELECT count(*)::int n FROM journal_transactions WHERE kind = 'topup'`);
    expect(topups.rows[0].n).toBe(1);
    const reversals = await pool.query(`SELECT count(*)::int n FROM journal_transactions WHERE kind = 'reversal'`);
    expect(reversals.rows[0].n).toBe(1);
  });
});
