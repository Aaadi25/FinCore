import { Router, type RequestHandler } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from '../config/index.js';
import { asyncH, idParam, ok, parse } from '../lib/http.js';
import { AppError } from '../lib/errors.js';
import { disputeContext, executeApprovedAction } from '../modules/ai/agent.service.js';

/**
 * Service-to-service API used only by the analytics/agent service on the private network.
 * Not routed through the public reverse proxy (see deploy/Caddyfile), and token-protected.
 */
const internalAuth: RequestHandler = (req, _res, next) => {
  const h = req.header('authorization') ?? '';
  const given = Buffer.from(h.replace(/^Bearer /, ''));
  const expected = Buffer.from(config.INTERNAL_SERVICE_TOKEN);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return next(new AppError('UNAUTHENTICATED', 'Invalid service token'));
  next();
};

export const internal = Router();
internal.use(internalAuth);

internal.get('/disputes/:id/context', asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const { tenant_id } = parse(z.object({ tenant_id: z.uuid() }), req.query);
  ok(res, await disputeContext(tenant_id, id));
}));

internal.post('/agent-actions/execute', asyncH(async (req, res) => {
  const body = parse(z.object({
    tenant_id: z.uuid(),
    approval_id: z.uuid(),
    run_id: z.uuid(),
    approver_user_id: z.uuid(),
    idempotency_key: z.string().regex(/^[A-Za-z0-9_:.-]{8,100}$/),
    action: z.object({ type: z.literal('reverse_transfer'), dispute_id: z.uuid(), transfer_id: z.uuid(), reason: z.string().max(300) }),
  }), req.body);
  ok(res, await executeApprovedAction({ tenantId: body.tenant_id, approvalId: body.approval_id, runId: body.run_id, approverUserId: body.approver_user_id, idempotencyKey: body.idempotency_key, action: body.action }));
}));
