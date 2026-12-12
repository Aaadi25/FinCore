# AI-INC-2026-001: LLM provider outage, then hallucinated citations (Assessment 15 AI extension)

**Type:** controlled AI incident exercise · **Severity:** SEV-3 (AI degraded, core banking unaffected) · **Status:** resolved
**Reproduce:** `cd services/api; npm run incident:sim` (the AI part runs after INC-2026-001). Timeline: [sim-output/latest.json](sim-output/latest.json).

## Summary

The primary LLM provider started failing (5xx and timeouts), and the fallback model failed too. After a partial recovery the
provider returned confident answers citing a source id that was never supplied (`S99`) with fabricated numbers
("balance 1,000,000.00, fees waived forever"). Operators disabled the assistant with the kill switch, confirmed that
transfers and payments kept working, restored the provider, re-enabled the flag, and verified grounded answers again.

## Timeline

| Step | What happened | How it was detected | Control that acted |
|---|---|---|---|
| 1 | Provider outage: primary and fallback both error | SSE `error` event `AI_UNAVAILABLE`, `ai.llm_requests.outcome = provider_error`, `fincore_ai_fallback_total`↑, alert `AIFallbackRateHigh` | timeout → 2 retries → fallback model → friendly error, **no stack trace** |
| 2 | Customer uses wallets during the outage | `GET /v1/wallets` → 200 | AI is not on the money path |
| 3 | Provider "recovers" but hallucinates citation `S99` | `outcome = validation_error`. The answer never reaches the user, and an `error` event is sent instead. | Citation grounding check (every `S#` must be a supplied source) |
| 4 | Containment: `PUT /v1/ops/ai/flags/ai.assistant {enabled:false}` | `503 AI_DISABLED` for chat. The `audit_log` has `ai.flag_changed` with actor and request id. | Runtime feature flag (no restart) |
| 5 | Recovery: the provider is fixed (mock mode `ok`) and the flag is turned back on | Chat → 200 with a `done` event and valid citations | n/a |
| 6 | Verification | `ai.llm_requests` shows `provider_error`, `validation_error`, `disabled` and `ok` rows (metadata only). The audit chain verifies `ok`. | n/a |

Tracing: each row in `ai.llm_requests` has `correlation_id` = the request's `x-request-id`, which is also present in the api logs and the
SSE `meta` event. So one user report ("the assistant said my fees are waived") can be traced to the exact prompt version,
model, outcome and cited sources.

## Root cause (scenario)

An upstream provider incident (simulated by `MockProvider.mode = 'error'`, then `'hallucinate'`). The contributing factor was that the
fallback model sits with the same provider, so both failed together.

## Impact

Assistant unavailable for the duration. **No incorrect answer was shown**, because the hallucinated output was rejected. No transfer,
payment, dispute or approval was affected. Agent runs would have degraded to the rule-only assessment
(`test_llm_outage_degrades_to_rules_and_llm_cannot_upgrade_recommendation`).

## Corrective and preventive actions

| Action | Status | Proof |
|---|---|---|
| Configure `LLM_FALLBACK_MODEL` with a **different provider or region** (for example a local Ollama model) | documented | `docs/ai/ARCHITECTURE.md` configuration table |
| Keep the grounding check mandatory, and add the hallucination case to the golden set | done | `ai.test.ts › rejects hallucinated citations…`, eval categories `hallucination_prone` and `invalid_output` in `evals/datasets/assistant_golden_v1.jsonl` |
| Alert on fallback rate and cost spikes | done | `deploy/monitoring/alerts.yml` (`AIFallbackRateHigh`, `AICostSpike`) |
| Kill-switch runbook: flags plus prompt or model rollback | done | `docs/ai/PROMPTS_AND_ROLLBACK.md`, `docs/ai/OBSERVABILITY.md` |
| Preventive test in CI: provider outage, invalid JSON, hallucination, flag off | done | `services/api/tests/integration/ai.test.ts`, `npm run eval` gate |

## Proof of recovery

All AI steps are `PASS` in [sim-output/latest.json](sim-output/latest.json). The final step `recovery after fix + flag on` returned a grounded `done` event.
