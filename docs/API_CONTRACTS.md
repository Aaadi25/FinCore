# FinCore API contracts (Assessment 13)

The machine-readable contract is [`services/api/openapi.yaml`](../services/api/openapi.yaml), served live at `http://localhost:4000/docs` (Swagger UI)
and `/openapi.json`. The Postman collection is [`postman/FinCore.postman_collection.json`](../postman/FinCore.postman_collection.json).
This page explains the **semantics** that a schema alone cannot carry.

> Everything is simulated. Amounts, wallets, payments and settlements are synthetic test data.

## 1. Conventions

| Topic | Rule |
|---|---|
| Base path | `/v1`. Breaking changes require `/v2`. Additive fields are non-breaking, so clients must ignore unknown fields. |
| Auth | `Authorization: Bearer <accessToken>` (JWT, 15 min). Refresh with `POST /v1/auth/refresh` (rotating). |
| Success body | `{ "data": ..., "meta"?: {...}, "requestId": "..." }` |
| Error body | `{ "error": { "code": "INSUFFICIENT_FUNDS", "message": "...", "details"?: ... }, "requestId": "..." }`. Clients branch on `code`, never on `message`. Stack traces are never returned. |
| Correlation | Send `X-Request-Id` (or one is generated). It is echoed in the header, in every body, in logs, in audit, and forwarded to analytics. |
| Money | **Decimal strings**, max 2 decimal places on input (`^(0\|[1-9]\d{0,11})(\.\d{1,2})?$`), always 2dp on output. Never JSON numbers. |
| Currency | ISO-4217 (`USD`, `EUR`, `INR`). A transfer between different currencies is rejected (`CURRENCY_MISMATCH`). There is no FX. |
| Time | ISO-8601 UTC (`2026-12-12T09:05:19.701Z`). |
| Simulation flag | Wallet and statement payloads carry `"simulated": true`. The UI shows a permanent "Simulated" banner. |

## 2. Transfer lifecycle

```mermaid
stateDiagram-v2
  [*] --> processing: POST /transfers (amount < 1000.00)
  [*] --> pending_confirmation: amount >= 1000.00 (OTP challenge issued)
  pending_confirmation --> processing: POST /transfers/{id}/confirm (valid OTP)
  pending_confirmation --> cancelled: cancelled before confirmation
  pending_confirmation --> failed: funds no longer available at confirm time
  processing --> completed: journal posted (same DB transaction)
  processing --> failed: INSUFFICIENT_FUNDS / WALLET_NOT_ACTIVE / LIMIT_EXCEEDED
  completed --> reversed: POST /transfers/{id}/reverse (finance_admin + step-up), or dispute resolved in customer's favour
  failed --> [*]
  reversed --> [*]
```

Transitions are enforced twice: in `transfers.service.ts` and by the `assert_transfer_transition` trigger, which raises
`P0004`, mapped to `409 INVALID_STATE_TRANSITION`. `completed` and `reversed` are terminal for money. A reversal is a
**new** journal (`kind=reversal`, `reverses_id` = original). The original is never edited.

Payment intents: `requires_payment → processing → succeeded | failed`. Refunds: `pending → succeeded | failed`
(`failed` posts a compensating journal that re-credits the wallet). Disputes: `open → investigating → resolved_customer_favor | resolved_rejected | escalated`.

## 3. Ledger semantics

* Double entry. Every journal has at least 2 entries, and **sum of debits = sum of credits** per journal and currency. A deferred
  constraint trigger checks this at COMMIT, so an unbalanced journal can never be committed (`P0002` → 409 CONFLICT, and an alert).
* Entries are **immutable**. UPDATE or DELETE on `ledger_entries` and `journal_transactions` raises `P0001`. Corrections are reversals.
* Wallet accounts are liability accounts (credit = customer has more money). The system accounts are PROVIDER_CLEARING, SETTLEMENT_BANK, FEE_REVENUE, PROVIDER_FEES and SUSPENSE.
* `availableBalance = ledgerBalance - heldAmount`. Holds reserve funds (for example a pending refund) without posting.
* One journal per business event: `UNIQUE(reference_type, reference_id, kind)`. At most one reversal per journal.
* Posting table: [ARCHITECTURE.md §5](ARCHITECTURE.md#5-ledger-postings). Invariants: `GET /v1/ops/ledger/invariants`.

## 4. Idempotency

Required (`Idempotency-Key` header, 8 to 100 chars `[A-Za-z0-9_:.-]`, UUID v4 recommended) on: `POST /transfers`,
`POST /transfers/{id}/reverse`, `POST /payment-intents` and `POST /refunds`.

| Situation | Result |
|---|---|
| First request | Processed. The response is stored under (user + route scope, key) with a SHA-256 hash of the request body. Keys are kept (no expiry in this simulation; a production deployment would purge rows older than 24 h). |
| Same key, same body, finished | The **stored response is replayed** with the same status and body, and the header `Idempotent-Replayed: true`. No new side effects. |
| Same key, different body | `422 IDEMPOTENCY_KEY_REUSED` |
| Same key, first request still running | `409 IDEMPOTENCY_IN_PROGRESS`. Retry later. |
| Missing key | `400 IDEMPOTENCY_KEY_REQUIRED` |

Failed business outcomes (4xx, for example `INSUFFICIENT_FUNDS`) are also stored and replayed. Unexpected 5xx errors release the key so a retry runs again. To try again with different
input, use a new key. The web client generates the key once per form submission and **reuses it on network retry**.

## 5. Fees and rounding

* Transfer fee = `0.25 + 0.50% × amount`, rounded **half-even** (banker's rounding) to 0.01. It is charged to the sender on top of the amount.
  Example: 12.34 → 0.25 + 0.0617 = 0.3117 → **0.31**. Example: 100.00 → **0.75**.
* All arithmetic uses decimal.js (Node) or `decimal.Decimal` (Python). Statement totals, interest and reconciliation are
  computed in the analytics service (`/v1/calc/*`) with `ROUND_HALF_EVEN`.
* Interest (`/v1/calc/interest`) is daily simple accrual on end-of-day balances (ACT/365, with 366 in leap years, or ACT/360), accrued at 4dp and rounded to cents once at posting.

## 6. Error codes

| HTTP | code | Meaning and client action |
|---|---|---|
| 422 | VALIDATION_FAILED | `details[]` has `{path, message}`. Fix the input. |
| 401 | UNAUTHENTICATED / TOKEN_EXPIRED | Refresh the token, or log in. |
| 401 | INVALID_CREDENTIALS / MFA_REQUIRED / MFA_INVALID | Login flow. The message is deliberately generic. |
| 423 | ACCOUNT_LOCKED | 5 failed logins. Locked for 15 minutes. |
| 403 | FORBIDDEN | Role or tenant or ownership check failed. Do not retry. |
| 403 | REAUTH_REQUIRED | Do step-up (`/auth/reauth` → `/auth/reauth/verify`) and resend with `X-Reauth-Token`. |
| 404 | NOT_FOUND | Also returned for other tenants' resources (no existence leak). |
| 409 | CONFLICT / INVALID_STATE_TRANSITION / IDEMPOTENCY_IN_PROGRESS | Re-read the resource state. |
| 400 | IDEMPOTENCY_KEY_REQUIRED | Add the header. |
| 422 | IDEMPOTENCY_KEY_REUSED | Use a new key for a new request. |
| 422 | INSUFFICIENT_FUNDS / CURRENCY_MISMATCH / WALLET_NOT_ACTIVE / LIMIT_EXCEEDED / REFUND_EXCEEDS_PAYMENT | Business rule. Show the message. |
| 400 | WEBHOOK_SIGNATURE_INVALID | Provider side. Check the secret and clock. |
| 429 | RATE_LIMITED / AI_BUDGET_EXCEEDED | Back off and retry later. |
| 503 | AI_DISABLED / AI_UNAVAILABLE / DEPENDENCY_UNAVAILABLE | Degraded mode. Core banking still works. |
| 500 | INTERNAL_ERROR | Report the `requestId`. |

## 7. Webhook signatures (SimPay test mode)

```
SimPay-Signature: t=1765500000,v1=5f2c...hex
v1 = HEX( HMAC_SHA256( WEBHOOK_SECRET_SIMPAY, t + "." + rawBody ) )
```

* The **raw body** is verified before JSON parsing (the route is mounted before `express.json`). The comparison is constant-time.
* `|now - t| > 300 s` → rejected, which blocks replay of old captured deliveries.
* The receiver returns `200` quickly after storing the event (`provider_events`, unique on provider event id). Processing is
  async in the worker. A duplicate delivery returns `200 {"duplicate": true}` and does nothing.
* Event types: `payment.succeeded`, `payment.failed`, `refund.succeeded`, `refund.failed`, `settlement.paid`, `settlement.failed`.
* A stuck event (still `received` after 1 min) is re-enqueued by the worker sweep. After 5 failed attempts it goes to `failed_jobs`
  (dead letter), and can be replayed with `POST /v1/ops/jobs/failed/{id}/requeue`.

## 8. Pagination

Cursor-based on `(created_at DESC, id DESC)`: `?limit=1..100&cursor=<meta.nextCursor>`. The cursor is opaque base64url.
A stable sort means no duplicates or gaps while new rows are inserted. Backed by composite indexes such as `idx_entries_account_time`.

## 9. Statement export

`GET /v1/wallets/{id}/statement?from&to&format=json|csv`. The period is at most 366 days.

* Built from the immutable ledger entries, not the cached balance, so it is reproducible. Opening balance = sum of entries before `from`, and closing = opening + credits − debits with a running balance per line. The same identity is independently checked by the Python Decimal engine (`POST /v1/calc/statement`, covered by `services/analytics/tests/test_calc.py`).
* CSV: a header comment marks it SIMULATED. Any cell starting with `= + - @` or a tab is prefixed with `'` (CSV formula-injection guard).

## 10. Test mode and sandbox

| Endpoint | Purpose |
|---|---|
| `POST /v1/payment-intents/{id}/simulate` | Customer "pays" (`succeeded`/`failed`). SimPay emits a signed webhook through the real receiver path. |
| `POST /v1/sandbox/settlements` `{outcome: paid\|failed}` | Produces a settlement batch for unsettled payments. |
| `POST /v1/sandbox/refunds/{providerRefundId}` `{outcome}` | Decides a refund's provider outcome. |
| `DEV_EXPOSE_OTP=true` | Returns `devOtp` in login and step-up responses. **Refused at startup when NODE_ENV=production.** |

Notifications (email/SMS) go to a sandbox transport: rows in `notifications`, plus a structured log line with a fake
provider message id, de-duplicated by `dedupe_key`.

## 11. AI endpoints

`/v1/ai/*`, the SSE event format, citations, flags and error behaviour are documented in [ai/API.md](ai/API.md).
