import { Router } from 'express';
import { z } from 'zod';
import { requirePermission, requireReauth } from '../middleware/auth.js';
import { asyncH, idParam, ok, parse } from '../lib/http.js';
import { AppError } from '../lib/errors.js';
import { pool } from '../db/pool.js';
import { queueDepth } from '../lib/queue.js';
import { checkInvariants } from '../modules/ledger/ledger.service.js';
import { verifyAuditChain } from '../modules/audit/audit.service.js';
import { listAlerts, reviewAlert } from '../modules/risk/risk.service.js';
import { getRun, listRuns, runReconciliation } from '../modules/reconciliation/reconciliation.service.js';
import { requeueFailedJob } from '../modules/ops/failedJobs.js';
import { changeRole } from '../modules/auth/auth.service.js';
import { analytics } from '../lib/analyticsClient.js';
import { audit } from '../modules/audit/audit.service.js';

/** Operations / finance / platform admin endpoints. Every route is permission-gated. */
export const ops = Router();

ops.get('/ledger/invariants', requirePermission('ledger:inspect'), asyncH(async (req, res) => ok(res, await checkInvariants(pool, req.auth!.tenantId))));

ops.get('/risk/alerts', requirePermission('risk:read'), asyncH(async (req, res) => {
  const q = parse(z.object({ status: z.enum(['open', 'acknowledged', 'dismissed', 'escalated']).optional() }), req.query);
  ok(res, await listAlerts(req.auth!.tenantId, q.status));
}));

ops.post('/risk/alerts/:id/review', requirePermission('risk:review'), asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(z.object({ status: z.enum(['acknowledged', 'dismissed', 'escalated']), note: z.string().trim().min(3).max(500) }), req.body);
  ok(res, await reviewAlert(req.auth!, id, body.status, body.note));
}));

ops.get('/risk/report', requirePermission('risk:read'), asyncH(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT t.amount::text AS amount, t.created_at, s.customer_id::text AS customer_id, t.status::text AS status
       FROM transfers t JOIN wallets s ON s.id = t.source_wallet_id WHERE t.tenant_id = $1 AND t.created_at > now() - interval '30 days' LIMIT 5000`,
    [req.auth!.tenantId],
  );
  ok(res, await analytics().post('/v1/risk/report', { transfers: rows }, { requestId: res.locals.requestId }));
}));

ops.post('/reconciliation/runs', requirePermission('recon:run'), asyncH(async (req, res) => {
  const body = parse(z.object({ periodStart: z.coerce.date(), periodEnd: z.coerce.date() }).refine((b) => b.periodEnd > b.periodStart, 'periodEnd must be after periodStart'), req.body);
  ok(res, await runReconciliation(req.auth!, body.periodStart, body.periodEnd, res.locals.requestId), 201);
}));
ops.get('/reconciliation/runs', requirePermission('recon:run'), asyncH(async (req, res) => ok(res, await listRuns(req.auth!.tenantId))));
ops.get('/reconciliation/runs/:id', requirePermission('recon:run'), asyncH(async (req, res) => ok(res, await getRun(req.auth!.tenantId, parse(idParam, req.params).id))));

ops.get('/settlements', requirePermission('settlement:import'), asyncH(async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM settlements WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50', [req.auth!.tenantId]);
  ok(res, rows);
}));

ops.get('/provider-events', requirePermission('ledger:inspect'), asyncH(async (req, res) => {
  const { rows } = await pool.query('SELECT id, provider, provider_event_id, type, status, attempts, last_error, received_at, processed_at FROM provider_events ORDER BY received_at DESC LIMIT 100');
  ok(res, rows);
}));

ops.get('/audit', requirePermission('audit:read'), asyncH(async (req, res) => {
  const q = parse(z.object({ resourceType: z.string().max(40).optional(), resourceId: z.string().max(64).optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }), req.query);
  const { rows } = await pool.query(
    `SELECT id, actor_id, actor_role, action, resource_type, resource_id, request_id, metadata, created_at FROM audit_log
      WHERE tenant_id = $1 AND ($2::text IS NULL OR resource_type = $2) AND ($3::text IS NULL OR resource_id = $3) ORDER BY id DESC LIMIT $4`,
    [req.auth!.tenantId, q.resourceType ?? null, q.resourceId ?? null, q.limit],
  );
  ok(res, rows);
}));
ops.get('/audit/verify', requirePermission('audit:read'), asyncH(async (_req, res) => ok(res, await verifyAuditChain(pool))));

ops.get('/jobs/failed', requirePermission('jobs:recover'), asyncH(async (_req, res) => {
  const { rows } = await pool.query(`SELECT * FROM failed_jobs WHERE status = 'dead' ORDER BY failed_at DESC LIMIT 100`);
  ok(res, { failed: rows, queue: await queueDepth().catch(() => null) });
}));
ops.post('/jobs/failed/:id/requeue', requirePermission('jobs:recover'), asyncH(async (req, res) => {
  const id = parse(z.object({ id: z.coerce.number().int().positive() }), req.params).id;
  try {
    const r = await requeueFailedJob(String(id));
    await audit(pool, { tenantId: req.auth!.tenantId, actorId: req.auth!.userId, actorRole: req.auth!.role, action: 'job.requeued', resourceType: 'failed_job', resourceId: String(id) });
    ok(res, r);
  } catch (e: any) {
    if (e?.notFound) throw new AppError('NOT_FOUND', 'Failed job not found');
    throw e;
  }
}));

ops.patch('/users/:id/role', requirePermission('admin:users'), requireReauth, asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(z.object({ role: z.enum(['customer', 'support_agent', 'operations_analyst', 'finance_admin', 'platform_admin']) }), req.body);
  ok(res, await changeRole(req.auth!.userId, req.auth!.tenantId, id, body.role, { requestId: res.locals.requestId }));
}));

// ---- AI operations: feature flags (kill switch) and AI metrics
ops.get('/ai/flags', requirePermission('ai:metrics'), asyncH(async (_req, res) => ok(res, (await pool.query('SELECT * FROM ai.feature_flags ORDER BY key')).rows)));
ops.put('/ai/flags/:key', requirePermission('admin:flags'), asyncH(async (req, res) => {
  const { key } = parse(z.object({ key: z.enum(['ai.assistant', 'ai.agent', 'ai.retrieval']) }), req.params);
  const body = parse(z.object({ enabled: z.boolean() }), req.body);
  const r = await pool.query('UPDATE ai.feature_flags SET enabled = $2, updated_by = $3, updated_at = now() WHERE key = $1 RETURNING *', [key, body.enabled, req.auth!.userId]);
  await audit(pool, { tenantId: req.auth!.tenantId, actorId: req.auth!.userId, actorRole: req.auth!.role, action: 'ai.flag_changed', resourceType: 'feature_flag', resourceId: key, metadata: { enabled: body.enabled } });
  ok(res, r.rows[0]);
}));
ops.get('/ai/metrics', requirePermission('ai:metrics'), asyncH(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT outcome, count(*)::int AS n, COALESCE(avg(latency_ms),0)::int AS avg_latency_ms,
            COALESCE(percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms),0)::int AS p95_latency_ms,
            sum(input_tokens)::int AS input_tokens, sum(output_tokens)::int AS output_tokens, sum(cost_usd)::text AS cost_usd
       FROM ai.llm_requests WHERE created_at > now() - interval '24 hours' GROUP BY outcome`,
  );
  const fb = await pool.query(`SELECT rating, count(*)::int AS n FROM ai.feedback WHERE created_at > now() - interval '7 days' GROUP BY rating`);
  ok(res, { last24h: rows, feedback7d: fb.rows });
}));
