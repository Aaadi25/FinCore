/**
 * Incident simulation (Assessments 13 & 14). Runs fully in-process against a DISPOSABLE database
 * (default: fincore_test) and replays two incidents so the runbooks in docs/incidents/ can be
 * rehearsed and their detection signals checked:
 *
 *   INC-2026-001  Provider webhook retry storm + failed settlement  (payments)
 *   AI-INC-2026-001  LLM provider outage, then hallucinated citations  (AI)
 *
 * Usage:  npm run incident:sim            (uses postgres://fincore:fincore@localhost:5432/fincore_test)
 *         $env:DATABASE_URL="..."; npm run incident:sim
 * The database is RESET. The script refuses to run unless the database name ends in _test or _sim.
 */
import '../tests/setup-env.js';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { api, bearer, login, reauth, resetDb, useFakeAnalytics } from '../tests/helpers/harness.js';
import { pool } from '../src/db/pool.js';
import { signPayload, simulateCheckout } from '../src/modules/payments/simpay.js';
import { checkInvariants } from '../src/modules/ledger/ledger.service.js';
import { MockProvider, setProvider } from '../src/modules/ai/provider.js';

const dbName = new URL(process.env.DATABASE_URL!).pathname.slice(1);
if (!/_(test|sim)$/.test(dbName)) {
  console.error(`Refusing to reset database "${dbName}". Use a database whose name ends in _test or _sim.`);
  process.exit(2);
}

type Step = { t: string; incident: string; step: string; observed: unknown; expected: string; pass: boolean };
const timeline: Step[] = [];
const record = (incident: string, step: string, observed: unknown, expected: string, pass: boolean) => {
  timeline.push({ t: new Date().toISOString(), incident, step, observed, expected, pass });
  console.log(`${pass ? 'PASS' : 'FAIL'}  [${incident}] ${step}  -> ${JSON.stringify(observed)}`);
};
const balance = async (walletId: string) => (await pool.query('SELECT ledger_balance FROM wallets WHERE id = $1', [walletId])).rows[0].ledger_balance as string;

async function main() {
  const seed = await resetDb();
  useFakeAnalytics();
  const alice = await login('alice@demo.fincore.test');
  const analyst = await login('analyst@demo.fincore.test');
  const admin = await login('admin@demo.fincore.test');
  const aw = seed.ids['alice@demo.fincore.test'].walletId!;

  // ---------------------------------------------------------------- INC-2026-001
  const INC = 'INC-2026-001';
  const pi = await api().post('/v1/payment-intents').set(bearer(alice.accessToken)).set('idempotency-key', 'sim-topup-1').send({ walletId: aw, amount: '250.00' });
  const ev = await simulateCheckout(pi.body.data.providerPaymentId, 'succeeded');
  const raw = JSON.stringify(ev);
  // provider retries the same event 20x concurrently (e.g. our 200 was slow during a DB failover)
  const storm = await Promise.all(Array.from({ length: 20 }, () =>
    api().post('/v1/webhooks/simpay').set('content-type', 'application/json').set('simpay-signature', signPayload(raw)).send(raw)));
  const accepted = storm.filter((r) => r.status === 200).length;
  record(INC, 'webhook storm: 20 deliveries of one event', { accepted, balance: await balance(aw) }, 'all 200, credited exactly once (250.0000)', accepted === 20 && (await balance(aw)) === '250.0000');
  const dup = (await pool.query('SELECT count(*)::int AS n FROM provider_events WHERE provider_event_id = $1', [ev.id])).rows[0].n;
  record(INC, 'provider_events rows for that event id', dup, '1 (dedupe on provider_event_id)', dup === 1);

  // a forged / replayed-old delivery is rejected
  const old = signPayload(raw, process.env.WEBHOOK_SECRET_SIMPAY, Math.floor(Date.now() / 1000) - 3600);
  const stale = await api().post('/v1/webhooks/simpay').set('content-type', 'application/json').set('simpay-signature', old).send(raw);
  record(INC, 'replayed delivery with 1h-old signature', stale.status, '400 WEBHOOK_SIGNATURE_INVALID', stale.status === 400);

  // settlement fails at the bank, reconciliation must surface it
  await api().post('/v1/sandbox/settlements').set(bearer(analyst.accessToken)).send({ outcome: 'failed' });
  const now = new Date();
  const run = await api().post('/v1/ops/reconciliation/runs').set(bearer(analyst.accessToken))
    .send({ periodStart: new Date(now.getTime() - 864e5).toISOString(), periodEnd: new Date(now.getTime() + 864e5).toISOString() });
  const runBody = run.body.data ?? {};
  const failedBreaks = JSON.stringify(runBody).includes('failed_settlement');
  record(INC, 'reconciliation after failed settlement', { status: run.status, failedSettlementDetected: failedBreaks }, 'run created and failed_settlement break reported', run.status === 201 && failedBreaks);

  // an operator / buggy job tries to post an unbalanced journal directly in SQL: the DB must refuse at COMMIT
  let unbalancedRejected = false;
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const acct = (await c.query('SELECT id, tenant_id FROM ledger_accounts WHERE wallet_id = $1', [aw])).rows[0];
    const j = await c.query(`INSERT INTO journal_transactions(tenant_id, kind, description, reference_type, reference_id) VALUES ($1,'adjustment','sim: unbalanced attempt','adjustment',gen_random_uuid()) RETURNING id`, [acct.tenant_id]);
    await c.query(`INSERT INTO ledger_entries(journal_id, account_id, direction, amount, currency) VALUES ($1,$2,'C',999.00,'USD')`, [j.rows[0].id, acct.id]);
    await c.query('COMMIT');
  } catch (e) {
    unbalancedRejected = /UNBALANCED_JOURNAL/.test((e as Error).message);
    await c.query('ROLLBACK').catch(() => {});
  } finally {
    c.release();
  }
  record(INC, 'direct SQL attempt to post a one-sided 999.00 credit', { rejected: unbalancedRejected, balance: await balance(aw) }, 'COMMIT refused (UNBALANCED_JOURNAL), balance unchanged', unbalancedRejected && (await balance(aw)) === '250.0000');

  // suspicious activity: rapid burst of transfers -> velocity rule raises a risk alert (decision support only)
  const rt = await reauth(alice.accessToken);
  const ben = await api().post('/v1/beneficiaries').set(bearer(alice.accessToken)).set('x-reauth-token', rt).send({ recipientEmail: 'bob@demo.fincore.test', currency: 'USD', displayName: 'Bob' });
  const lat: number[] = [];
  for (let i = 0; i < 6; i++) {
    const t0 = performance.now();
    await api().post('/v1/transfers').set(bearer(alice.accessToken)).set('idempotency-key', `sim-burst-${i}`).send({ sourceWalletId: aw, beneficiaryId: ben.body.data.id, amount: '20.00' });
    lat.push(Math.round(performance.now() - t0));
  }
  const alerts = await api().get('/v1/ops/risk/alerts').set(bearer(analyst.accessToken));
  const flagged = (alerts.body.data ?? []).filter((a: any) => (a.flags ?? []).includes('HIGH_VELOCITY_1H')).length;
  record(INC, 'burst of 6 transfers in seconds -> risk alerts', { alertsWithVelocityFlag: flagged }, '>= 1 HIGH_VELOCITY_1H alert for analyst review', flagged >= 1);
  const p95 = [...lat].sort((x, y) => x - y)[Math.ceil(lat.length * 0.95) - 1];
  record(INC, 'transfer latency during incident (in-process, ms)', { samples: lat, p95 }, 'p95 < 1000 ms (SLO for SlowTransfers alert is 1 s)', p95 < 1000);

  const inv = await checkInvariants(pool);
  record(INC, 'ledger invariants after incident', inv, 'all journals balanced, balances match entries', (inv as any).ok === true);

  // ---------------------------------------------------------------- AI-INC-2026-001
  const AI = 'AI-INC-2026-001';
  const ask = () => api().post('/v1/ai/assistant/chat').set(bearer(alice.accessToken)).send({ message: 'What fee will I pay on a 200.00 transfer?' });
  const mock = new MockProvider();
  setProvider(mock);

  mock.mode = 'error';
  const outage = await ask();
  record(AI, 'provider outage (primary + fallback fail)', { status: outage.status, hasErrorEvent: outage.text.includes('AI_UNAVAILABLE') }, 'graceful AI_UNAVAILABLE, no stack trace, banking unaffected', outage.text.includes('AI_UNAVAILABLE') && !outage.text.includes(' at '));
  const pay = await api().get('/v1/wallets').set(bearer(alice.accessToken));
  record(AI, 'core banking during AI outage', pay.status, '200 (AI is not on the money path)', pay.status === 200);

  mock.mode = 'hallucinate';
  const hall = await ask();
  const leaked = hall.text.includes('1,000,000.00');
  record(AI, 'model returns fabricated citation S99', { blockedFabrication: !leaked }, 'grounding check rejects the answer', !leaked);

  // containment: kill switch
  const off = await api().put('/v1/ops/ai/flags/ai.assistant').set(bearer(admin.accessToken)).send({ enabled: false });
  const disabled = await ask();
  record(AI, 'kill switch ai.assistant=false', { flag: off.status, chat: disabled.status, code: disabled.body?.error?.code }, '503 AI_DISABLED', disabled.body?.error?.code === 'AI_DISABLED');

  mock.mode = 'ok';
  await api().put('/v1/ops/ai/flags/ai.assistant').set(bearer(admin.accessToken)).send({ enabled: true });
  const recovered = await ask();
  record(AI, 'recovery after fix + flag on', { status: recovered.status, hasFinal: recovered.text.includes('event: done') }, '200 with grounded final answer', recovered.status === 200 && recovered.text.includes('event: done'));
  setProvider(null);

  const llm = (await pool.query(`SELECT outcome, count(*)::int AS n FROM ai.llm_requests GROUP BY outcome ORDER BY outcome`)).rows;
  record(AI, 'ai.llm_requests telemetry (metadata only)', llm, 'outage, rejection and success rows recorded', llm.length >= 2);

  // ensure the audit chain survived
  const audit = await api().get('/v1/ops/audit/verify').set(bearer(admin.accessToken));
  record('ALL', 'audit hash chain verify', audit.body.data, 'valid', audit.status === 200 && JSON.stringify(audit.body.data).includes('true'));

  const report = { generatedAt: new Date().toISOString(), database: dbName, passed: timeline.every((s) => s.pass), timeline };
  const out = fileURLToPath(new URL('../../../docs/incidents/sim-output/latest.json', import.meta.url));
  mkdirSync(fileURLToPath(new URL('../../../docs/incidents/sim-output/', import.meta.url)), { recursive: true });
  writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(`\n${report.passed ? 'ALL CHECKS PASSED' : 'SOME CHECKS FAILED'}  -> ${out}`);
  await pool.end();
  process.exit(report.passed ? 0 : 1);
}

main().catch(async (e) => {
  console.error(e);
  await pool.end().catch(() => {});
  process.exit(1);
});
