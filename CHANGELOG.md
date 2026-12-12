# Changelog

All notable changes. Format: [Keep a Changelog](https://keepachangelog.com), versions: [SemVer](https://semver.org).

## [1.1.0] - 2026-12-12

### Added
- Least-privilege DB logins `fincore_app` and `fincore_analytics` in the production overlay (`005_app_login_roles.sql`, new Docker secrets).
- Next.js `proxy.ts` CSRF check comparing the Origin host with `X-Forwarded-Host`/`Host`; `/api/health` for the web container.
- `docs/COVERAGE_MATRIX.md`: every brief item with status and proof.
- `@vitest/coverage-v8` for web; config and CSRF tests.

### Changed
- Every env var has a safe default; empty values count as unset; production refuses missing or placeholder secrets.
- Redis is optional (inline queue, worker exits 0). Postgres is published on host port 5433 (dev only).
- Each Dockerfile builds from its own folder (Render Root Directory), non-root, with HEALTHCHECK and `$PORT`.
  Prompts and the OpenAPI spec moved into the services that use them.
- Web→API timeout is at least 60 s. `tsx` moved to dependencies; `npm run seed` prints demo logins.
- `.gitignore` covers venv, dump.rdb, coverage, tsbuildinfo.

## [1.0.0] - 2026-12-12

### Added
- Double-entry ledger (immutable entries, balanced-journal trigger, one journal per business event, single reversal).
- Auth: password + simulated OTP MFA, rotating refresh tokens with reuse detection, step-up re-auth, RBAC for 5 roles, lockout.
- Wallets, beneficiaries, transfers (idempotent, pessimistic locking, OTP confirmation >= 1000.00, reversal), statements (JSON/CSV).
- SimPay test-mode provider: payment intents, signed webhooks (HMAC, 300 s tolerance, dedupe), refunds, settlements, dead-letter + requeue.
- Disputes, reconciliation, risk scoring (FastAPI, decision support), sandbox email/SMS notifications, hash-chained audit log.
- AI: grounded assistant (SSE, citations, guardrails, flags, budget), pgvector retrieval with filter-then-rank authorization,
  resumable ingestion pipeline, bounded dispute-triage agent with human approval, MCP adapter, eval harness with release gates.
- Next.js customer and operations UI, Docker stack (dev + production-like overlay with Caddy TLS, Docker secrets, encrypted backups),
  GitHub Actions CI/CD and prompt review, OpenAPI + Postman, incident simulation.
