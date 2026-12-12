# INC-2026-001: Webhook retry storm, failed settlement, unbalanced posting attempt (Assessment 15)

**Type:** simulated incident exercise · **Severity:** SEV-2 (money at risk, no customer impact) · **Status:** resolved
**Reproduce:** `cd services/api; npm run incident:sim` (it resets the disposable `fincore_test` DB). Machine-readable timeline:
[sim-output/latest.json](sim-output/latest.json).

## Summary

During a simulated database slowdown the SimPay provider did not get timely `200`s and re-delivered one
`payment.succeeded` event **20 times concurrently**. In the same window a settlement batch **failed** at the bank, an
operator script tried to post a **one-sided manual credit** to "fix" a balance, and a customer made a **burst of transfers**.
No money was double-credited, the bad posting was refused by the database, the failed settlement was surfaced by
reconciliation, and the burst raised risk alerts for review. The ledger stayed balanced throughout.

## Timeline (UTC, from the simulation run)

| Time | Event | Detection signal |
|---|---|---|
| T+0 s | Top-up 250.00 succeeds at the provider. 20 duplicate webhook deliveries arrive at once. | `provider_events` shows 1 row for the event id. Log line `duplicate webhook ignored` ×19. Metric `fincore_webhooks_total{result="duplicate"}` |
| T+0 s | One delivery is replayed with a 1-hour-old signature | `400 WEBHOOK_SIGNATURE_INVALID`. Alert `WebhookRejectionsSpike` if sustained. |
| T+0 s | Settlement batch → `settlement.failed` | Reconciliation run reports a `failed_settlement` break, and PROVIDER_CLEARING is not cleared |
| T+0 s | Direct SQL attempt: a journal with a single 999.00 credit entry | COMMIT refused: `UNBALANCED_JOURNAL` (deferred constraint trigger). The wallet balance stays unchanged. |
| T+1 s | 6 transfers in a few seconds from one wallet | `risk_alerts` with flag `HIGH_VELOCITY_1H` (decision support, analyst review) |
| T+1 s | Latency check | Transfer p95 = 22 ms in-process (SLO alert `SlowTransfers` > 1 s) |
| T+1 s | Invariant check | `GET /v1/ops/ledger/invariants` → `ok: true`, debits = credits = 372.10, no wallet drift |
| T+2 s | Audit chain verify | `ok: true`, 23 records, no break |

## Root cause (scenario)

1. **Duplicates.** Webhooks are at-least-once. Slow acknowledgements made the provider retry aggressively. *Contained by design:*
   a unique `(provider, provider_event_id)` constraint, a row lock while processing, and `UNIQUE(reference_type, reference_id, kind)` on journals.
2. **Failed settlement.** It was the bank side (simulated). The ledger correctly did **not** move PROVIDER_CLEARING → SETTLEMENT_BANK, so
   the clearing balance stays open until a successful batch arrives.
3. **Unbalanced attempt.** A manual "fix" bypassed the service layer. *Contained* by the database-level balance trigger. Corrections must
   be adjustment journals with two sides, through code review.
4. **Burst.** This was legitimate test traffic, but it matched the velocity rule, so alerts went to manual review. Nothing was auto-blocked.

## Impact

Zero double credits or debits, zero data loss, zero customer-visible errors. One settlement (simulated) is delayed until the next batch.

## Corrective and preventive actions

| Action | Status | Proof |
|---|---|---|
| Keep acknowledging webhooks fast: store, return 200, then process async in the worker. The sweep re-enqueues events stuck in `received` for over 1 min. | done | `payments.service.ts`, `worker.ts` |
| Dead-letter after 5 failed attempts, with operator requeue | done | `failed_jobs`, `POST /v1/ops/jobs/failed/{id}/requeue`, Ops UI |
| Reconciliation run after every settlement import, with failed batches listed | done | `capstone.test.ts`, the reconciliation tab |
| Block direct writes to ledger tables. Corrections only through reviewed adjustment journals. | done (DB trigger) | `payments-ledger.test.ts` (unbalanced / immutable cases) |
| Regression tests: duplicate and concurrent webhooks, replayed signature, failed settlement, reversal, concurrency | done | `tests/integration/capstone.test.ts`, `payments-ledger.test.ts`, `transfers.test.ts` |
| Runbooks retrievable by ops through the assistant and agent | done | `runbook/duplicate-webhooks`, `runbook/failed-settlement` |

## Proof of recovery

`ALL CHECKS PASSED` in [sim-output/latest.json](sim-output/latest.json), plus `GET /v1/ops/ledger/invariants` → `ok: true` and
`GET /v1/ops/audit/verify` → `ok: true`.
