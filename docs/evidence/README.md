# Evidence (captured 2026-12-12 on the build machine)

| File | What it proves |
|---|---|
| `test-runs/api-tests.txt` | Vitest: **102 tests passed** against real Postgres 16 + pgvector and Redis, with coverage (lines 79%, statements 74%), then the assistant eval gate and the incident simulation (`ALL CHECKS PASSED`). Run via `docker-compose.test.yml`. |
| `test-runs/api-coverage-summary.json` | The v8 coverage summary for `services/api/src` |
| `test-runs/analytics-tests.txt` | pytest: **51 passed**, then the agent and retrieval eval gates (all true, recall@3 0.875, 0 authorization leaks, 0 approval-gate violations) |
| `test-runs/web-tests.txt` | Next.js type check + Vitest/RTL: **24 passed** (includes the proxy CSRF Origin/X-Forwarded-Host tests) |
| `compose-smoke.txt` | The full dev stack built from the Dockerfiles: every service healthy. A smoke test through the real HTTP API: login with MFA, transfer (fee 0.31 on 12.34), idempotent replay header, AI chat with sources through the real analytics retrieval, CSV statement. Container hardening flags. |
| `prod-https.txt` | The production-like overlay: HTTP→HTTPS 308, Caddy certificate, HSTS and CSP headers, `/metrics` and `/internal/*` blocked at the edge, only 80/443 published, secrets mounted as files |
| `empty-env-no-redis.txt` | The stack starts with an empty `.env` (safe defaults), Postgres on 127.0.0.1:5433, the seed prints demo logins, and with `REDIS_URL` empty the worker exits 0 and payments run inline. CSRF: cross-origin POST 403, same-origin behind a proxy passes. |
| `db-least-privilege.txt` | Production overlay: api/worker connect as `fincore_app`, analytics as `fincore_analytics`; DROP, DELETE on audit_log and reads of ledger tables are refused |
| `backup-restore.txt` | An encrypted backup (AES-256, `Salted__` header), a checksum check, and a restore drill into a scratch DB with ledger checks (debits = credits, wallet drift 0) |
| `../incidents/sim-output/latest.json` | The incident simulation timeline (15 checks) |
| `../../evals/reports/*.json` | The latest eval reports, plus the prompt rollback rehearsal (`assistant-rollback-v1.json`) |

GitHub Actions run evidence appears after you push (Actions tab). The workflows are in `.github/workflows/`.
Screenshots or a screen recording: follow the demo script in [../ASSESSMENTS.md](../ASSESSMENTS.md) after `docker compose up`.
