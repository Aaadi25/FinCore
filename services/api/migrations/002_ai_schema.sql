-- 002_ai_schema.sql
-- AI/agentic data. Schema "ai" is OWNED by the FastAPI analytics service (documents, chunks, agent runs).
-- ai.llm_requests and ai.feedback are written by the Express API. No authoritative money data lives here:
-- the agent reads balances/transfers through the Express API, never by copying them.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE SCHEMA IF NOT EXISTS ai;

-- Source documents approved for retrieval (help articles, policies, dispute notes, statements summaries)
CREATE TABLE ai.documents (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  source_type     TEXT NOT NULL CHECK (source_type IN ('help_article','policy','dispute_note','ops_runbook')),
  source_ref      TEXT NOT NULL,                       -- stable external reference, e.g. help/fees-v2
  title           TEXT NOT NULL,
  content_sha256  TEXT NOT NULL,                       -- re-index only when content changes
  -- access scope: roles allowed to retrieve, and optionally a single customer owner
  allowed_roles   user_role[] NOT NULL,
  owner_customer_id UUID REFERENCES customers(id),
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked','deleted')),
  retention_until DATE,
  version         INT NOT NULL DEFAULT 1,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source_ref)
);

CREATE TABLE ai.chunks (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id        UUID NOT NULL REFERENCES ai.documents(id) ON DELETE CASCADE,
  tenant_id          UUID NOT NULL,                     -- denormalised for filter-before-rank
  allowed_roles      user_role[] NOT NULL,
  owner_customer_id  UUID,
  chunk_index        INT NOT NULL,
  content            TEXT NOT NULL,
  embedding          vector(64) NOT NULL,
  embedding_model    TEXT NOT NULL,                     -- e.g. hash-embed-v1 / text-embedding-3-small
  embedding_version  INT NOT NULL,
  doc_version        INT NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index, doc_version)
);
CREATE INDEX idx_chunks_tenant ON ai.chunks(tenant_id);
CREATE INDEX idx_chunks_embedding ON ai.chunks USING hnsw (embedding vector_cosine_ops);

-- Pipeline checkpoints (resumable ingestion)
CREATE TABLE ai.ingest_jobs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset       TEXT NOT NULL,
  item_key      TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending','done','failed','skipped')),
  attempts      INT NOT NULL DEFAULT 0,
  error         TEXT,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (dataset, item_key, content_sha256)
);

-- LLM request metadata (no prompt/response bodies, no secrets)
CREATE TABLE ai.llm_requests (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  correlation_id   TEXT NOT NULL,
  tenant_id        UUID,
  user_id          UUID,
  feature          TEXT NOT NULL,
  prompt_id        TEXT NOT NULL,
  prompt_version   TEXT NOT NULL,
  provider         TEXT NOT NULL,
  model            TEXT NOT NULL,
  outcome          TEXT NOT NULL CHECK (outcome IN ('ok','fallback','provider_error','timeout','validation_error','blocked','disabled','rate_limited','cancelled')),
  input_tokens     INT NOT NULL DEFAULT 0,
  output_tokens    INT NOT NULL DEFAULT 0,
  cost_usd         NUMERIC(12,6) NOT NULL DEFAULT 0,
  latency_ms       INT NOT NULL DEFAULT 0,
  attempts         INT NOT NULL DEFAULT 1,
  source_refs      TEXT[] NOT NULL DEFAULT '{}',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_llm_requests_time ON ai.llm_requests(created_at DESC);

CREATE TABLE ai.feedback (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  llm_request_id  UUID NOT NULL REFERENCES ai.llm_requests(id),
  user_id         UUID NOT NULL,
  rating          TEXT NOT NULL CHECK (rating IN ('up','down')),
  correction      TEXT CHECK (length(correction) <= 1000),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (llm_request_id, user_id)
);

-- Agent runs with checkpointed typed state
CREATE TABLE ai.agent_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL,
  workflow        TEXT NOT NULL,                       -- dispute_triage
  workflow_version TEXT NOT NULL,
  requested_by    UUID NOT NULL,
  requested_role  user_role NOT NULL,
  subject_id      UUID NOT NULL,                       -- dispute id
  state           TEXT NOT NULL,                       -- current node
  status          TEXT NOT NULL CHECK (status IN ('running','awaiting_approval','completed','failed','escalated','cancelled')),
  data            JSONB NOT NULL,                      -- typed state (validated by Pydantic)
  steps           INT NOT NULL DEFAULT 0 CHECK (steps <= 20),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_agent_active_subject ON ai.agent_runs(workflow, subject_id) WHERE status IN ('running','awaiting_approval');

CREATE TABLE ai.agent_checkpoints (
  id          BIGSERIAL PRIMARY KEY,
  run_id      UUID NOT NULL REFERENCES ai.agent_runs(id),
  node        TEXT NOT NULL,
  data        JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ai.approvals (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id           UUID NOT NULL REFERENCES ai.agent_runs(id),
  proposed_action  JSONB NOT NULL,                     -- exactly what the agent proposed
  decision         TEXT CHECK (decision IN ('approved','rejected')),
  decided_by       UUID,
  decided_role     user_role,
  decided_at       TIMESTAMPTZ,
  idempotency_key  TEXT NOT NULL UNIQUE,
  execution_result JSONB,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ai.tool_calls (
  id            BIGSERIAL PRIMARY KEY,
  run_id        UUID,
  correlation_id TEXT,
  tool          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('read','write')),
  outcome       TEXT NOT NULL,
  latency_ms    INT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE ai.feature_flags (
  key         TEXT PRIMARY KEY,
  enabled     BOOLEAN NOT NULL,
  updated_by  UUID,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
INSERT INTO ai.feature_flags(key, enabled) VALUES ('ai.assistant', true), ('ai.agent', true), ('ai.retrieval', true);
