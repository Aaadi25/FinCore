import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, login, reauth, resetDb, topUp, useFakeAnalytics } from '../helpers/harness.js';
import { pool } from '../../src/db/pool.js';

let seed: Awaited<ReturnType<typeof resetDb>>;
let alice: { accessToken: string };
let bob: { accessToken: string };
let aliceWallet: string;
let bobWallet: string;
let beneficiaryId: string;

const bal = async (id: string) => (await pool.query('SELECT ledger_balance, held_amount FROM wallets WHERE id = $1', [id])).rows[0].ledger_balance as string;
const key = () => `k-${Math.random().toString(36).slice(2)}-${Date.now()}`;
const send = (amount: string, k = key(), token = alice.accessToken) =>
  api().post('/v1/transfers').set(bearer(token)).set('idempotency-key', k).send({ sourceWalletId: aliceWallet, beneficiaryId, amount });

beforeAll(async () => {
  seed = await resetDb();
  useFakeAnalytics();
  alice = await login('alice@demo.fincore.test');
  bob = await login('bob@demo.fincore.test');
  aliceWallet = seed.ids['alice@demo.fincore.test'].walletId!;
  bobWallet = seed.ids['bob@demo.fincore.test'].walletId!;
  const rt = await reauth(alice.accessToken);
  const b = await api().post('/v1/beneficiaries').set(bearer(alice.accessToken)).set('x-reauth-token', rt).send({ recipientEmail: 'bob@demo.fincore.test', currency: 'USD', displayName: 'Bob' });
  beneficiaryId = b.body.data.id;
  await topUp(alice.accessToken, aliceWallet, '3000.00');
});

describe('Assessment 07 — transfer consistency engine', () => {
  it('executes an atomic double-entry transfer with a half-even fee', async () => {
    const before = await bal(aliceWallet);
    const r = await send('100.00');
    expect(r.status).toBe(201);
    expect(r.body.data.transfer.status).toBe('completed');
    // fee = 0.25 + 100 * 0.5% = 0.75
    expect(r.body.data.transfer.fee).toBe('0.75');
    expect(Number(before) - Number(await bal(aliceWallet))).toBeCloseTo(100.75, 4);
    const entries = await pool.query('SELECT direction, amount FROM ledger_entries WHERE journal_id = $1', [r.body.data.transfer.journalId]);
    const d = entries.rows.filter((e) => e.direction === 'D').reduce((s, e) => s + Number(e.amount), 0);
    const c = entries.rows.filter((e) => e.direction === 'C').reduce((s, e) => s + Number(e.amount), 0);
    expect(d).toBeCloseTo(c, 6);
    expect(entries.rowCount).toBe(3); // source debit, destination credit, fee revenue credit
  });

  it('replays the same Idempotency-Key without debiting twice', async () => {
    const k = key();
    const before = await bal(aliceWallet);
    const r1 = await send('10.00', k);
    const r2 = await send('10.00', k);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expect(r2.body.data.transfer.id).toBe(r1.body.data.transfer.id);
    expect(Number(before) - Number(await bal(aliceWallet))).toBeCloseTo(10.3, 4);
  });

  it('rejects reuse of a key with a different body, and a missing key', async () => {
    const k = key();
    await send('11.00', k);
    const r = await send('12.00', k);
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const nokey = await api().post('/v1/transfers').set(bearer(alice.accessToken)).send({ sourceWalletId: aliceWallet, beneficiaryId, amount: '1.00' });
    expect(nokey.status).toBe(400);
    expect(nokey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it.each([['-5.00'], ['0'], ['0.00'], ['1.001'], ['abc'], ['1e3'], [12.5]])('rejects invalid amount %s', async (amount) => {
    const r = await api().post('/v1/transfers').set(bearer(alice.accessToken)).set('idempotency-key', key()).send({ sourceWalletId: aliceWallet, beneficiaryId, amount });
    expect(r.status).toBe(422);
  });

  it('fails with INSUFFICIENT_FUNDS, persists the failed transfer, and moves no money', async () => {
    const rt = await reauth(bob.accessToken);
    const b = await api().post('/v1/beneficiaries').set(bearer(bob.accessToken)).set('x-reauth-token', rt).send({ recipientEmail: 'alice@demo.fincore.test', currency: 'USD', displayName: 'Alice' });
    expect(b.status).toBe(201);
    const before = await bal(bobWallet);
    const tooMuch = (Number(before) + 1).toFixed(2); // stays below the confirmation threshold
    const r = await api().post('/v1/transfers').set(bearer(bob.accessToken)).set('idempotency-key', key()).send({ sourceWalletId: bobWallet, beneficiaryId: b.body.data.id, amount: tooMuch });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(r.body.error.details.transfer.status).toBe('failed');
    const row = await pool.query('SELECT status, failure_code, journal_id FROM transfers WHERE id = $1', [r.body.error.details.transfer.id]);
    expect(row.rows[0]).toMatchObject({ status: 'failed', failure_code: 'INSUFFICIENT_FUNDS', journal_id: null });
    expect(await bal(bobWallet)).toBe(before);
  });

  it('only allows transfers to other customers through a saved beneficiary', async () => {
    const r = await api().post('/v1/transfers').set(bearer(bob.accessToken)).set('idempotency-key', key()).send({ sourceWalletId: bobWallet, destinationWalletId: aliceWallet, amount: '5.00' });
    expect(r.status).toBe(403);
  });

  it('cannot transfer from someone else\'s wallet (resource-level authz)', async () => {
    const r = await api().post('/v1/transfers').set(bearer(bob.accessToken)).set('idempotency-key', key()).send({ sourceWalletId: aliceWallet, destinationWalletId: bobWallet, amount: '1.00' });
    expect(r.status).toBe(404);
  });
});

describe('Assessment 07/12 — concurrency', () => {
  it('20 concurrent transfers never overdraw the wallet and the ledger stays balanced', async () => {
    const current = Number(await bal(aliceWallet));
    // each transfer costs 100 + 0.75 fee = 100.75
    const n = 20;
    const results = await Promise.all(Array.from({ length: n }, () => send('100.00')));
    const okCount = results.filter((r) => r.status === 201).length;
    const failCount = results.filter((r) => r.status === 422).length;
    expect(okCount + failCount).toBe(n);
    expect(okCount).toBe(Math.min(n, Math.floor(current / 100.75)));
    expect(Number(await bal(aliceWallet))).toBeGreaterThanOrEqual(0);
    const inv = await (await import('../../src/modules/ledger/ledger.service.js')).checkInvariants(pool);
    expect(inv.ok).toBe(true);
  });

  it('opposite-direction concurrent transfers do not deadlock', async () => {
    await topUp(alice.accessToken, aliceWallet, '500.00');
    await topUp(bob.accessToken, bobWallet, '500.00');
    const rt = await reauth(bob.accessToken);
    const b = await api().post('/v1/beneficiaries').set(bearer(bob.accessToken)).set('x-reauth-token', rt).send({ recipientEmail: 'alice@demo.fincore.test', currency: 'USD', displayName: 'Alice' });
    const bobBen = b.status === 201 ? b.body.data.id : (await api().get('/v1/beneficiaries').set(bearer(bob.accessToken))).body.data[0].id;
    const reqs = [];
    for (let i = 0; i < 10; i++) {
      reqs.push(send('5.00'));
      reqs.push(api().post('/v1/transfers').set(bearer(bob.accessToken)).set('idempotency-key', key()).send({ sourceWalletId: bobWallet, beneficiaryId: bobBen, amount: '5.00' }));
    }
    const res = await Promise.all(reqs);
    expect(res.every((r) => r.status === 201)).toBe(true);
    const inv = await (await import('../../src/modules/ledger/ledger.service.js')).checkInvariants(pool);
    expect(inv.ok).toBe(true);
  });

  it('concurrent duplicate requests with the SAME key create exactly one transfer', async () => {
    const k = key();
    const res = await Promise.all(Array.from({ length: 8 }, () => send('3.00', k)));
    const ids = new Set(res.filter((r) => r.status === 201).map((r) => r.body.data.transfer.id));
    expect(ids.size).toBe(1);
    expect(res.every((r) => [201, 409].includes(r.status))).toBe(true);
    const c = await pool.query('SELECT count(*)::int AS n FROM transfers WHERE idempotency_key = $1', [k]);
    expect(c.rows[0].n).toBe(1);
  });
});

describe('Large transfer confirmation, reversal, limits', () => {
  it('requires a transaction OTP above the confirmation threshold', async () => {
    await topUp(alice.accessToken, aliceWallet, '1500.00');
    const r = await send('1200.00');
    expect(r.status).toBe(202);
    expect(r.body.data.transfer.status).toBe('pending_confirmation');
    const bad = await api().post(`/v1/transfers/${r.body.data.transfer.id}/confirm`).set(bearer(alice.accessToken)).send({ challengeId: r.body.data.confirmation.challengeId, code: '000001' === r.body.data.confirmation.devOtp ? '000002' : '000001' });
    expect(bad.status).toBe(401);
    const ok = await api().post(`/v1/transfers/${r.body.data.transfer.id}/confirm`).set(bearer(alice.accessToken)).send({ challengeId: r.body.data.confirmation.challengeId, code: r.body.data.confirmation.devOtp });
    expect(ok.status).toBe(200);
    expect(ok.body.data.status).toBe('completed');
    const again = await api().post(`/v1/transfers/${r.body.data.transfer.id}/confirm`).set(bearer(alice.accessToken)).send({ challengeId: r.body.data.confirmation.challengeId, code: r.body.data.confirmation.devOtp });
    expect(again.status).toBe(409);
  });

  it('reversal: finance only, needs reauth, compensating journal, idempotent', async () => {
    await topUp(alice.accessToken, aliceWallet, '100.00');
    const t = await send('20.00');
    const id = t.body.data.transfer.id;
    const aliceBefore = await bal(aliceWallet);
    const cust = await api().post(`/v1/transfers/${id}/reverse`).set(bearer(alice.accessToken)).set('idempotency-key', key()).send({ reason: 'customer asked' });
    expect(cust.status).toBe(403);
    const fin = await login('finance@demo.fincore.test');
    const noReauth = await api().post(`/v1/transfers/${id}/reverse`).set(bearer(fin.accessToken)).set('idempotency-key', key()).send({ reason: 'dispute upheld' });
    expect(noReauth.body.error.code).toBe('REAUTH_REQUIRED');
    const rt = await reauth(fin.accessToken);
    const k = key();
    const r = await api().post(`/v1/transfers/${id}/reverse`).set(bearer(fin.accessToken)).set('x-reauth-token', rt).set('idempotency-key', k).send({ reason: 'dispute upheld' });
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe('reversed');
    // original journal untouched; reversal journal references it
    const j = await pool.query('SELECT reverses_id FROM journal_transactions WHERE id = $1', [r.body.data.reversalJournalId]);
    expect(j.rows[0].reverses_id).toBe(t.body.data.transfer.journalId);
    expect(Number(await bal(aliceWallet)) - Number(aliceBefore)).toBeCloseTo(20.35, 4); // amount + fee refunded
    // second reversal with a new key is a no-op (already reversed), never a second credit
    const r2 = await api().post(`/v1/transfers/${id}/reverse`).set(bearer(fin.accessToken)).set('x-reauth-token', rt).set('idempotency-key', key()).send({ reason: 'dispute upheld' });
    expect(r2.status).toBe(200);
    expect(Number(await bal(aliceWallet)) - Number(aliceBefore)).toBeCloseTo(20.35, 4);
  });

  it('exposes paginated transfer history with cursor', async () => {
    const p1 = await api().get('/v1/transfers?limit=5').set(bearer(alice.accessToken));
    expect(p1.status).toBe(200);
    expect(p1.body.data).toHaveLength(5);
    expect(p1.body.meta.nextCursor).toBeTruthy();
    const p2 = await api().get(`/v1/transfers?limit=5&cursor=${p1.body.meta.nextCursor}`).set(bearer(alice.accessToken));
    expect(p2.body.data[0].id).not.toBe(p1.body.data[0].id);
    const bad = await api().get('/v1/transfers?cursor=@@@').set(bearer(alice.accessToken));
    expect(bad.status).toBe(422);
  });

  it('opens a risk alert for large transfers (decision support)', async () => {
    const a = await pool.query('SELECT * FROM risk_alerts');
    expect(a.rowCount).toBeGreaterThan(0);
    const analyst = await login('analyst@demo.fincore.test');
    const list = await api().get('/v1/ops/risk/alerts').set(bearer(analyst.accessToken));
    expect(list.body.data[0].disclaimer).toMatch(/not proof of fraud/);
  });
});
