# Coverage matrix: every brief item, its status and proof

**Status values**
- **Done:** implemented and covered by an automated test or captured evidence.
- **Mock:** works end to end against a simulated third party. It is not a production integration.
- **Not done:** cannot be done inside the repo. These items need the learner's account, deployment, recording or push.

Proof paths are relative to the repo root. Test names are quoted from the test files. Captured runs are in
`docs/evidence/test-runs/`: api 102/102, analytics 51/51, web 24/24, Playwright 5/5, incident simulation 15/15.

## Assessment checklist items that apply to all 15 assessments

| Item | Status | Proof |
|---|---|---|
| Clear module boundaries | Done | `services/api/src/modules/*`, `services/analytics/app/*`, `apps/web/src/*`; ownership table in `docs/ARCHITECTURE.md` |
| Validate input; no stack traces or secrets in errors | Done | zod/Pydantic at every route; `middleware/errorHandler.ts`; test "rejects weak password and malformed email with field details"; `test_api_success_and_safe_validation_errors` |
| Tests: success, invalid input, authz/boundary, failure path | Done | `services/api/tests/**`, `services/analytics/tests/**`, `apps/web/**/__tests__`, `apps/web/e2e` |
| Setup and design docs | Done | `README.md`, `RUN.md`, `docs/*` |
| Concurrency, duplicates, transaction boundaries, safe retry | Done | `withTx` (serialization retry), idempotency keys, webhook dedupe; `transfers.test.ts`, `capstone.test.ts` |
| Sample input/output and benchmark (A05, A06) | Done | `services/analytics/data/sample_v1`; `test_benchmark_reconcile_10k_is_fast`; `/v1/risk/report` |
| Meaningful commit history | Done | `git log` (semantic commits), tags `v1.0.0`, `v1.1.0` |
| Captured test run / CI result | Done (local) · Not done (CI run) | `docs/evidence/test-runs/*.txt`. The GitHub Actions run appears after you push. |
| Screenshots / API collection / logs | Done | `docs/evidence/screenshots/01–10.png`, `postman/FinCore.postman_collection.json`, `docs/evidence/*.txt` |
| Short screen recording or live URL | Not done | Recorded by the learner (Loom) after deploy |

## Assessment 01: Financial customer frontend

| Item | Status | Proof |
|---|---|---|
| Customer + ops dashboards: balances, beneficiaries, transfers, history, disputes, reports | Done | `apps/web/src/app/(app)/*`, `apps/web/src/app/ops/*`; screenshots 02, 03, 06–09 |
| Simulated balances labelled; transaction states shown | Done | test "always labels simulated balances", "labels transaction states clearly"; E2E "customer sees simulated balance…" |
| Accessibility: errors announced, keyboard, responsive | Done | test "announces errors to assistive tech"; Tailwind responsive nav |
| AI: streaming assistant, loading/error, cancel, history | Done | `components/Assistant.tsx`; tests "streams an answer…", "can be cancelled while streaming", "handles events split across chunks…" |
| AI: sources shown, feedback and correction | Done | test "streams an answer and shows sources, AI label and feedback controls"; api test "records feedback and corrections only for the owner…" |
| AI: core workflow works without the model | Done | test "shows a safe fallback with links when the assistant is disabled"; api "kill switch: assistant disabled -> 503 JSON, core banking still works" |
| AI output rendered safely | Done | test "renders model output as text, never as HTML" |

## Assessment 02: Financial REST APIs

| Item | Status | Proof |
|---|---|---|
| Account, wallet, beneficiary, transfer, payment intent, refund, reversal, dispute, statement APIs | Done | `routes/v1.ts`, `routes/ops.ts`; `services/api/openapi.yaml` (62 operations) |
| Strict validation, consistent error format, request IDs, pagination, versioning | Done | `/v1` prefix; `{error:{code,message,request_id,details}}`; test "exposes paginated transfer history with cursor" |
| Dispute flow with role separation | Done | test "customer raises, support triages but cannot resolve, finance resolves with reversal" |
| AI: provider-agnostic boundary, OpenAI-compatible, server-side credentials | Done | `modules/ai/provider.ts` (`LLM_PROVIDER=mock|openai_compatible`) |
| AI: structured I/O validation, versioned prompts, token/timeout limits, bounded retries, safe errors | Done | `services/api/prompts/registry.yaml`; tests "discards invalid structured output", "fails safely when the provider is down (retries then error event)" |
| AI: persist request metadata without secrets; correlation IDs | Done | `ai.llm_requests` table (metadata, tokens, latency; no secrets); `X-Request-Id` on every response |
| Live LLM | Mock | Deterministic mock model by default. Real model: set `LLM_PROVIDER=openai_compatible`. |

## Assessment 03: Double-entry ledger database

| Item | Status | Proof |
|---|---|---|
| Accounts, entries, transactions, holds, settlements, audit tables | Done | `migrations/001_core_schema.sql`; ER diagram in `docs/ARCHITECTURE.md` |
| Immutable entries, valid references, NUMERIC precision, constraints | Done | tests "ledger entries are immutable…", "an unbalanced journal is rejected at COMMIT…", "enforces positive amounts, currency match…", "a business event can only post one journal" |
| AI: tenant/role-aware chunk metadata, embedding version, source, scope, retention; pgvector | Done | `migrations/002_ai_schema.sql` (HNSW index) |
| AI: ingestion, chunking, embeddings, similarity search, filters, re-index on change | Done | `app/pipeline/ingest.py`; `test_chunking_and_normalisation`, `test_retrieval_pipeline.py` |
| AI: no cross-tenant/role results; deleted/revoked excluded | Done | `test_retrieval_pipeline.py` (filter-then-rank, revoked docs); eval `authorization_leaks: 0` in `evals/reports/agent-retrieval-latest.json` |
| Semantic embeddings | Mock | 64-dim hash embeddings (lexical). Swap via `EMBEDDING_PROVIDER` and re-ingest. |

## Assessment 04: Financial identity and authorization

| Item | Status | Proof |
|---|---|---|
| Secure sessions, refresh rotation and revocation | Done | tests "rotates refresh tokens and revokes the family on reuse", "logout-all invalidates existing access tokens immediately" |
| MFA simulation | Mock (by design) | OTP through the sandbox email; test "requires MFA, rejects wrong OTP, issues tokens on correct OTP" |
| RBAC for 5 roles + resource/tenant checks | Done | tests "enforces RBAC…", "enforces resource-level and tenant isolation on wallets", "RBAC matrix" |
| Transaction confirmation, step-up re-auth | Done | tests "requires a transaction OTP above the confirmation threshold", "requires step-up re-authentication for adding a beneficiary" |
| No plaintext credentials; lockout; no enumeration | Done | bcrypt hashes; tests "never stores plaintext password", "locks the account after 5 failed attempts", "uses the same error for unknown user…" |
| Audit trail (tamper-evident) | Done | test "writes an audit trail with a verifiable hash chain" |
| AI: tests for injection, indirect injection, exfiltration, insecure output, role bypass | Done | tests "blocks direct prompt injection…", "drops retrieved chunks containing indirect instructions", "redacts PII and secrets…", "respects RBAC…"; `docs/ai/THREAT_MODEL.md` |
| AI: I/O validation, redaction, secret isolation, rate limits, tool/data allowlists | Done | `modules/ai/guard.ts`; test "rate-limits per user"; `app/agent/tools.py` allowlist |
| AI: human confirmation; record approver and proposal | Done | `test_approval_rules_role_and_four_eyes`; `ai.agent_runs`, `ai.approvals` + audit log |

## Assessment 05: Python financial calculations

| Item | Status | Proof |
|---|---|---|
| Fee, interest, statement, reconciliation with Decimal; rounding rules; boundaries | Done | `app/calc/*`; `test_half_even_rounding`, `test_float_rejected`, `test_fee_min_max_clamp`, `test_interest_leap_year_and_negative_balance`, `test_statement_running_balance`, `test_reconcile_categories` |
| Benchmark | Done | `test_benchmark_reconcile_10k_is_fast` |
| Node and Python fee rule agree | Done | `test_fee_matches_node_rule` |
| AI: typed ingestion, validation, normalization, dedupe, chunking, embeddings, idempotent batches | Done | `app/pipeline/ingest.py`; `test_dataset_validation_reports_malformed_empty_and_duplicates` |
| AI: malformed/empty/duplicate input, throttling, partial failure, resumable, observable | Done | `test_embedding_retry_on_throttle`; `ai.ingest_jobs` (per-item checkpoint, content hash) |
| AI: versioned sample dataset with provenance | Done | `services/analytics/data/sample_v1`, `services/analytics/data/README.md` |

## Assessment 06: FastAPI risk analytics

| Item | Status | Proof |
|---|---|---|
| Velocity, unusual patterns, risk flags, ops reporting; synthetic data | Done | `app/risk/engine.py`; `test_velocity_spike_and_new_beneficiary`, `test_fan_out_and_score_cap`, `test_api_validation_and_report` |
| "Decision support, not proof of fraud" | Done | disclaimer field in the API and UI; E2E "analyst sees ledger health and risk disclaimer" |
| AI: separately deployable FastAPI; Pydantic contracts, async I/O, health, DI, retriever abstraction | Done | `services/analytics/Dockerfile` (own context); `/health/live`, `/health/ready` |
| AI: bounded concurrency, timeouts, retries, rate limit, fallback, latency/token metrics | Done | `test_llm_outage_degrades_to_rules_and_llm_cannot_upgrade_recommendation`; `/metrics` |
| AI: confidence/evidence metadata; not shown as fact | Done | the retrieve and agent responses carry scores, sources and an "AI-generated" flag |

## Assessment 07: Transfer consistency engine

| Item | Status | Proof |
|---|---|---|
| Atomic double-entry transfers, balance checks | Done | tests "executes an atomic double-entry transfer with a half-even fee", "fails with INSUFFICIENT_FUNDS…" |
| Idempotency keys | Done | tests "replays the same Idempotency-Key without debiting twice", "rejects reuse of a key with a different body…", "concurrent duplicate requests with the SAME key create exactly one transfer" |
| State transitions | Done | trigger `assert_transfer_transition` (P0004) |
| Safe concurrency; locking choice explained | Done | tests "20 concurrent transfers never overdraw…", "opposite-direction concurrent transfers do not deadlock"; `docs/ARCHITECTURE.md` §6 |
| AI: explicit states, typed state, conditional transitions, bounded iteration, success/fail/escalate | Done | `app/agent/graph.py` (equivalent to LangGraph, MAX_STEPS 12); `test_bounded_iteration_and_forbidden_role`, `test_escalation_paths` |
| AI: minimal tools, argument validation, per-step permissions, checkpoints | Done | `test_tool_choke_point_validates_and_enforces_permissions`; `ai.agent_checkpoints` |
| AI: human approval + idempotent execution | Done | `test_duplicate_dispute_reaches_approval_then_executes_once`; api "executes an approved reversal only for a finance_admin approver, idempotently" |

## Assessment 08: Payment and notification integrations

| Item | Status | Proof |
|---|---|---|
| Payment provider in test mode | Mock | SimPay (in-repo PSP, `simpay` schema). There is no external PSP account. |
| Email/SMS sandbox | Mock | `modules/notifications` (rows + log, fake message id); test "sends a notification exactly once per business event (sandbox)" |
| Signed webhooks, dedupe, reconcile provider event IDs | Done | tests "rejects bad signatures, stale timestamps and live-mode events", "processes a valid webhook once; replaying it…", "does not credit when the provider amount does not match…" |
| Failed jobs recorded + recovery path | Done | `failed_jobs` table, ops requeue endpoint |
| AI: tool names, descriptions, JSON schemas, scopes, timeouts, errors; read vs write | Done | `docs/ai/tool-schemas.json`; `test_tool_schemas_are_complete` |
| AI: ≥2 tools; output validated; no arbitrary URL/SQL/shell | Done | `app/agent/tools.py`; `test_tool_choke_point_validates_and_enforces_permissions` |
| AI: write tools with approval, idempotency key, audit, compensation | Done | `test_already_reversed_is_rejected_without_writes`; reversal is a compensating journal |
| AI: MCP server/adapter | Done | `/mcp` JSON-RPC; `test_mcp_jsonrpc_list_and_call` |

## Assessment 09: Containerized financial stack

| Item | Status | Proof |
|---|---|---|
| Dockerized web, api, analytics, DB, cache, workers | Done | `docker-compose.yml`; `docs/evidence/compose-smoke.txt` |
| Non-root, private networks, healthchecks, volumes, secrets as files | Done | each Dockerfile (`USER`, `HEALTHCHECK`); `internal: true` network; `docker-compose.prod.yml` secrets |
| Reproducible local, staging and prod-like config without secrets | Done | `deploy/env/{test,staging,production}.env`; `.env.example` only; gitleaks in CI |
| Safe defaults; Redis optional; Postgres on 5433 | Done | `docs/evidence/empty-env-no-redis.txt`; tests "starts with an EMPTY environment…", "Redis is optional…" |
| Per-service build context (Render Root Directory) | Done | CI `images` matrix builds each folder |
| AI: healthchecks, non-root, resource limits, isolated networks, no baked credentials | Done | `docker-compose.yml` (`mem_limit`, `cpus`, `read_only`, `cap_drop`) |
| AI: provider/model/embedding/vector/flags externalized; mock provider | Done | `.env.example` AI section; `ai.feature_flags` |
| AI: how to run and disable AI | Done | `docs/ai/ARCHITECTURE.md`, `RUN.md` |

## Assessment 10: Git and change governance

| Item | Status | Proof |
|---|---|---|
| Reviewed ledger/calc changes, migration reviews | Done | `.github/CODEOWNERS`, `.github/pull_request_template.md` |
| Protected branches | Not done (needs the repo) | Settings to apply after the push are in `docs/GOVERNANCE.md` |
| Semantic commits, release tags, hotfix flow | Done | `git log`, tags; `docs/GOVERNANCE.md` hotfix section |
| AI: prompts and agent definitions versioned with owner, version, rationale; env config without secrets | Done | `services/api/prompts/`, `services/analytics/prompts/` (registry.yaml) |
| AI: PR review of prompts with before/after examples | Done | `.github/workflows/prompt-review.yml`, PR template prompt section |
| AI: local eval command + rollback path | Done | `docs/ai/PROMPTS_AND_ROLLBACK.md`; `evals/reports/assistant-rollback-v1.json` |

## Assessment 11: Secure financial CI/CD

| Item | Status | Proof |
|---|---|---|
| Tests, dependency scanning, secret scanning, image scanning | Done | `.github/workflows/ci.yml` (npm audit, pip-audit, gitleaks, Trivy); actionlint clean |
| Signed/versioned artifacts, staging, approvals, rollback | Done (workflow) · Not done (run) | `.github/workflows/cd.yml` (SBOM, cosign, environments, rollback). It runs once you set `STAGING_HOST`/`PROD_HOST` secrets. |
| AI: deterministic tests with mocks, schema and migration checks | Done | CI jobs `api` (incl. migration check), `analytics`; `prompt-review.yml` (prompt schema) |
| AI: eval suite with thresholds | Done | `evals/thresholds.yaml`; tests "meets release thresholds" and `app/evals.py` gates |
| AI: artifacts published; release blocked on safety/authz eval failures | Done | `upload-artifact` steps in `ci.yml`; blocking eval gates |
| AI: optional live-model smoke, separately gated | Mock (stub) | `ci.yml` job `live-llm-smoke`: gated by `[llm-smoke]` + environment, non-blocking. The step is a placeholder echo until you add `LLM_API_KEY`. |
| CI run evidence | Not done | Appears in the Actions tab after the push |

## Assessment 12: Ledger and payment testing

| Item | Status | Proof |
|---|---|---|
| Insufficient funds, duplicates, concurrency, reversals, webhook replay, rounding, failed settlement, invariants | Done | `transfers.test.ts`, `payments-ledger.test.ts`, `money.test.ts`, `capstone.test.ts` |
| Coverage report | Done | `docs/evidence/test-runs/api-coverage-summary.json` (lines 79%) |
| AI: golden dataset; task success, groundedness, structured validity, latency/cost | Done | `evals/datasets/*`, `evals/reports/*.json` |
| AI: hallucination, missing evidence, conflicting records, injection, tool failure, repeats, refusal | Done | `assistant_golden_v1.jsonl` categories; tests "rejects hallucinated citations…", `test_tool_failure_fails_safely_and_transient_errors_are_retried` |
| AI: deterministic agent state/permission tests + human rubric | Done | `test_agent_mcp.py`; `evals/HUMAN_REVIEW_RUBRIC.md` |

## Assessment 13: Financial API contracts

| Item | Status | Proof |
|---|---|---|
| Lifecycle, ledger semantics, idempotency, error codes, webhook signatures, pagination, exports, test mode | Done | `docs/API_CONTRACTS.md` |
| OpenAPI + Postman | Done | `services/api/openapi.yaml` (validated), `/docs` Swagger UI, `postman/` |
| AI: OpenAPI + tool JSON schemas with scopes, examples, errors, rate limits, idempotency | Done | `docs/ai/API.md`, `docs/ai/tool-schemas.json` |
| AI: prompt versions, provider config, sources, citations, retention, limits, approval points | Done | `docs/ai/API.md`, `docs/ai/PROMPTS_AND_ROLLBACK.md` |
| AI: sequence diagram | Done | `docs/ai/API.md` (Mermaid) |

## Assessment 14: Secure deployment and recovery

| Item | Status | Proof |
|---|---|---|
| HTTPS + reverse proxy | Done (local) | Caddy; `docs/evidence/prod-https.txt` |
| Restricted DB access (no public port, least-privilege logins) | Done | `005_app_login_roles.sql`; `docs/evidence/db-least-privilege.txt` |
| Encrypted backups + restore drill | Done | `deploy/backup/*`; `docs/evidence/backup-restore.txt` |
| Monitoring + alerts | Done | `deploy/monitoring/{prometheus,alerts}.yml`; `/metrics` |
| Separate test/staging/production config | Done | `deploy/env/*.env` |
| Live cloud deployment, DNS, domain HTTPS | Not done | Learner deploys (Render or a VM); steps in `docs/DEPLOYMENT.md` |
| AI: secrets, TLS, access control, health, background jobs, per-env model settings | Done | `docker-compose.prod.yml`, `deploy/env/production.env` |
| AI: monitor latency, errors, tokens/cost, retrieval, tools, queue depth, fallback | Done | `docs/ai/OBSERVABILITY.md`; metrics `fincore_ai_*`; screenshot 10 |
| AI: flags, prompt/model rollback, fallback, cost/latency budget with alerts | Done | `ai.feature_flags`; `PROMPT_OVERRIDE_<ID>`; `AI_DAILY_BUDGET_USD`; `alerts.yml` |

## Assessment 15: Financial incident simulation

| Item | Status | Proof |
|---|---|---|
| Duplicate events, settlement mismatch, unbalanced attempt, latency, suspicious activity | Done | `services/api/scripts/incident-sim.ts` (15 checks); `docs/incidents/sim-output/latest.json` |
| Timeline, root cause, corrective action, proof of recovery | Done | `docs/incidents/INC-2026-001*.md` |
| AI: provider outage, degraded retrieval, repeated tool calls, prompt regression, unsafe proposal, cost spike | Done | incident sim AI checks; `docs/incidents/AI-INC-2026-001*.md` |
| AI: detect with logs/IDs/metrics/audit; kill switch; core still works | Done | test "kill switch: assistant disabled -> 503 JSON, core banking still works" |
| AI: rollback/fallback, verify consistency and approvals, report | Done | `AI-INC-2026-001*.md`, `assistant-rollback-v1.json` |

## Capstone

| Item | Status | Proof |
|---|---|---|
| Concurrent transfers + duplicate webhooks + failed settlement + reversal; balanced; no double debit/credit | Done | `services/api/tests/integration/capstone.test.ts` › "keeps the ledger balanced and every account exact" |
| Evaluator-injected failure: reproduce, inspect, fix, regression test | Done (prepared) | `docs/ARCHITECTURE.md` §6, `docs/incidents/INC-2026-001*.md` (worked example); `GET /v1/ops/ledger/invariants`; structured logs with request IDs |

## Cross-cutting AI quality and non-functional requirements

| Item | Status | Proof |
|---|---|---|
| Model-agnostic, no hard-coded credentials, mock model | Done | `modules/ai/provider.ts`, `.env.example` |
| Grounding, citations, generated vs verified label | Done | "AI-generated" label; test "streams a grounded answer with citations…" |
| Tenant isolation, least-privilege tools, injection defenses, audit, rate/cost limits, approval | Done | see A04, A07, A08 |
| Versioned eval dataset + regression tests + monitoring | Done | `evals/`, CI eval gates |
| Graceful degradation | Done | kill switch tests, `test_llm_outage_degrades_to_rules…`, "reconciliation fails safely when the analytics service is down" |
| Security, reliability, performance (pagination, indexes), a11y, maintainability, observability, integrity | Done | `docs/SECURITY.md`, `docs/ARCHITECTURE.md`; lint + tsc in CI |
| Next.js CSRF behind a proxy (Origin vs X-Forwarded-Host) | Done | `apps/web/src/proxy.ts`; `lib/__tests__/csrf.test.ts` |
| Web→API timeout ≥ 60 s | Done | `apps/web/src/lib/api.ts` (`API_TIMEOUT_MS`) |

## Submission package

| Item | Status | Proof |
|---|---|---|
| GitHub repo URL with history | Not done | You push. Local history and tags are in the zip. |
| Live app URL and API base URL | Not done | After deploy |
| README: prerequisites, env, migrations, seed, run, test, deploy | Done | `README.md`, `RUN.md` |
| Architecture, ER and data-flow diagrams | Done | `docs/ARCHITECTURE.md` (Mermaid) |
| OpenAPI + Postman | Done | `services/api/openapi.yaml`, `postman/` |
| Test suites + coverage report | Done | `docs/evidence/test-runs/` |
| Dockerfiles + Compose | Done | `services/*/Dockerfile`, `apps/web/Dockerfile`, `docker-compose*.yml` |
| GitHub Actions workflows + run evidence | Done (files) · Not done (run) | `.github/workflows/` |
| Deployment notes, domain HTTPS, backup/restore evidence | Done (local) · Not done (domain) | `docs/DEPLOYMENT.md`, `docs/evidence/` |
| Demo recording + known limitations | Not done (recording) · Done (limitations) | README "Mocked or simulated third parties and known limitations" |
| PDFs, submission text, Loom script | Not done | Prepared at the end, as you asked |
