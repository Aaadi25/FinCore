import { beforeAll, describe, expect, it } from 'vitest';
import { api, bearer, login, reauth, resetDb } from '../helpers/harness.js';

let seed: Awaited<ReturnType<typeof resetDb>>;
beforeAll(async () => {
  seed = await resetDb();
});

describe('Assessment 04 — identity & authorization', () => {
  it('registers a customer with a wallet and never stores plaintext password', async () => {
    const r = await api().post('/v1/auth/register').send({ email: 'New.User@demo.fincore.test', password: 'a-very-long-password', fullName: 'New User' });
    expect(r.status).toBe(201);
    expect(r.body.data.walletId).toBeTruthy();
    const { pool } = await import('../../src/db/pool.js');
    const u = await pool.query(`SELECT password_hash FROM users WHERE email = 'new.user@demo.fincore.test'`);
    expect(u.rows[0].password_hash).toMatch(/^\$2[aby]\$/);
    expect(u.rows[0].password_hash).not.toContain('a-very-long-password');
  });

  it('rejects weak password and malformed email with field details', async () => {
    const r = await api().post('/v1/auth/register').send({ email: 'nope', password: 'short', fullName: '' });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('VALIDATION_FAILED');
    expect(r.body.error.details.map((d: any) => d.path)).toEqual(expect.arrayContaining(['email', 'password', 'fullName']));
    expect(JSON.stringify(r.body)).not.toMatch(/stack|at .*\.ts/);
  });

  it('requires MFA, rejects wrong OTP, issues tokens on correct OTP', async () => {
    const s = await api().post('/v1/auth/login').send({ email: 'alice@demo.fincore.test', password: 'FinCore-Demo-2026!' });
    expect(s.body.data.mfaRequired).toBe(true);
    const bad = await api().post('/v1/auth/mfa/verify').send({ mfaToken: s.body.data.mfaToken, code: s.body.data.devOtp === '000000' ? '111111' : '000000' });
    expect(bad.status).toBe(401);
    expect(bad.body.error.code).toBe('MFA_INVALID');
    const good = await api().post('/v1/auth/mfa/verify').send({ mfaToken: s.body.data.mfaToken, code: s.body.data.devOtp });
    expect(good.status).toBe(200);
    expect(good.body.data.accessToken).toBeTruthy();
    // OTP is single use
    const again = await api().post('/v1/auth/mfa/verify').send({ mfaToken: s.body.data.mfaToken, code: s.body.data.devOtp });
    expect(again.status).toBe(401);
  });

  it('uses the same error for unknown user and wrong password (no enumeration)', async () => {
    const a = await api().post('/v1/auth/login').send({ email: 'ghost@demo.fincore.test', password: 'whatever-123' });
    const b = await api().post('/v1/auth/login').send({ email: 'bob@demo.fincore.test', password: 'wrong-password-1' });
    expect(a.status).toBe(401);
    expect(b.status).toBe(401);
    expect(a.body.error).toEqual(b.body.error);
  });

  it('locks the account after 5 failed attempts', async () => {
    await api().post('/v1/auth/register').send({ email: 'lock@demo.fincore.test', password: 'correct-horse-battery', fullName: 'Lock Me' });
    for (let i = 0; i < 5; i++) await api().post('/v1/auth/login').send({ email: 'lock@demo.fincore.test', password: 'wrong-wrong-wrong' });
    const r = await api().post('/v1/auth/login').send({ email: 'lock@demo.fincore.test', password: 'correct-horse-battery' });
    expect(r.status).toBe(423);
    expect(r.body.error.code).toBe('ACCOUNT_LOCKED');
  });

  it('rotates refresh tokens and revokes the family on reuse', async () => {
    const t = await login('bob@demo.fincore.test');
    const r1 = await api().post('/v1/auth/refresh').send({ refreshToken: t.refreshToken });
    expect(r1.status).toBe(200);
    const reuse = await api().post('/v1/auth/refresh').send({ refreshToken: t.refreshToken });
    expect(reuse.status).toBe(401);
    // the rotated (new) token is now revoked too
    const r2 = await api().post('/v1/auth/refresh').send({ refreshToken: r1.body.data.refreshToken });
    expect(r2.status).toBe(401);
  });

  it('logout-all invalidates existing access tokens immediately', async () => {
    const t = await login('bob@demo.fincore.test');
    expect((await api().get('/v1/me').set(bearer(t.accessToken))).status).toBe(200);
    await api().post('/v1/auth/logout-all').set(bearer(t.accessToken));
    const r = await api().get('/v1/me').set(bearer(t.accessToken));
    expect(r.status).toBe(401);
  });

  it('enforces RBAC: customers cannot reach operations endpoints', async () => {
    const t = await login('alice@demo.fincore.test');
    for (const path of ['/v1/ops/ledger/invariants', '/v1/ops/risk/alerts', '/v1/ops/audit', '/v1/customers']) {
      const r = await api().get(path).set(bearer(t.accessToken));
      expect(r.status, path).toBe(403);
    }
    const analyst = await login('analyst@demo.fincore.test');
    expect((await api().get('/v1/ops/ledger/invariants').set(bearer(analyst.accessToken))).status).toBe(200);
    expect((await api().get('/v1/ops/audit').set(bearer(analyst.accessToken))).status).toBe(403);
  });

  it('enforces resource-level and tenant isolation on wallets', async () => {
    const alice = await login('alice@demo.fincore.test');
    const eve = await login('eve@other.fincore.test');
    const bobWallet = seed.ids['bob@demo.fincore.test'].walletId;
    expect((await api().get(`/v1/wallets/${bobWallet}`).set(bearer(alice.accessToken))).status).toBe(404);
    expect((await api().get(`/v1/wallets/${bobWallet}`).set(bearer(eve.accessToken))).status).toBe(404);
    const support = await login('support@demo.fincore.test');
    expect((await api().get(`/v1/wallets/${bobWallet}`).set(bearer(support.accessToken))).status).toBe(200);
  });

  it('requires step-up re-authentication for adding a beneficiary', async () => {
    const t = await login('bob@demo.fincore.test');
    const body = { recipientEmail: 'alice@demo.fincore.test', currency: 'USD', displayName: 'Alice' };
    const no = await api().post('/v1/beneficiaries').set(bearer(t.accessToken)).send(body);
    expect(no.status).toBe(403);
    expect(no.body.error.code).toBe('REAUTH_REQUIRED');
    const rt = await reauth(t.accessToken);
    const yes = await api().post('/v1/beneficiaries').set(bearer(t.accessToken)).set('x-reauth-token', rt).send(body);
    expect(yes.status).toBe(201);
    expect(yes.body.data.maskedRecipient).toBe('a***@demo.fincore.test');
  });

  it('rejects tampered and missing tokens', async () => {
    const t = await login('alice@demo.fincore.test');
    const tampered = t.accessToken.slice(0, -3) + 'abc';
    expect((await api().get('/v1/me').set(bearer(tampered))).status).toBe(401);
    expect((await api().get('/v1/me')).status).toBe(401);
  });

  it('writes an audit trail with a verifiable hash chain', async () => {
    const admin = await login('admin@demo.fincore.test');
    const r = await api().get('/v1/ops/audit/verify').set(bearer(admin.accessToken));
    expect(r.status).toBe(200);
    expect(r.body.data.ok).toBe(true);
    expect(r.body.data.checked).toBeGreaterThan(5);
  });
});
