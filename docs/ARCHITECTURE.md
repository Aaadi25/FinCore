# FinCore architecture

FinCore is a **simulated** digital wallet and payments platform. Every balance, payment, card number and
document in it is synthetic. No real money moves.

## 1. System diagram

```mermaid
flowchart LR
  subgraph edge[edge network]
    B[Browser] -->|HTTPS| C[Caddy TLS<br/>prod overlay only]
    C --> W[web<br/>Next.js App Router]
    C --> A
  end
  B -. dev: localhost:3000 .-> W
  W -->|fetch + SSE, Bearer JWT| A[api<br/>Node.js + Express]
  subgraph backend[backend network - internal, no internet]
    A -->|SQL, txns, SELECT FOR UPDATE| P[(PostgreSQL 16<br/>+ pgvector)]
    A -->|BullMQ jobs| R[(Redis)]
    K[worker<br/>BullMQ consumer] --> R
    K --> P
    A -->|service token, httpx JSON| F[analytics<br/>FastAPI + Pydantic]
    F --> P
    F -->|/internal/* service token| A
    I[ingest job<br/>Python pipeline] --> P
    M[migrate job] --> P
    BK[backup job<br/>pg_dump + AES-256] --> P
  end
  A -. simulated .-> SP[SimPay provider<br/>simpay schema + signed webhooks]
  A -. sandbox .-> N[Email/SMS sandbox<br/>notifications table]
  A -. optional .-> L[LLM provider<br/>mock by default, OpenAI-compatible]
```

## 2. Service ownership

One service owns each entity. Others go through its API, never its tables.

| Service | Owns (writes) | Reads | Why it lives here |
|---|---|---|---|
| **api** (Express) | tenants, users, mfa_challenges, refresh_tokens, customers, wallets, beneficiaries, ledger_accounts, journal_transactions, ledger_entries, holds, idempotency_keys, transfers, payment_intents, refunds, provider_events, settlements, disputes, reconciliation_runs/items, risk_alerts, notifications, failed_jobs, audit_log, ai.llm_requests, ai.feedback, ai.feature_flags, ai.approvals | everything | It is the only writer of money. Every ledger write happens in one Postgres transaction owned by this process. |
| **worker** (same codebase as api) | same tables as api, through the same service functions | | It runs async jobs (webhook processing, notifications, risk scoring) with the same invariants. |
| **analytics** (FastAPI) | ai.documents, ai.chunks, ai.ingest_jobs, ai.agent_runs, ai.agent_checkpoints, ai.tool_calls | read-only views of transfers for risk | Decimal maths, risk rules, retrieval and the agent are Python's strength. It **never** writes ledger tables. Agent actions go back through `api /internal/agent-actions/execute`. |
| **simpay** schema | simpay.payments, simpay.refunds, simpay.outbound_events | | It stands in for an external PSP. It has its own schema, so it could be swapped for a real PSP sandbox. |
| **web** (Next.js) | nothing | api only | It is a pure client. It holds no secrets, and tokens live in memory or sessionStorage. |

## 3. Database ER diagram (core)

```mermaid
erDiagram
  tenants ||--o{ users : has
  tenants ||--o{ customers : has
  users ||--o| customers : "is (role=customer)"
  customers ||--o{ wallets : owns
  customers ||--o{ beneficiaries : saves
  beneficiaries }o--|| wallets : "points to"
  wallets ||--|| ledger_accounts : "WALLET:<id>"
  tenants ||--o{ ledger_accounts : "SYS:* accounts"
  journal_transactions ||--|{ ledger_entries : "2+ balanced entries"
  ledger_accounts ||--o{ ledger_entries : posts
  journal_transactions |o--o| journal_transactions : "reverses_id (max one)"
  wallets ||--o{ holds : "available = balance - holds"
  transfers }o--|| wallets : source
  transfers }o--|| wallets : destination
  transfers |o--o| journal_transactions : journal_id
  payment_intents }o--|| wallets : "top-up"
  payment_intents ||--o{ refunds : has
  provider_events }o--o| payment_intents : "dedupe by provider_event_id"
  settlements |o--o| journal_transactions : journal_id
  disputes }o--o| transfers : about
  disputes }o--o| payment_intents : about
  reconciliation_runs ||--o{ reconciliation_items : breaks
  risk_alerts }o--|| transfers : flags
  audit_log }o--|| tenants : "hash chain"
  idempotency_keys }o--|| users : "per user"
```

AI schema (`002_ai_schema.sql`): `ai.documents` → `ai.chunks` (vector(64), HNSW index, with tenant_id, allowed_roles,
owner_customer_id, status, retention_until, doc_version and embedding_model), plus `ai.ingest_jobs`, `ai.llm_requests`,
`ai.feedback`, `ai.agent_runs` → `ai.agent_checkpoints`, `ai.tool_calls`, `ai.approvals`, and `ai.feature_flags`.

## 4. Data flows

### 4.1 Transfer (synchronous, one DB transaction)

```mermaid
sequenceDiagram
  participant U as web
  participant A as api
  participant DB as Postgres
  U->>A: POST /v1/transfers (Idempotency-Key)
  A->>DB: INSERT idempotency_keys (key, request hash) - or replay stored response
  A->>DB: BEGIN; SELECT wallets ... FOR UPDATE (sorted ids, no deadlock)
  A->>DB: check status, currency, available balance, daily limit
  A->>DB: INSERT transfers(processing) -> journal + 3 entries -> UPDATE cached balances
  Note over DB: deferred trigger: SUM(D)=SUM(C) per journal, else rollback
  A->>DB: UPDATE transfers(completed); audit_log (hash chained); notification row
  A->>DB: COMMIT; store response under idempotency key
  A-->>U: 201 {transfer} (or 202 pending_confirmation if >= 1000.00)
  A--)A: enqueue risk scoring (job id = transfer id)
```

### 4.2 Top-up via SimPay (async, at-least-once webhooks)

`POST /payment-intents` → SimPay creates a payment → the customer "pays" (`/simulate`) → SimPay sends a signed
webhook → `POST /v1/webhooks/simpay` verifies the HMAC and timestamp → `INSERT provider_events ON CONFLICT DO NOTHING`
→ the job is enqueued → the worker locks the event row and the intent, then posts the `topup` journal
(D PROVIDER_CLEARING / C WALLET). The `UNIQUE(reference_type, reference_id, kind)` constraint makes a second post impossible.

### 4.3 Settlement and reconciliation

A `settlement.paid` event posts D SETTLEMENT_BANK (net) + D PROVIDER_FEES / C PROVIDER_CLEARING (gross).
A `settlement.failed` event posts nothing and leaves clearing open, so reconciliation reports a `failed_settlement` break.
Reconciliation sends internal records, provider records and settlements to the FastAPI `/v1/calc/reconcile`
endpoint, which uses Decimal only, and stores the breaks.

### 4.4 AI assistant and dispute agent

See [docs/ai/ARCHITECTURE.md](ai/ARCHITECTURE.md) for the sequence diagrams.

## 5. Ledger postings

| Event | Debit | Credit |
|---|---|---|
| Top-up succeeded | SYS:PROVIDER_CLEARING | WALLET:customer |
| Transfer (amount A, fee F) | WALLET:source (A+F) | WALLET:dest (A), SYS:FEE_REVENUE (F) |
| Transfer reversal | WALLET:dest (A), SYS:FEE_REVENUE (F) | WALLET:source (A+F) |
| Refund | WALLET:customer | SYS:PROVIDER_CLEARING |
| Refund failed (compensation) | SYS:PROVIDER_CLEARING | WALLET:customer (journal kind `reversal`) |
| Settlement paid (gross G, fee f) | SYS:SETTLEMENT_BANK (G-f), SYS:PROVIDER_FEES (f) | SYS:PROVIDER_CLEARING (G) |

## 6. Concurrency control

| Risk | Control | Where |
|---|---|---|
| Two transfers spend the same balance | `SELECT ... FOR UPDATE` on both wallets in **sorted id order** (no lock-order deadlock), balance check inside the lock, and `CHECK (ledger_balance - held_amount >= 0)` as a last line of defence | `transfers.service.ts`, `001_core_schema.sql` |
| Serialization or deadlock aborts | `withTx` retries SQLSTATE 40001/40P01 with jitter (max 3) | `db/pool.ts` |
| Client retries a POST | `idempotency_keys(user, key)` stores a request hash and response. The same key with the same body replays (header `Idempotent-Replayed: true`). The same key with a different body returns 422. In-flight requests return 409 | `lib/idempotency.ts` |
| Two requests race past the idempotency check | `UNIQUE(initiated_by, idempotency_key)` on transfers | schema |
| Webhook delivered N times or concurrently | `UNIQUE(provider, provider_event_id)` plus a row lock while processing, plus a one-journal-per-event unique key | `payments.service.ts` |
| Double reversal | `uq_single_reversal` partial unique index, and a status check under lock | schema |
| Agent approved twice or replayed | `uq_agent_active_subject`, an approval row consumed once, and an idempotent execute keyed by approval id | `agent.service.ts` |
| Audit chain forks under concurrency | `pg_advisory_xact_lock` serialises audit inserts (one global chain) | `modules/audit` |

### Trade-offs

* **Pessimistic locking instead of SERIALIZABLE everywhere.** Wallet rows are a natural hot-spot. Row locks give
  predictable latency and explicit errors. SERIALIZABLE would push retries up to every caller. The `version` column
  is kept for optimistic reads in reports.
* **Cached balances.** `wallets.ledger_balance` is a projection, updated in the same transaction as the entries, so reads
  are O(1). The invariant job (`/v1/ops/ledger/invariants`) recomputes it from `ledger_entries` and reports any drift.
* **The audit advisory lock** serialises all audit writes into one chain. That is fine at simulation scale. At high volume you would
  move to per-partition chains or an append-only log service.
* **NUMERIC(20,4) storage and 2dp presentation.** Four decimal places leave room for interest accrual and FX. Money
  leaves the API as a 2dp string, and JavaScript floats never touch money (decimal.js on Node, `Decimal` in Python).
* **One Node codebase for api and worker.** The domain functions are shared, which avoids drift between the sync and async paths.
* **Hash embeddings (64-dim).** They are deterministic, offline and free, so CI and the evals are reproducible. Swap
  `EMBEDDING_PROVIDER` for a real model. `doc_version` and `embedding_model` are stored per chunk, so re-embedding is a migration.

## 7. Security architecture (summary)

JWT access tokens (HS256, 15 min, `token_version` revocation), rotating refresh tokens with reuse detection, simulated
OTP MFA, step-up re-auth (`X-Reauth-Token`) for money-moving admin actions, RBAC for 5 roles plus tenant and
resource ownership checks in every query, a hash-chained audit log, pino log redaction, a CSP on web, and non-root read-only
containers. See [SECURITY.md](SECURITY.md) and [ai/THREAT_MODEL.md](ai/THREAT_MODEL.md).

## 8. Observability

Every request gets an `x-request-id` (generated or accepted), which is propagated to analytics, written to logs, audit and
`ai.llm_requests`, and returned in every error body. Structured JSON logs come from pino and Python logging. Prometheus
metrics are at `/metrics` on api and analytics. `/health/live` and `/health/ready` (DB and Redis) drive Docker healthchecks. Alert rules
are in `deploy/monitoring/alerts.yml`.
