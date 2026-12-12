import request from 'supertest';
import pg from 'pg';
import { createApp } from '../../src/app.js';
import { migrate } from '../../src/db/migrate.js';
import { seedBase, DEMO_PASSWORD } from '../../scripts/seedData.js';
import { setAnalyticsClient, type AnalyticsClient } from '../../src/lib/analyticsClient.js';
import { signPayload, simulateCheckout } from '../../src/modules/payments/simpay.js';
import { ingestWebhook } from '../../src/modules/payments/payments.service.js';

export const app = createApp();
export const api = () => request(app);

export async function resetDb() {
  const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  await c.query('DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS ai CASCADE; DROP SCHEMA IF EXISTS simpay CASCADE; CREATE SCHEMA public;');
  await c.end();
  await migrate(process.env.DATABASE_URL);
  const c2 = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await c2.connect();
  const seeded = await seedBase(c2, 4);
  await c2.end();
  return seeded;
}

export async function login(email: string, password = DEMO_PASSWORD) {
  const s = await api().post('/v1/auth/login').send({ email, password });
  if (s.status !== 200) throw new Error(`login step1 failed ${s.status} ${JSON.stringify(s.body)}`);
  const v = await api().post('/v1/auth/mfa/verify').send({ mfaToken: s.body.data.mfaToken, code: s.body.data.devOtp });
  if (v.status !== 200) throw new Error(`login step2 failed ${v.status} ${JSON.stringify(v.body)}`);
  return v.body.data as { accessToken: string; refreshToken: string; user: any };
}

export async function reauth(token: string, password = DEMO_PASSWORD) {
  const s = await api().post('/v1/auth/reauth').set('authorization', `Bearer ${token}`).send({ password });
  const v = await api().post('/v1/auth/reauth/verify').set('authorization', `Bearer ${token}`).send({ challengeId: s.body.data.challengeId, code: s.body.data.devOtp });
  return v.body.data.reauthToken as string;
}

/** Fund a wallet through the real top-up path (intent -> provider -> signed webhook -> ledger). */
export async function topUp(token: string, walletId: string, amount: string) {
  const pi = await api().post('/v1/payment-intents').set('authorization', `Bearer ${token}`).set('idempotency-key', `topup-${walletId}-${amount}-${Math.random().toString(36).slice(2)}`).send({ walletId, amount });
  if (pi.status !== 201) throw new Error(JSON.stringify(pi.body));
  const ev = await simulateCheckout(pi.body.data.providerPaymentId, 'succeeded');
  const raw = JSON.stringify(ev);
  await ingestWebhook(raw, signPayload(raw));
  return { intent: pi.body.data, event: ev, raw };
}

export const bearer = (t: string) => ({ authorization: `Bearer ${t}` });

/** Deterministic in-process fake of the Python service for Node tests (contract mirrors FastAPI). */
export function fakeAnalytics(overrides: Partial<Record<string, (body: any) => any>> = {}): AnalyticsClient {
  return {
    async post(path: string, body: any) {
      if (overrides[path]) return overrides[path]!(body);
      if (path === '/v1/risk/score') {
        const amt = Number(body.transfer.amount);
        const flags = [];
        if (amt >= 900) flags.push('LARGE_AMOUNT');
        if (body.history.length >= 5) flags.push('HIGH_VELOCITY_1H');
        return { score: flags.length ? String(40 + flags.length * 25) : '5', flags, model_version: 'rules-v1', disclaimer: 'decision support' };
      }
      if (path === '/v1/ai/retrieve') return { results: [{ source_ref: 'help/transfer-fees', title: 'Transfer fees', content: 'Transfer fees are 0.25 plus 0.5 percent of the amount, rounded half-even to the cent.', source_type: 'help_article', score: 0.9 }] };
      if (path === '/v1/calc/reconcile') {
        const items: any[] = [];
        for (const p of body.provider_records) {
          const i = body.internal_records.find((x: any) => x.provider_ref === p.provider_ref);
          if (!i) items.push({ category: 'missing_internal', provider_ref: p.provider_ref, internal_ref: null, internal_amount: null, provider_amount: p.amount, detail: '' });
          else if (Number(i.amount) !== Number(p.amount)) items.push({ category: 'amount_mismatch', provider_ref: p.provider_ref, internal_ref: i.internal_ref, internal_amount: i.amount, provider_amount: p.amount, detail: '' });
          else items.push({ category: 'matched', provider_ref: p.provider_ref, internal_ref: i.internal_ref, internal_amount: i.amount, provider_amount: p.amount, detail: '' });
        }
        for (const s of body.settlements) if (s.status === 'failed') items.push({ category: 'failed_settlement', provider_ref: s.provider_settlement_id, internal_ref: null, internal_amount: null, provider_amount: s.gross_amount, detail: '' });
        return { items, summary: { total: items.length } };
      }
      throw new Error(`fakeAnalytics: unhandled ${path}`);
    },
    async get() {
      throw new Error('not implemented');
    },
  };
}

export function useFakeAnalytics(overrides?: Parameters<typeof fakeAnalytics>[0]) {
  setAnalyticsClient(fakeAnalytics(overrides));
}
