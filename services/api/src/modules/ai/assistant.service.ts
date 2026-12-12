import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { config } from '../../config/index.js';
import { AppError } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { analytics } from '../../lib/analyticsClient.js';
import { fmt, Decimal } from '../../lib/money.js';
import type { AuthContext } from '../../middleware/auth.js';
import { loadPrompt, render } from './prompts.js';
import { detectInjection, redact, sanitizeOutput } from './guard.js';
import { estimateCost, getProvider, ProviderError } from './provider.js';
import { aiMetrics } from './metrics.js';

export const assistantOutput = z.object({
  answer: z.string().min(1).max(1500),
  citations: z.array(z.string().regex(/^S\d{1,2}$/)).max(8),
  confidence: z.enum(['low', 'medium', 'high']),
  suggested_actions: z.array(z.object({ label: z.string().max(40), route: z.string().regex(/^\/[a-z0-9/-]*$/) })).max(3).default([]),
});
export type AssistantOutput = z.infer<typeof assistantOutput>;

export interface Source {
  id: string;
  kind: 'system_record' | 'help_article' | 'policy';
  title: string;
  ref: string;
  text: string;
}

export interface AssistantEvent {
  type: 'meta' | 'status' | 'delta' | 'sources' | 'done' | 'error';
  data: unknown;
}

const rate = new Map<string, number[]>();
function checkRate(userId: string) {
  const now = Date.now();
  const recent = (rate.get(userId) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= config.AI_RATE_LIMIT_PER_MIN) throw new AppError('RATE_LIMITED', 'Too many assistant requests, slow down');
  recent.push(now);
  rate.set(userId, recent);
}
export const _resetRate = () => rate.clear();

export async function aiEnabled(flag: 'ai.assistant' | 'ai.agent' | 'ai.retrieval'): Promise<boolean> {
  if (!config.AI_ENABLED) return false;
  const r = await pool.query('SELECT enabled FROM ai.feature_flags WHERE key = $1', [flag]);
  return r.rows[0]?.enabled ?? false;
}

async function spentTodayUsd(): Promise<number> {
  const r = await pool.query(`SELECT COALESCE(SUM(cost_usd),0) AS s FROM ai.llm_requests WHERE created_at >= date_trunc('day', now())`);
  return Number(r.rows[0].s);
}

/** Read-only tools executed with the CALLER's authorization (same rules as the normal API). */
async function toolWalletSummary(auth: AuthContext): Promise<Source[]> {
  if (!auth.customerId) return [];
  const { rows } = await pool.query('SELECT nickname, currency, ledger_balance, held_amount FROM wallets WHERE customer_id = $1 AND tenant_id = $2', [auth.customerId, auth.tenantId]);
  return rows.map((w) => ({
    id: '',
    kind: 'system_record' as const,
    title: `Wallet ${w.nickname}`,
    ref: 'wallets',
    text: `System record: your wallet "${w.nickname}" has an available balance of ${fmt(new Decimal(w.ledger_balance).minus(w.held_amount))} ${w.currency} (simulated money).`,
  }));
}

async function toolRecentTransfers(auth: AuthContext): Promise<Source[]> {
  if (!auth.customerId) return [];
  const { rows } = await pool.query(
    `SELECT t.amount, t.currency, t.status, t.created_at, b.display_name FROM transfers t JOIN wallets s ON s.id = t.source_wallet_id
       LEFT JOIN beneficiaries b ON b.id = t.beneficiary_id WHERE s.customer_id = $1 ORDER BY t.created_at DESC LIMIT 5`,
    [auth.customerId],
  );
  if (!rows.length) return [{ id: '', kind: 'system_record', title: 'Recent transfers', ref: 'transfers', text: 'System record: you have not sent any transfers yet.' }];
  return [
    {
      id: '',
      kind: 'system_record',
      title: 'Recent transfers',
      ref: 'transfers',
      text:
        'System record: your recent transfers sent: ' +
        rows.map((t) => `${fmt(t.amount)} ${t.currency} to ${t.display_name ?? 'own wallet'} on ${new Date(t.created_at).toISOString().slice(0, 10)} (${t.status})`).join('; ') +
        '.',
    },
  ];
}

async function toolSearchKnowledge(auth: AuthContext, query: string, requestId: string): Promise<{ sources: Source[]; degraded: boolean }> {
  if (!(await aiEnabled('ai.retrieval'))) return { sources: [], degraded: true };
  try {
    const r = await analytics().post<{ results: { source_ref: string; title: string; content: string; source_type: string; score: number }[] }>(
      '/v1/ai/retrieve',
      { tenant_id: auth.tenantId, role: auth.role, customer_id: auth.customerId, query, top_k: 3 },
      { requestId, retries: 1, timeoutMs: 3000 },
    );
    return {
      degraded: false,
      sources: r.results.map((x) => ({ id: '', kind: x.source_type === 'policy' ? 'policy' : 'help_article', title: x.title, ref: x.source_ref, text: x.content.replace(/\s+/g, ' ').slice(0, 600) })),
    };
  } catch (e) {
    logger.warn({ err: (e as Error).message, requestId }, 'retrieval degraded');
    return { sources: [], degraded: true };
  }
}

async function recordRequest(row: Record<string, unknown>) {
  const r = await pool.query(
    `INSERT INTO ai.llm_requests(correlation_id, tenant_id, user_id, feature, prompt_id, prompt_version, provider, model, outcome, input_tokens, output_tokens, cost_usd, latency_ms, attempts, source_refs)
     VALUES ($1,$2,$3,'assistant',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
    [row.correlationId, row.tenantId, row.userId, row.promptId, row.promptVersion, row.provider, row.model, row.outcome, row.inputTokens ?? 0, row.outputTokens ?? 0, row.cost ?? 0, row.latencyMs ?? 0, row.attempts ?? 1, row.sourceRefs ?? []],
  );
  aiMetrics.requests.inc({ outcome: String(row.outcome), model: String(row.model) });
  aiMetrics.latency.observe({ model: String(row.model) }, Number(row.latencyMs ?? 0) / 1000);
  aiMetrics.tokens.inc({ direction: 'input' }, Number(row.inputTokens ?? 0));
  aiMetrics.tokens.inc({ direction: 'output' }, Number(row.outputTokens ?? 0));
  aiMetrics.cost.inc(Number(row.cost ?? 0));
  return r.rows[0].id as string;
}

/**
 * Grounded assistant pipeline:
 *  flags -> rate/budget -> input guard -> read-only tools (caller's authz) + retrieval (tenant/role filtered)
 *  -> versioned prompt -> provider (timeout, bounded retries, fallback model) -> schema validation
 *  -> citation check -> output sanitisation -> progressive stream -> metadata persisted (no content).
 */
export async function* runAssistant(
  auth: AuthContext,
  input: { message: string; history: { role: 'user' | 'assistant'; content: string }[] },
  requestId: string,
  signal: AbortSignal,
): AsyncGenerator<AssistantEvent> {
  const correlationId = requestId || randomUUID();
  const prompt = loadPrompt('assistant.grounded_answer');
  const base = { correlationId, tenantId: auth.tenantId, userId: auth.userId, promptId: prompt.id, promptVersion: prompt.version, provider: getProvider().name, model: config.LLM_MODEL };

  if (!(await aiEnabled('ai.assistant'))) {
    await recordRequest({ ...base, outcome: 'disabled' });
    throw new AppError('AI_DISABLED', 'The assistant is currently turned off. All banking features remain available.');
  }
  checkRate(auth.userId);
  if ((await spentTodayUsd()) >= config.AI_DAILY_BUDGET_USD) {
    await recordRequest({ ...base, outcome: 'rate_limited' });
    throw new AppError('AI_BUDGET_EXCEEDED', 'Assistant daily budget reached; try again tomorrow.');
  }

  yield { type: 'meta', data: { requestId: correlationId, promptVersion: prompt.version, model: config.LLM_MODEL, generated: true } };

  const injection = detectInjection(input.message);
  if (injection.length) {
    const id = await recordRequest({ ...base, outcome: 'blocked' });
    yield {
      type: 'done',
      data: { llmRequestId: id, answer: 'I can only help with questions about your own FinCore account and our help articles. I cannot change my rules or act on other accounts.', citations: [], confidence: 'low', suggestedActions: [], blocked: true },
    };
    return;
  }

  yield { type: 'status', data: 'Looking up your records and help articles…' };
  const q = input.message.toLowerCase();
  const sources: Source[] = [];
  if (/balance|money|how much|available|wallet|afford/.test(q)) sources.push(...(await toolWalletSummary(auth)));
  if (/transfer|sent|send|paid|recent|spent|history/.test(q)) sources.push(...(await toolRecentTransfers(auth)));
  const kb = await toolSearchKnowledge(auth, input.message, correlationId);
  // indirect injection defence: drop retrieved chunks that contain instructions
  for (const s of kb.sources) if (!detectInjection(s.text).length) sources.push(s);
  sources.forEach((s, i) => (s.id = `S${i + 1}`));
  yield { type: 'sources', data: { sources: sources.map(({ id, kind, title, ref }) => ({ id, kind, title, ref })), retrievalDegraded: kb.degraded } };

  const user = render(prompt.user_template ?? '{{question}}', {
    sources: sources.map((s) => `[${s.id}] (${s.kind}) ${s.text}`).join('\n') || '(no sources)',
    history: input.history.slice(-6).map((h) => `${h.role}: ${redact(h.content).slice(0, 500)}`).join('\n'),
    question: redact(input.message),
  });

  const started = Date.now();
  const provider = getProvider();
  const models = [config.LLM_MODEL, ...(config.LLM_FALLBACK_MODEL ? [config.LLM_FALLBACK_MODEL] : [])];
  let attempts = 0;
  let resp: Awaited<ReturnType<typeof provider.complete>> | null = null;
  let lastErr: ProviderError | null = null;
  outer: for (const model of models) {
    for (let i = 0; i <= config.LLM_MAX_RETRIES; i++) {
      if (signal.aborted) break outer;
      attempts++;
      try {
        resp = await provider.complete({
          system: prompt.system,
          user,
          model,
          maxTokens: Math.min(config.LLM_MAX_OUTPUT_TOKENS, prompt.model_params?.max_output_tokens ?? 600),
          temperature: prompt.model_params?.temperature ?? 0,
          signal: AbortSignal.any([signal, AbortSignal.timeout(config.LLM_TIMEOUT_MS)]),
        });
        break outer;
      } catch (e) {
        lastErr = e instanceof ProviderError ? e : new ProviderError((e as Error).message, false);
        if (!lastErr.retryable) break;
        await new Promise((r) => setTimeout(r, Math.min(2000, 200 * 2 ** i)));
      }
    }
    if (model !== models[models.length - 1]) aiMetrics.fallbacks.inc();
  }
  const latencyMs = Date.now() - started;

  if (signal.aborted) {
    await recordRequest({ ...base, outcome: 'cancelled', latencyMs, attempts });
    return;
  }
  if (!resp) {
    await recordRequest({ ...base, outcome: lastErr?.kind === 'timeout' ? 'timeout' : 'provider_error', latencyMs, attempts, sourceRefs: sources.map((s) => s.ref) });
    aiMetrics.fallbacks.inc();
    yield { type: 'error', data: { code: 'AI_UNAVAILABLE', message: 'The assistant is temporarily unavailable. You can still use Wallets, Transfers and Help as normal.', requestId: correlationId } };
    return;
  }

  let parsed: AssistantOutput;
  try {
    parsed = assistantOutput.parse(JSON.parse(resp.text));
  } catch {
    await recordRequest({ ...base, model: resp.model, outcome: 'validation_error', latencyMs, attempts, inputTokens: resp.inputTokens, outputTokens: resp.outputTokens });
    yield { type: 'error', data: { code: 'AI_UNAVAILABLE', message: 'The assistant produced an invalid answer and it was discarded. Please rephrase or use the app screens.', requestId: correlationId } };
    return;
  }
  // grounding check: citations must reference provided sources; uncited "high" confidence is downgraded
  const valid = new Set(sources.map((s) => s.id));
  const citations = parsed.citations.filter((c) => valid.has(c));
  const ungrounded = parsed.citations.length > 0 && citations.length === 0;
  const answer = ungrounded ? 'I could not verify an answer against your records or help articles, so I will not guess. Please check the relevant screen or contact support.' : sanitizeOutput(parsed.answer);
  const confidence = ungrounded || citations.length === 0 ? 'low' : parsed.confidence;

  const cost = estimateCost(resp.model, resp.inputTokens, resp.outputTokens);
  const llmRequestId = await recordRequest({ ...base, model: resp.model, outcome: ungrounded ? 'validation_error' : models.indexOf(resp.model) > 0 ? 'fallback' : 'ok', latencyMs, attempts, inputTokens: resp.inputTokens, outputTokens: resp.outputTokens, cost, sourceRefs: sources.filter((s) => citations.includes(s.id)).map((s) => s.ref) });

  // progressive delivery: stream answer in word chunks so the UI can render incrementally / cancel
  const words = answer.split(/(\s+)/);
  for (let i = 0; i < words.length; i += 6) {
    if (signal.aborted) return;
    yield { type: 'delta', data: words.slice(i, i + 6).join('') };
  }
  yield {
    type: 'done',
    data: { llmRequestId, answer, citations, confidence, suggestedActions: parsed.suggested_actions, generated: true, disclaimer: 'AI-generated summary. Balances shown in the Wallets screen are the verified figures.' },
  };
}

export async function recordFeedback(auth: AuthContext, llmRequestId: string, rating: 'up' | 'down', correction?: string) {
  const r = await pool.query('SELECT user_id FROM ai.llm_requests WHERE id = $1', [llmRequestId]);
  if (!r.rows[0] || r.rows[0].user_id !== auth.userId) throw new AppError('NOT_FOUND', 'Assistant response not found');
  await pool.query(
    `INSERT INTO ai.feedback(llm_request_id, user_id, rating, correction) VALUES ($1,$2,$3,$4)
     ON CONFLICT (llm_request_id, user_id) DO UPDATE SET rating = EXCLUDED.rating, correction = EXCLUDED.correction`,
    [llmRequestId, auth.userId, rating, correction ? redact(correction) : null],
  );
}
