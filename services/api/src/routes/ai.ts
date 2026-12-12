import { Router } from 'express';
import { z } from 'zod';
import { requirePermission, requireReauth } from '../middleware/auth.js';
import { asyncH, idParam, ok, parse } from '../lib/http.js';
import { AppError } from '../lib/errors.js';
import { aiEnabled, recordFeedback, runAssistant } from '../modules/ai/assistant.service.js';
import { decideAgentRun, getAgentRun, startAgentRun } from '../modules/ai/agent.service.js';

export const ai = Router();

ai.get('/status', asyncH(async (_req, res) => ok(res, { assistant: await aiEnabled('ai.assistant'), agent: await aiEnabled('ai.agent'), retrieval: await aiEnabled('ai.retrieval') })));

/**
 * Server-Sent Events stream. Events: meta, status, sources, delta, done, error.
 * Client cancellation (closing the connection / AbortController) aborts the provider call.
 */
ai.post('/assistant/chat', requirePermission('ai:assistant'), asyncH(async (req, res) => {
  const body = parse(z.object({
    message: z.string().trim().min(1).max(1000),
    history: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.string().max(2000) })).max(12).default([]),
  }), req.body);
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  const iter = runAssistant(req.auth!, body, res.locals.requestId, controller.signal);
  // pull first event before committing to SSE so pre-flight errors (disabled, rate limit) return JSON
  const first = await iter.next();
  res.status(200);
  res.setHeader('content-type', 'text/event-stream; charset=utf-8');
  res.setHeader('cache-control', 'no-cache, no-transform');
  res.setHeader('x-accel-buffering', 'no');
  res.flushHeaders();
  const send = (e: { type: string; data: unknown }) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`);
  if (!first.done) send(first.value);
  try {
    for await (const e of iter) send(e);
  } catch (err) {
    send({ type: 'error', data: { code: err instanceof AppError ? err.code : 'AI_UNAVAILABLE', message: 'The assistant failed safely. Core banking features are unaffected.' } });
  }
  res.end();
}));

ai.post('/feedback', requirePermission('ai:assistant'), asyncH(async (req, res) => {
  const body = parse(z.object({ llmRequestId: z.uuid(), rating: z.enum(['up', 'down']), correction: z.string().trim().max(1000).optional() }), req.body);
  await recordFeedback(req.auth!, body.llmRequestId, body.rating, body.correction);
  ok(res, { recorded: true }, 201);
}));

ai.post('/agent/runs', requirePermission('ai:agent_run'), asyncH(async (req, res) => {
  const body = parse(z.object({ disputeId: z.uuid() }), req.body);
  ok(res, await startAgentRun(req.auth!, body.disputeId, res.locals.requestId), 201);
}));

ai.get('/agent/runs/:id', requirePermission('ai:agent_run'), asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  ok(res, await getAgentRun(req.auth!, id, res.locals.requestId));
}));

ai.post('/agent/runs/:id/decision', requirePermission('ai:agent_approve'), requireReauth, asyncH(async (req, res) => {
  const { id } = parse(idParam, req.params);
  const body = parse(z.object({ approvalId: z.uuid(), decision: z.enum(['approved', 'rejected']) }), req.body);
  ok(res, await decideAgentRun(req.auth!, id, body.approvalId, body.decision, res.locals.requestId));
}));
