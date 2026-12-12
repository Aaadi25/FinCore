# AI, agent and tool API (Assessment 13 AI extension)

All endpoints are in [`services/api/openapi.yaml`](../../services/api/openapi.yaml) under the **AI** tag. This page covers behaviour.

## Versions in use

| Artifact | Version | Source |
|---|---|---|
| Assistant prompt | `assistant.grounded_answer@v2` (v1 approved for rollback) | `services/api/prompts/registry.yaml` |
| Agent workflow | `dispute_triage v1`, prompt `agent.dispute_triage@v1` | `services/analytics/app/agent/graph.py` |
| Default model | `mock-fin-1` (deterministic, offline). `LLM_PROVIDER=openai_compatible` + `LLM_MODEL` for a real model. | env |
| Embeddings | `hash-embed-v1`, 64-dim | `services/analytics/app/ai/embeddings.py` |
| Knowledge dataset | `sample_v1` | `services/analytics/data/sample_v1/manifest.json` |

## `POST /v1/ai/assistant/chat` (SSE)

Permission `ai:assistant` (customer, support_agent, operations_analyst, finance_admin). Body:
`{"message": "<=1000 chars", "history": [{"role":"user|assistant","content":"..."}] (max 12)}`.

The response is `text/event-stream`, with events in this order:

| event | data |
|---|---|
| `meta` | `{requestId, promptVersion: "v2", model, generated: true}` |
| `status` | a human-readable progress string, e.g. `"Looking up your records and help articles…"` |
| `sources` | `{sources: [{id: "S1", kind: "system_record" \| "help_article" \| "policy" \| "runbook", title, ref}], retrievalDegraded}` |
| `delta` | `{text}`: chunks of the validated answer (streamed after validation, so nothing unvalidated reaches the screen) |
| `done` | `{llmRequestId, answer, citations: ["S2"], confidence, suggestedActions, generated: true, disclaimer}` |
| `error` | `{code: "AI_UNAVAILABLE", message, requestId}` (provider down after retries and fallback, or invalid or ungrounded output). The stream then ends. |

**Grounding and citations.** Each source has an id `S#`. The model must cite only ids it was given. The api rejects any
answer that cites an unknown id or makes claims with no citation (except "I don't know"). Answers are decision support,
never a verified fact. The UI shows the sources and an "AI-generated, check your records" note.

Before streaming, errors return JSON: `503 AI_DISABLED` (flag off), `422 VALIDATION_FAILED`, `403 FORBIDDEN`, `429 RATE_LIMITED` (20/min/user) and `429 AI_BUDGET_EXCEEDED` (daily USD budget).

## `POST /v1/ai/feedback`

`{llmRequestId, rating: "up"|"down", correction?}`. Only the user who received the answer can rate it. Corrections go into
a review queue (`ai.feedback`). They are never applied automatically.

## Agent API

| Call | Who | Effect |
|---|---|---|
| `POST /v1/ai/agent/runs {disputeId}` | `ai:agent_run` (support_agent, finance_admin) | Runs the graph until `awaiting_approval`, `escalated`, `completed` or `failed`. One active run per dispute. |
| `GET /v1/ai/agent/runs/{id}` | same | State, step trace, evidence summary, rule assessment, LLM rationale, proposal, approval id |
| `POST /v1/ai/agent/runs/{id}/decision {approvalId, decision}` + `X-Reauth-Token` | `ai:agent_approve` (finance_admin, not the requester) | `approved` → the api executes the reversal idempotently. `rejected` → completed, nothing executed. |

Analytics-side endpoints (service token only, not public): `POST /v1/agent/runs`, `GET /v1/agent/runs/{id}`,
`POST /v1/agent/runs/{id}/decision`, `POST /v1/agent/runs/{id}/resume`, and `POST /mcp`.

## Tools

The three tools with their full input and output JSON Schemas are in [tool-schemas.json](tool-schemas.json). That file is generated from the Pydantic models
and checked by `test_tool_schemas_are_complete`.

| Tool | Kind | Roles | Calls | Notes |
|---|---|---|---|---|
| `get_dispute_context` | read | support_agent, finance_admin | `GET api /internal/disputes/{id}/context` | PII-minimised (masked emails, no OTPs or tokens) |
| `search_policies` | read | support_agent, finance_admin, operations_analyst | `analytics retriever` | role-filtered policies and runbooks |
| `propose_reversal` | write (proposal only) | support_agent, finance_admin | creates `ai.approvals` row | **requiresHumanApproval: true**. It never moves money. |

Error contract: `{"error": {"code": "INVALID_ARGUMENTS"|"FORBIDDEN"|"NOT_FOUND"|"TIMEOUT"|"UPSTREAM_ERROR"|"INVALID_OUTPUT", "message"}}`.

### MCP

```http
POST /mcp            (analytics, Authorization: Bearer <INTERNAL_SERVICE_TOKEN>)
{"jsonrpc":"2.0","id":1,"method":"tools/list"}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"search_policies","arguments":{"query":"reversal"},"actor":{"user_id":"...","role":"finance_admin","tenant_id":"..."}}}
```

## Data handling

| Data | Sent to the model? | Stored? |
|---|---|---|
| The question | yes, after redaction | **no** |
| The caller's balances and recent transfers | yes, masked counterparties | no |
| Retrieved chunks | yes, after the injection filter | they live in `ai.chunks` |
| The answer | n/a | **no**. `ai.llm_requests` keeps ids, prompt version, model, tokens, cost, latency, outcome and source refs. |
| Feedback corrections | no | `ai.feedback` (the user's own text) |

## Disabling or degrading safely

See [PROMPTS_AND_ROLLBACK.md](PROMPTS_AND_ROLLBACK.md#rollback) and [OBSERVABILITY.md](OBSERVABILITY.md).
