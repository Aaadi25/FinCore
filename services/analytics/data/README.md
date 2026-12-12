# Sample knowledge dataset `sample_v1`

**Provenance:** written by hand for this project. Every record is **synthetic**. There are no real customers,
policies of a real bank, card numbers or identity documents.

| File | Content | Access scope |
|---|---|---|
| `manifest.json` | dataset version, file list, embedding model, retention defaults | n/a |
| `help_articles.json` | customer help articles (fees, transfers, disputes, security) | all roles of tenant `fincore-demo` |
| `policies.json` | staff policies (dispute resolution, refunds) | support_agent / finance_admin only |
| `runbooks.json` | ops runbooks (failed settlement, duplicate webhooks) | operations_analyst, finance_admin (+ platform_admin) |
| `z_edge_cases.json` | a duplicate article, a revoked old fee schedule, a doc with an embedded prompt-injection line, a customer-owned note (Alice only), an empty doc, an invalid source ref | mixed: used by tests to prove filtering. Cross-tenant isolation is tested by querying as another tenant (`test_tenant_isolation` in `tests/test_retrieval_pipeline.py`). |
| `broken.json` | intentionally invalid records | rejected by validation, reported in `ai.ingest_jobs` |

**Transformations** (`app/pipeline/ingest.py`): schema validation → NFKC unicode normalisation →
whitespace collapse → paragraph-aware chunking (600 chars, 80 overlap) → SHA-256 content-hash de-duplication →
`hash-embed-v1` (64-dim, deterministic) → upsert with tenant, allowed roles, owner, status, retention and doc_version.

PII redaction happens at question time in the api (`guard.ts`), before anything is sent to the model.

**Limitations:** the dataset is small (tens of chunks). Hash embeddings capture word overlap, not meaning, so
recall on paraphrased questions is lower than a real embedding model would give. The gate is recall@3 ≥ 0.80 on
`evals/datasets/retrieval_golden_v1.json`. To change the version, add `sample_v2/` and bump `doc_version`. Old chunks are revoked, never edited.
