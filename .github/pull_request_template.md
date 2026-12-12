## What & why

## Type
- [ ] feat  - [ ] fix  - [ ] hotfix  - [ ] ledger/calculation change  - [ ] migration  - [ ] prompt/agent change

## Ledger / money checklist (required if ledger, transfer, payment or calculation code changed)
- [ ] Journals stay balanced; no UPDATE/DELETE on ledger tables
- [ ] Idempotency preserved for retried requests/events
- [ ] New/changed Decimal rounding has boundary tests
- [ ] Capstone test (`tests/integration/capstone.test.ts`) passes

## Migration checklist
- [ ] Forward-only, applied migrations not edited (runner refuses changed checksums)
- [ ] Safe under load: no long locks, `CREATE INDEX CONCURRENTLY` for big tables, backfill plan
- [ ] Compatible with the previous app version (expand -> migrate -> contract)
- [ ] Rollback note: compensating migration described
- [ ] Reviewed by a second engineer (@fincore/dba via CODEOWNERS)

## Prompt / agent changes
### Before/After
<!-- representative inputs with old vs new outputs; eval report diff (evals/reports) -->
- Behaviour risk:
- Security risk (injection, data exposure):
- Cost/latency impact:
- Rollback: previous approved version =

## Evidence
- [ ] Tests added/updated  - [ ] CI green  - [ ] Screenshots / logs attached
