# AI operations: observability, budgets, flags (Assessment 14 AI extension)

## Signals

| Signal | Where | Use |
|---|---|---|
| `x-request-id` correlation | api logs, analytics logs, `audit_log.request_id`, `ai.llm_requests.correlation_id`, `ai.tool_calls.correlation_id`, the SSE `meta` event, error bodies | Follow one question or agent run across services |
| `ai.llm_requests` | Postgres | One row per model call: feature, prompt id and version, provider, model, outcome, tokens, cost, latency, attempts, source refs. **No prompt or answer text.** |
| `ai.tool_calls`, `ai.agent_checkpoints` | Postgres | Every tool call (tool, kind, outcome, ms) and every agent state transition |
| `GET /v1/ops/ai/metrics` | api (`ai:metrics`) | 24 h per-outcome counts, avg and p95 latency, tokens, cost, and 7-day feedback. Shown in the Ops UI → AI tab. |
| Prometheus `/metrics` | api | `fincore_ai_requests_total{outcome,model}`, `fincore_ai_latency_seconds`, `fincore_ai_tokens_total`, `fincore_ai_cost_usd_total`, `fincore_ai_fallback_total`, `fincore_ai_tool_calls_total` |
| Prometheus `/metrics` | analytics | `fincore_agent_tool_calls_total`, request histograms |
| Alerts | `deploy/monitoring/alerts.yml` | `AIFallbackRateHigh` (>20% for 10 min), `AILatencyBudget` (p95 > 8 s), `AICostSpike` (> $1/h), `AgentToolFailures` |

Start Prometheus with the prod overlay: `docker compose -f docker-compose.yml -f docker-compose.prod.yml --profile monitoring up -d prometheus`.

## Budgets

| Budget | Value | Enforced by |
|---|---|---|
| Latency (mock, CI gate) | p95 ≤ 1.5 s | `evals/thresholds.yaml` |
| Latency (live model) | p95 ≤ 8 s end-to-end, 15 s per-call timeout | `LLM_TIMEOUT_MS`, alert |
| Cost per 100 answers (CI) | ≤ $0.50 | eval gate (`estimateCost` price table in `provider.ts`) |
| Daily spend | $5 (`AI_DAILY_BUDGET_USD`) | hard stop: `429 AI_BUDGET_EXCEEDED` |
| Per-user rate | 20 req/min (`AI_RATE_LIMIT_PER_MIN`) | `429 RATE_LIMITED` |
| Input size | 1000 chars, 12 history turns | zod schema |
| Agent | 12 steps, 2–5 s per tool | `MAX_STEPS`, tool `timeout_s` |

## Feature flags (runtime kill switches)

`ai.feature_flags` rows. They are read on every request, so a change takes effect immediately without a restart.

| Flag | Off means |
|---|---|
| `ai.assistant` | `/v1/ai/assistant/chat` returns `503 AI_DISABLED`. The UI shows "Assistant is turned off". |
| `ai.agent` | Agent runs refused. Pending approvals stay pending, and nothing executes. |
| `ai.retrieval` | The assistant answers from system records only (`retrievalDegraded: true`, low confidence) |

Toggle with `PUT /v1/ops/ai/flags/{key} {"enabled": false}` (platform_admin), or in Ops UI → AI flags.
Every toggle is written to `audit_log`.

## Degradation ladder

1. Primary model error or timeout → retry (exponential backoff, `LLM_MAX_RETRIES`)
2. → fallback model (`LLM_FALLBACK_MODEL`) → `outcome=fallback`
3. → `error` event `AI_UNAVAILABLE` with a friendly message → the user continues in the normal screens
4. Retrieval down → answer from system records only, or "I don't know"
5. Operator → flag off, prompt or model rollback

Transfers, payments, statements and disputes never depend on any AI component. Proven by `ai.test.ts › kill switch`
and the incident simulation (`npm run incident:sim`, step "core banking during AI outage").

## Production-like environment

The prod overlay (`docker-compose.prod.yml`) runs the same images with HTTPS (Caddy), Docker secrets, no published
api or db ports, encrypted backups and Prometheus. AI settings per environment live in `deploy/env/{staging,production}.env`.
Staging uses `LLM_PROVIDER=mock` unless a key is provided as a secret. Production must set `DEV_EXPOSE_OTP=false`, and the api refuses to start otherwise.
