# FinCore AI architecture

Two AI capabilities sit on top of the core platform. Neither can move money by itself.

1. **Grounded banking assistant** (customers and staff). It answers questions from the caller's own records plus approved
   help articles and policies, cites sources, and streams over SSE.
2. **Dispute-triage agent** (staff). It is a bounded multi-step workflow that gathers evidence, retrieves policy, recommends an
   action, and **waits for a finance_admin approval** before the api executes a reversal.

| Piece | Where |
|---|---|
| Assistant orchestration, guardrails, provider, flags, budget | `services/api/src/modules/ai/*`, `routes/ai.ts` |
| Prompts (versioned YAML) and registry | `services/api/prompts/` (assistant), `services/analytics/prompts/` (agent) |
| Retrieval (pgvector, filter-then-rank), ingestion pipeline | `services/analytics/app/ai/*`, `app/pipeline/ingest.py` |
| Agent graph, tools, checkpoints, MCP adapter | `services/analytics/app/agent/*`, `app/main.py` (`/v1/agent/*`, `/mcp`) |
| Evals | `evals/`, `services/api/tests/eval`, `services/analytics/app/evals.py` |
| UI | `apps/web/src/components/Assistant.tsx`, `app/(app)/ops` (AI triage tab) |

## Assistant request flow

```mermaid
sequenceDiagram
  autonumber
  participant U as Browser (Assistant.tsx)
  participant A as api /v1/ai/assistant/chat
  participant G as guard.ts
  participant DB as Postgres
  participant F as analytics /v1/ai/retrieve
  participant L as LLM provider (mock | OpenAI-compatible)
  U->>A: POST {message, history} + Bearer JWT
  A->>DB: feature flag ai.assistant? rate limit (20/min/user)? daily budget?
  A->>G: detectInjection(message) - blocked => refusal, model never called
  A->>DB: caller's own wallets/transfers (same authz as /v1/wallets)  [S1]
  A->>F: retrieve(query, tenant, role, customer)  (service token, request id)
  F->>DB: WHERE tenant AND role IN allowed_roles AND (owner IS NULL OR owner=caller) AND status='active' AND not expired ORDER BY embedding <=> q LIMIT k
  F-->>A: chunks [S2..Sn] (indirect-injection lines stripped)
  A-->>U: SSE meta, status, sources
  A->>L: system prompt (registry version) + redacted context + question (timeout 15s, 2 retries, then fallback model)
  L-->>A: JSON text
  A->>A: zod schema validate -> citation check (every cited S# exists & supports) -> sanitizeOutput
  A->>DB: ai.llm_requests (metadata only: ids, model, prompt version, tokens, cost, latency, outcome, source refs)
  A-->>U: SSE delta... then done {answer, citations, confidence, llmRequestId, disclaimer}
  U->>A: POST /v1/ai/feedback {llmRequestId, rating, correction?}
```

Failure behaviour: if retrieval is down, the assistant answers from system records only, with `retrievalDegraded: true` and
low confidence. If the provider is down or returns invalid output after retries and fallback, the stream ends with an `error` event
`AI_UNAVAILABLE`. If the flag is off, the endpoint returns `503 AI_DISABLED`. None of these touch transfers or payments.

## Dispute-triage agent flow

```mermaid
stateDiagram-v2
  [*] --> intake
  intake --> gather_evidence: dispute visible to caller's tenant
  gather_evidence --> retrieve_policy: tool get_dispute_context (read)
  retrieve_policy --> assess: tool search_policies (read, role-filtered)
  assess --> propose_action: deterministic rules decide recommendation; LLM only writes the rationale
  assess --> escalated: rules say escalate / evidence missing
  propose_action --> awaiting_approval: tool propose_reversal (creates ai.approvals row, moves NO money)
  awaiting_approval --> execute: finance_admin approves (step-up, approver != initiator)
  awaiting_approval --> completed: rejected (nothing executed)
  execute --> completed: api /internal/agent-actions/execute (idempotent by approval id, re-checks role & state)
  gather_evidence --> failed: tool error / timeout
  execute --> failed: execution refused
  note right of assess: MAX_STEPS = 12, every node checkpointed (ai.agent_checkpoints), resumable after crash
```

Controls:

* **Tool allow-list per node.** The model cannot call a tool the current node does not allow. Arguments and outputs are
  Pydantic-validated, so invalid output becomes `INVALID_OUTPUT` and the run fails safe.
* **Bounded.** `MAX_STEPS=12` (then `failed` with `MAX_STEPS_EXCEEDED`), a per-tool timeout, and HTTP retries on read (GET) calls only. There is no generic HTTP, SQL or shell tool.
* **Human-in-the-loop.** The only write (`propose_reversal`) creates a pending approval. Execution needs `POST /v1/ai/agent/runs/{id}/decision`
  by a `finance_admin`, with step-up auth, who is not the person who started the run (four-eyes). The api re-verifies all of this before calling
  `reverseTransfer`, which is itself idempotent and guarded by `uq_single_reversal`.
* **The LLM cannot change the recommendation.** Rules compute it, and model output that contradicts it is discarded.
* **One active run per dispute** (`uq_agent_active_subject`).
* **MCP.** `POST /mcp` exposes the same tools over JSON-RPC (`initialize`, `tools/list`, `tools/call`) with the same auth
  and validation, so an MCP client gets no extra power. Tool JSON schemas: [tool-schemas.json](tool-schemas.json).

## Retrieval data pipeline

`app/pipeline/ingest.py` reads `data/sample_v1/manifest.json` (versioned and synthetic), validates each record with Pydantic,
redacts PII patterns, normalises whitespace, chunks it (paragraph-aware, max 600 chars, 80-char overlap), de-duplicates by content hash, embeds it
(`hash-embed-v1`, 64-dim, deterministic), and upserts into `ai.documents` and `ai.chunks` with tenant, roles, owner, status, retention and doc_version.
Progress is checkpointed in `ai.ingest_jobs`, so a crashed run resumes where it stopped. Bad records (see `broken.json`) are
reported and skipped. Revocation (`POST /v1/ai/documents/revoke`) flips status, and the chunk is filtered out immediately.

Provenance and limitations: [../../services/analytics/data/README.md](../../services/analytics/data/README.md).

## Configuration

| Env | Default | Meaning |
|---|---|---|
| `AI_ENABLED` | true | Global switch (startup). Runtime switches are the `ai.feature_flags` rows `ai.assistant`, `ai.agent` and `ai.retrieval`. |
| `LLM_PROVIDER` | mock | `mock` (deterministic, offline) or `openai_compatible` (OpenAI, Azure OpenAI, vLLM, Ollama, LM Studio) |
| `LLM_BASE_URL`, `LLM_MODEL`, `LLM_FALLBACK_MODEL`, `LLM_API_KEY` | | Provider. The key is server-side only. |
| `LLM_TIMEOUT_MS`, `LLM_MAX_RETRIES` | 15000, 2 | Resilience |
| `AI_RATE_LIMIT_PER_MIN`, `AI_DAILY_BUDGET_USD` | 20, 5 | Abuse and cost control |
| `PROMPT_OVERRIDE_<ID>` | | Emergency prompt rollback (see [PROMPTS_AND_ROLLBACK.md](PROMPTS_AND_ROLLBACK.md)) |
| `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL` | hash, hash-embed-v1 | Embeddings |
