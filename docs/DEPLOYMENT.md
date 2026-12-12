# Deployment and recovery (Assessments 09, 11 and 14)

There are three environments from the **same images and compose files**. Only configuration differs, and no secret is committed.

| | local (dev) | staging | production-like |
|---|---|---|---|
| Command | `docker compose up -d --build` | `deploy/deploy.sh vX.Y.Z staging` | `deploy/deploy.sh vX.Y.Z production` |
| Config | `.env` (from `.env.example`) | `deploy/env/staging.env` + `secrets/*.txt` | `deploy/env/production.env` + `secrets/*.txt` |
| TLS | none (localhost) | Caddy | Caddy (Let's Encrypt for a real domain, internal CA for `*.localhost`) |
| Published ports | web 3000, api 4000 (127.0.0.1 only) | 80/443 only | 80/443 only |
| `DEV_EXPOSE_OTP` | true | false | false (the api refuses to boot otherwise) |
| Secrets | env placeholders | Docker secrets (`/run/secrets`) | Docker secrets |
| Backups | none | daily, encrypted | daily, encrypted, 14-day retention |

## Production-like stack on one machine (Windows PowerShell)

```powershell
.\scripts\gen-secrets.ps1                     # creates secrets\*.txt (random, git-ignored)
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file deploy/env/production.env up -d --build
# browse https://fincore.localhost  (Caddy internal CA; accept the certificate or trust Caddy's root CA)
```

`*.localhost` resolves to 127.0.0.1 in browsers. For `curl` on Windows add `--resolve fincore.localhost:443:127.0.0.1 -k`.
With a real domain, set `FINCORE_DOMAIN` and `ACME_EMAIL` in the env file, point DNS at the VM, and open ports 80/443.
Caddy obtains and renews the certificate itself.

What the overlay changes:

* Caddy terminates TLS, adds HSTS, `nosniff` and a referrer policy, redirects HTTP → HTTPS (308), and **returns 404 for `/internal/*` and `/metrics`**.
* `ports: !reset []` on api and web, so only Caddy is reachable. Postgres and Redis are on `backend` (`internal: true`, no internet, no host ports).
* Secrets are mounted as files. `DATABASE_URL` holds a `${DB_PASSWORD}` placeholder, filled at runtime from `DB_PASSWORD_FILE`.
* The `backup` service runs daily encrypted dumps. The `prometheus` profile adds monitoring.

Evidence captured on 2026-12-12: [evidence/prod-https.txt](evidence/prod-https.txt) (redirect, certificate, headers, blocked
paths, no published DB port, secrets as files) and [evidence/backup-restore.txt](evidence/backup-restore.txt).

## Restricted database access

* Postgres listens only on the internal Docker network. No host port is published in staging or production.
* `password_encryption=scram-sha-256`. The password comes from a Docker secret.
* `003_db_roles.sql` defines `fincore_analytics` (read-write on the `ai` schema, SELECT on tenants and customers only, **no money tables**)
  and `fincore_readonly` (reporting, with no access to users, tokens or MFA tables) as NOLOGIN roles for least-privilege grants.
* `005_app_login_roles.sql` adds `fincore_app` (DML on app schemas; DELETE revoked on `ledger_entries`, `journal_transactions`, `audit_log`; no DDL).
  In the production overlay `migrate` runs as the owner and gives these roles LOGIN with passwords from the Docker secrets
  `app_db_password` and `analytics_db_password` (created by `scripts/gen-secrets.*`). api and worker log in as `fincore_app`,
  analytics and ingest as `fincore_analytics`. Proof: [evidence/db-least-privilege.txt](evidence/db-least-privilege.txt).
* The analytics service never writes ledger tables. It calls the api `/internal/*` with a service token.

## Backups and restore drill

```powershell
# one-off backup (deploy.sh does this before every deploy)
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file deploy/env/production.env run --rm backup once
# restore drill: newest backup -> scratch DB fincore_restore_drill -> checksum + ledger invariant checks
docker compose -f docker-compose.yml -f docker-compose.prod.yml --env-file deploy/env/production.env run --rm --entrypoint /bin/sh backup /backup/restore-drill.sh
```

* Format: `pg_dump -Fc` piped to `openssl enc -aes-256-cbc -pbkdf2 -iter 200000`, keyed by the `backup_key` secret, plus a `.sha256` file.
  **Keep `secrets/backup_key.txt` somewhere other than the backups**, because the backups cannot be read without it.
* The drill verifies the checksum, journal and entry counts, total debits = credits, and wallet cache drift = 0.
* Targets: RPO 24 h (daily dump; add WAL archiving for less), RTO < 30 min for this data size.
* Copy `backups/` off the host (object storage with versioning) in a real deployment.

## CI/CD

| Workflow | Trigger | What it does |
|---|---|---|
| `ci.yml` | PR, push to main | api lint, types, migrations on an empty DB, Vitest with coverage, assistant eval gate · analytics pytest (JUnit report), agent and retrieval eval gate · web type check, unit tests, build · security: gitleaks, npm audit, pip-audit, Trivy fs · images: build all 3, Trivy image scan, compose up, Playwright E2E, ledger invariants · optional live-LLM smoke test (only on a push whose commit message contains `[llm-smoke]`, in the `llm-smoke` environment, non-blocking) |
| `prompt-review.yml` | PR touching `services/*/prompts/`, `evals/` or the agent | validate prompts, run both eval suites, upload reports |
| `cd.yml` | tag `v*.*.*` or manual | build and push to GHCR with SBOM, cosign keyless sign → **staging** (auto) + smoke → **production** (environment with required reviewers = manual approval) → health check → automatic rollback to `PROD_PREVIOUS_VERSION` if it fails |

The deploy steps are skipped (and marked as simulated) until `STAGING_HOST` and `PROD_HOST` repository variables and SSH key
secrets are configured. Everything up to and including the signed images runs for real on GitHub.

## Operating `deploy/deploy.sh`

```
./deploy/deploy.sh v1.0.0 staging
```

It checks out the tag, makes sure `secrets/` exists, takes a pre-deploy backup, builds, runs migrations as a one-shot job, rolls
the services, and waits for `/health/ready`. It records `/var/lib/fincore/current_version` and `previous_version`.
Rollback: `./deploy/deploy.sh <previous> production`.
