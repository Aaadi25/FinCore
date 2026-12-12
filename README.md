# FinCore: simulated digital banking platform with AI and agentic extensions

> **Training simulation.** Every balance, payment, card, customer and document here is **synthetic**. No real money
> moves, and no real payment provider, bank, SMS or email service is contacted. Do not use with real financial data.

FinCore is a wallet and payments platform with a double-entry ledger, idempotent transfers, a test-mode payment
provider with signed webhooks, disputes, reconciliation and risk analytics. On top sits a **grounded AI assistant** and a
**bounded dispute-triage agent** that needs human approval before any money moves.

**Windows quick start:** see **[RUN.md](RUN.md)**. Assessment-by-assessment map: **[docs/ASSESSMENTS.md](docs/ASSESSMENTS.md)**.

![dashboard](docs/evidence/screenshots/02-customer-dashboard.png)

## Stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 16 (App Router) · TypeScript · Tailwind CSS 4 · TanStack Query 5 · react-hook-form + zod |
| Core API + worker | Node.js 22 · Express 5 · TypeScript · PostgreSQL 16 (+ pgvector) · Redis + BullMQ · decimal.js |
| Python service | FastAPI · Pydantic v2 · `decimal.Decimal` · psycopg 3 · pgvector |
| Infra | Docker / Docker Compose · Caddy (TLS) · Prometheus · GitHub Actions |

## Repository layout

```
apps/web/                  Next.js customer + operations UI (unit tests, Playwright E2E)
services/api/              Express API + BullMQ worker, migrations/, prompts/ (assistant), openapi.yaml, scripts/, tests/
services/analytics/        FastAPI: Decimal calcs, risk, retrieval, ingestion, dispute agent (+ prompts/), MCP, evals
evals/                     golden datasets, thresholds, reports, human-review rubric
deploy/                    caddy, env files per environment, backup/restore, monitoring, deploy.sh, test DB init
docs/                      architecture, API contracts, OpenAPI, AI docs, security, deployment, governance, incidents, evidence
postman/                   Postman collection
.github/                   CI, CD, prompt review, CODEOWNERS, PR template, dependabot
docker-compose.yml         dev stack · docker-compose.prod.yml production-like overlay · docker-compose.test.yml test runner
```

## Prerequisites

* **Docker Desktop** (Windows 10/11 with WSL 2, macOS, or Linux) with Compose v2.20 or later. This is the only requirement for running the app and all tests.
* Optional, for native development: Node.js 22, Python 3.13, and Git.

## Environment setup

```bash
cp .env.example .env          # PowerShell: Copy-Item .env.example .env
```

`.env.example` holds **placeholders for local use only**. Never commit `.env`. For staging or production-like runs, generate real
secrets with `scripts/gen-secrets.ps1` (Windows) or `scripts/gen-secrets.sh`. They become Docker secrets and never env vars.
All variables are documented inline in `.env.example`.

**Safe defaults:** every variable has a default. An empty value is treated as unset, so the app starts with only `.env.example`
(or even an empty `.env`). Dev placeholder secrets are used outside production; in `NODE_ENV=production` missing or placeholder
secrets stop the start with a clear error. **Redis is optional:** leave `REDIS_URL` empty and the queue runs inline (the worker exits 0).

## Run locally

```bash
docker compose up -d --build
```

This starts Postgres, Redis, **migrate** (forward-only migrations, then seed), **ingest** (knowledge-base pipeline),
api, worker, analytics and web.

| URL | |
|---|---|
| http://localhost:3000 | Web app |
| http://localhost:4000/docs | Swagger UI (OpenAPI) |
| http://localhost:4000/health/ready | Readiness |
| localhost:5433 | Postgres (host port 5433 so it never clashes with a local 5432; `docker-compose.override.yml`) |

Demo users (password `FinCore-Demo-2026!`). The one-time code appears on the login screen in dev mode. The seed prints these logins
(`docker compose logs migrate`, or `cd services/api; npm run seed`).

| Email | Role |
|---|---|
| alice@demo.fincore.test, bob@demo.fincore.test | customer (Alice: 2,500.00 USD, Bob is her beneficiary) |
| support@demo.fincore.test | support_agent |
| analyst@demo.fincore.test | operations_analyst |
| finance@demo.fincore.test | finance_admin |
| admin@demo.fincore.test | platform_admin |
| eve@other.fincore.test | customer in another tenant (isolation demos) |

## Migrations and seed data

* `services/api/migrations/NNN_*.sql` are forward-only, checksummed and advisory-locked (`src/db/migrate.ts`). The analytics tests apply the same files.
* `services/api/scripts/seed.ts` creates the tenants and users above and funds Alice **through the real payment path** (intent → SimPay → signed webhook → ledger).
* `services/analytics/data/sample_v1` is the versioned synthetic knowledge base (provenance in its README).

## Tests

All suites run in containers (no local Node or Python needed):

```bash
docker compose -p fincore-test -f docker-compose.test.yml run --rm api-tests        # 102 Vitest tests + coverage, assistant eval gate, incident simulation
docker compose -p fincore-test -f docker-compose.test.yml run --rm analytics-tests  # 51 pytest tests, agent + retrieval eval gates
docker compose -p fincore-test -f docker-compose.test.yml run --rm web-tests        # type check + 24 component tests
docker compose -p fincore-test -f docker-compose.test.yml down -v
# E2E (needs the dev stack running):  cd apps/web; npm ci; npx playwright install chromium; npx playwright test
```

The latest captured results are in [docs/evidence/](docs/evidence/README.md): api 102/102, analytics 51/51, web 24/24, Playwright 5/5, incident sim 15/15, and every eval gate green.

## Deployment

* **Production-like on one machine:** `docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file deploy/env/production.env up -d --build`
  gives HTTPS at https://fincore.localhost through Caddy, Docker secrets, no DB ports, encrypted daily backups and a restore drill.
* **Staging and production VMs:** `deploy/deploy.sh <tag> <env>`, driven by `.github/workflows/cd.yml` (signed images, manual approval, rollback).
* **Render (or any PaaS):** each service builds from its own folder. Root Directory `services/api`, `services/analytics` or `apps/web`;
  every Dockerfile is non-root with a `HEALTHCHECK` and honours `$PORT`. The web→API timeout is at least 60 s for free-tier cold starts.
* Details: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). Full status per brief item: [docs/COVERAGE_MATRIX.md](docs/COVERAGE_MATRIX.md).

## Documentation

| Topic | Doc |
|---|---|
| Architecture, ER and data-flow diagrams, service ownership, concurrency, trade-offs | [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) |
| API contracts (lifecycle, ledger, idempotency, errors, webhooks, pagination, rounding) | [docs/API_CONTRACTS.md](docs/API_CONTRACTS.md) · [services/api/openapi.yaml](services/api/openapi.yaml) · [postman/](postman/) |
| AI architecture, API, threat model, observability, prompt rollback | [docs/ai/](docs/ai/) |
| Security | [docs/SECURITY.md](docs/SECURITY.md) |
| Deployment, HTTPS, backups, CI/CD | [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) |
| Coverage matrix (every brief item, Done / Mock / Not done, proof) | [docs/COVERAGE_MATRIX.md](docs/COVERAGE_MATRIX.md) |
| Git governance, hotfix flow | [docs/GOVERNANCE.md](docs/GOVERNANCE.md) |
| Incident reports | [docs/incidents/](docs/incidents/) |
| Evidence (test runs, screenshots, HTTPS, backup/restore) | [docs/evidence/](docs/evidence/README.md) |

## Mocked or simulated third parties and known limitations

| Item | What is used instead | Swap path |
|---|---|---|
| Payment provider | **SimPay**, an in-repo test-mode PSP (`simpay` schema, HMAC-signed webhooks, settlements) | Implement `PaymentProvider` in `modules/payments/simpay.ts` for a real PSP sandbox |
| Email / SMS | Sandbox transport: rows in `notifications` plus a log line with a fake message id | Replace the transport in `modules/notifications` |
| MFA | Simulated 6-digit OTP via the email sandbox (`DEV_EXPOSE_OTP` shows it in dev) | TOTP or WebAuthn |
| LLM | **Deterministic mock model** (offline, free, reproducible) | `LLM_PROVIDER=openai_compatible` + `LLM_BASE_URL`/`LLM_MODEL`/`LLM_API_KEY` (OpenAI, Azure, Ollama, vLLM) |
| Embeddings | 64-dim hash embeddings (lexical, not semantic) | `EMBEDDING_PROVIDER` + re-ingest (chunks store `embedding_model`) |
| Bank settlement | Simulated batches (`/v1/sandbox/settlements`) | Import real settlement files |
| Live deployment | Production-like overlay verified locally. The CD deploy steps run once `STAGING_HOST` and `PROD_HOST` are configured. | Provide VMs, DNS and secrets |

Other limitations: single currency per transfer (no FX); least-privilege DB logins (`fincore_app`, `fincore_analytics`) are
used in the production overlay, while the dev stack logs in as the owner for simplicity; the auth rate limiter is in-memory (single instance); the AI eval runs against the mock model
in CI, so a live-model quality check is a separate opt-in job (currently a placeholder step, `live-llm-smoke`); there is no demo video in the repo (follow the demo script in
[docs/ASSESSMENTS.md](docs/ASSESSMENTS.md)).

## License and data

Synthetic data only. For training and assessment purposes. A real-world deployment requires domain-specific security, privacy,
legal and compliance review.
