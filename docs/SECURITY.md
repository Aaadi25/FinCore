# Security design (Assessment 04 and cross-cutting)

> FinCore is a training simulation. A real deployment needs domain-specific security, privacy, legal and compliance
> review (PCI DSS, KYC/AML, data residency). Nothing here is certified.

## Identity and sessions

| Control | Implementation |
|---|---|
| Passwords | bcrypt (cost 12), minimum 12 characters, generic error messages (no user enumeration) |
| MFA (simulated) | A 6-digit OTP sent by the email sandbox. Only its SHA-256 hash is stored, with a 5-minute expiry, single use, and at most 5 attempts per challenge. `devOtp` is returned only when `DEV_EXPOSE_OTP=true`, which the api refuses in production. |
| Lockout | 5 failed logins → `ACCOUNT_LOCKED` for 15 minutes. Auth endpoints are rate-limited per IP. |
| Access token | JWT HS256, 15 minutes, carries `sub, role, tenant, tv (token_version)`. Every request re-checks `token_version` and role in the DB, so logout-all and role changes take effect immediately. |
| Refresh token | Opaque, random 256-bit. Only its hash is stored. Rotated on every use. **Reuse of an old token revokes the whole family.** 7-day expiry. |
| Step-up (re-auth) | Password + OTP → a 5-minute `X-Reauth-Token`. Required for adding a beneficiary, reversals, refunds, role changes, agent approvals, and disputes resolved with a reversal. |
| Transaction confirmation | Transfers of 1000.00 or more stay `pending_confirmation` until an OTP is confirmed |

## Authorization

RBAC map in `services/api/src/modules/auth/permissions.ts`:

| Role | Can |
|---|---|
| customer | own wallets, beneficiaries, transfers, top-ups, disputes, statements, assistant |
| support_agent | read customers, transfers and disputes in the tenant, manage disputes, run the agent. **No money movement.** |
| operations_analyst | risk alerts, reconciliation, settlements, provider events, ledger inspection, AI metrics |
| finance_admin | reversals, refunds, dispute resolution with reversal, agent approvals |
| platform_admin | users and roles, feature flags, audit, failed-job recovery. **No money movement, no customer data via the assistant.** |

Every query is scoped by `tenant_id` and, for customers, by `customer_id`, so an object from another tenant returns `404`, not `403`.
Tests: `tests/integration/auth.test.ts` (RBAC matrix, cross-tenant IDOR, lockout, refresh reuse, step-up).

## Data protection

* Card numbers are never stored. Beneficiaries are shown masked (`b***@demo.fincore.test`).
* Logs: pino `redact` for the `authorization`, `cookie` and webhook-signature headers and any `password`, `otp`, `code`, `token`, `refreshToken` or `apiKey` field. Error responses never include stack traces.
* The audit log is append-only (UPDATE and DELETE are blocked by a trigger) and hash-chained (`prev_hash`, `hash` = SHA-256 of canonical JSON).
  `GET /v1/ops/audit/verify` recomputes the chain.
* CSV exports have a formula-injection guard.
* The web app keeps the access token in memory and the refresh token in `sessionStorage` (not cookies, so there is no CSRF surface).
  It sets a CSP (`connect-src` limited to the api, `frame-ancestors 'none'`).
* The api uses helmet, a CORS allow-list (`CORS_ORIGINS`), and JSON body limits (100 kb, 256 kb for webhooks).

## Secrets

* Only `.env.example` is committed, with placeholder values. `.env`, `secrets/` and `backups/` are git-ignored.
* Production-like: `scripts/gen-secrets.ps1` or `scripts/gen-secrets.sh` create random secrets in `secrets/*.txt`, which are mounted as Docker
  secrets (`/run/secrets/*`). Services read `*_FILE` variables, so no secret lives in the image, the env or compose.
* CI: gitleaks secret scanning on every PR. GitHub `secrets.*` are used for deploy keys only.
* Rotation: regenerate the file and restart the service. JWT rotation logs everyone out, by design. The webhook secret rotates on both sides.

## Supply chain and runtime

* npm `ci` and pinned Python requirements. Dependabot covers npm, pip, Docker and Actions. `npm audit` and `pip-audit` run in CI. Trivy scans the repository (vulnerabilities, secrets, misconfigurations) and fails on HIGH or CRITICAL findings with a fix available.
* In CD, images are built with an SBOM and signed with cosign (keyless, Sigstore).
* Containers: non-root user, `read_only` root filesystem, `cap_drop: ALL`, `no-new-privileges`, memory and CPU limits, healthchecks,
  `init: true`. The database and Redis sit on an `internal: true` network with no host ports in prod.

## Known gaps (accepted for the simulation)

* In the dev stack the services log in as the owner role for simplicity. The production overlay uses least-privilege logins
  (`fincore_app`: DML only, no DELETE on ledger/journal/audit, no DDL; `fincore_analytics`: `ai` schema only, no money tables),
  see `005_app_login_roles.sql` and [evidence/db-least-privilege.txt](evidence/db-least-privilege.txt).
* The OTP is simulated (sandbox), with no real SMS or TOTP app. There is no WebAuthn.
* There is no WAF, and IP rate limiting is in-memory (single instance).
* HS256 shared secret. Use asymmetric keys (RS256 or EdDSA) and a KMS in a real system.
