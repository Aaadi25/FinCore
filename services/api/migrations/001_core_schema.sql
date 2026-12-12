-- 001_core_schema.sql
-- FinCore system of record. Owned by the Express API (schema "public").
-- Money is NUMERIC(20,4): exact decimal; API accepts max 2 dp from clients, fees/interest may use 4 dp internally.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- =====================================================================
-- Tenancy & identity
-- =====================================================================
CREATE TABLE tenants (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name        TEXT NOT NULL UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TYPE user_role AS ENUM ('customer','support_agent','operations_analyst','finance_admin','platform_admin');

CREATE TABLE users (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  email           TEXT NOT NULL CHECK (email = lower(email) AND position('@' in email) > 1),
  password_hash   TEXT NOT NULL,                       -- bcrypt hash, never plaintext
  role            user_role NOT NULL DEFAULT 'customer',
  mfa_enabled     BOOLEAN NOT NULL DEFAULT TRUE,
  failed_logins   INT NOT NULL DEFAULT 0 CHECK (failed_logins >= 0),
  locked_until    TIMESTAMPTZ,
  token_version   INT NOT NULL DEFAULT 0,              -- bump => all access tokens revoked
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (email)
);
CREATE INDEX idx_users_tenant ON users(tenant_id);

-- Short-lived MFA challenges (simulated OTP delivered via sandbox notifier)
CREATE TABLE mfa_challenges (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id),
  purpose      TEXT NOT NULL CHECK (purpose IN ('login','reauth','transaction')),
  code_hash    TEXT NOT NULL,                          -- sha256(code + id); code never stored
  context      JSONB NOT NULL DEFAULT '{}'::jsonb,     -- e.g. {transferId}
  attempts     INT NOT NULL DEFAULT 0 CHECK (attempts <= 5),
  expires_at   TIMESTAMPTZ NOT NULL,
  consumed_at  TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_mfa_user ON mfa_challenges(user_id, created_at DESC);

-- Refresh tokens: stored hashed, rotated on use, family revoked on reuse
CREATE TABLE refresh_tokens (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      UUID NOT NULL REFERENCES users(id),
  family_id    UUID NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  expires_at   TIMESTAMPTZ NOT NULL,
  rotated_at   TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_refresh_family ON refresh_tokens(family_id);

-- =====================================================================
-- Customers, wallets, beneficiaries
-- =====================================================================
CREATE TABLE customers (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  user_id       UUID NOT NULL UNIQUE REFERENCES users(id),
  full_name     TEXT NOT NULL CHECK (length(full_name) BETWEEN 1 AND 120),
  phone         TEXT CHECK (phone ~ '^\+[0-9]{8,15}$'),
  kyc_status    TEXT NOT NULL DEFAULT 'simulated_verified' CHECK (kyc_status IN ('pending','simulated_verified','rejected')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TYPE wallet_status AS ENUM ('active','frozen','closed');

CREATE TABLE wallets (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          UUID NOT NULL REFERENCES tenants(id),
  customer_id        UUID NOT NULL REFERENCES customers(id),
  currency           CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  nickname           TEXT NOT NULL DEFAULT 'Main wallet',
  status             wallet_status NOT NULL DEFAULT 'active',
  -- Cached projection of the ledger, updated in the SAME transaction as ledger entries.
  -- Authoritative balance = SUM(ledger_entries); invariant checked by /ops/ledger/invariants and tests.
  ledger_balance     NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (ledger_balance >= 0),
  held_amount        NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (held_amount >= 0),
  version            BIGINT NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT available_non_negative CHECK (ledger_balance - held_amount >= 0),
  UNIQUE (customer_id, currency, nickname)
);
CREATE INDEX idx_wallets_customer ON wallets(customer_id);

CREATE TABLE beneficiaries (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  customer_id          UUID NOT NULL REFERENCES customers(id),
  display_name         TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  target_wallet_id     UUID NOT NULL REFERENCES wallets(id),
  status               TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_beneficiary_active ON beneficiaries(customer_id, target_wallet_id) WHERE status = 'active';

-- =====================================================================
-- Double-entry ledger
-- =====================================================================
CREATE TYPE ledger_account_type AS ENUM ('asset','liability','revenue','expense','equity');

-- Every wallet has exactly one liability ledger account (money we owe the customer).
-- System accounts (wallet_id NULL) hold provider clearing, settlement bank, fee revenue, suspense.
CREATE TABLE ledger_accounts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID NOT NULL REFERENCES tenants(id),
  code          TEXT NOT NULL,                         -- e.g. WALLET:<uuid>, SYS:PROVIDER_CLEARING:USD
  type          ledger_account_type NOT NULL,
  currency      CHAR(3) NOT NULL,
  wallet_id     UUID UNIQUE REFERENCES wallets(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);

CREATE TYPE journal_kind AS ENUM ('topup','transfer','fee','refund','reversal','settlement','adjustment');

CREATE TABLE journal_transactions (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID NOT NULL REFERENCES tenants(id),
  kind             journal_kind NOT NULL,
  description      TEXT NOT NULL,
  reference_type   TEXT NOT NULL,                      -- 'transfer' | 'payment_intent' | 'refund' | 'settlement'
  reference_id     UUID NOT NULL,
  reverses_id      UUID REFERENCES journal_transactions(id),
  posted_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- one journal per business event: a retry can never post twice
  UNIQUE (reference_type, reference_id, kind)
);
CREATE UNIQUE INDEX uq_single_reversal ON journal_transactions(reverses_id) WHERE reverses_id IS NOT NULL;

CREATE TABLE ledger_entries (
  id              BIGSERIAL PRIMARY KEY,
  journal_id      UUID NOT NULL REFERENCES journal_transactions(id),
  account_id      UUID NOT NULL REFERENCES ledger_accounts(id),
  direction       CHAR(1) NOT NULL CHECK (direction IN ('D','C')),
  amount          NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  currency        CHAR(3) NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_entries_account_time ON ledger_entries(account_id, created_at DESC);
CREATE INDEX idx_entries_journal ON ledger_entries(journal_id);

-- Immutability: ledger entries and journals can never be updated or deleted. Corrections = reversal journals.
CREATE OR REPLACE FUNCTION forbid_mutation() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_RECORD: % on % is not allowed', TG_OP, TG_TABLE_NAME USING ERRCODE = 'P0001';
END; $$ LANGUAGE plpgsql;

CREATE TRIGGER trg_entries_immutable BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
CREATE TRIGGER trg_journal_immutable BEFORE UPDATE OR DELETE ON journal_transactions
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Balanced journals: a DEFERRED constraint trigger runs at COMMIT and rejects any journal whose
-- debits != credits (per currency) or that has fewer than 2 entries.
CREATE OR REPLACE FUNCTION assert_journal_balanced() RETURNS trigger AS $$
DECLARE
  bad RECORD;
BEGIN
  SELECT currency, SUM(CASE WHEN direction='D' THEN amount ELSE -amount END) AS net, COUNT(*) AS n
    INTO bad
    FROM ledger_entries WHERE journal_id = NEW.journal_id
    GROUP BY currency
    HAVING SUM(CASE WHEN direction='D' THEN amount ELSE -amount END) <> 0 OR COUNT(*) < 1
    LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'UNBALANCED_JOURNAL: journal % currency % net %', NEW.journal_id, bad.currency, bad.net
      USING ERRCODE = 'P0002';
  END IF;
  IF (SELECT COUNT(*) FROM ledger_entries WHERE journal_id = NEW.journal_id) < 2 THEN
    RAISE EXCEPTION 'UNBALANCED_JOURNAL: journal % has fewer than 2 entries', NEW.journal_id USING ERRCODE = 'P0002';
  END IF;
  RETURN NULL;
END; $$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_journal_balanced AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION assert_journal_balanced();

-- Entry currency must match its account currency
CREATE OR REPLACE FUNCTION assert_entry_currency() RETURNS trigger AS $$
BEGIN
  IF NEW.currency <> (SELECT currency FROM ledger_accounts WHERE id = NEW.account_id) THEN
    RAISE EXCEPTION 'CURRENCY_MISMATCH: entry currency % does not match account', NEW.currency USING ERRCODE = 'P0003';
  END IF;
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_entry_currency BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION assert_entry_currency();

-- Holds (authorizations) reduce available balance without moving ledger money
CREATE TABLE holds (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id     UUID NOT NULL REFERENCES wallets(id),
  amount        NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  reason        TEXT NOT NULL,
  reference_id  UUID,
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','released','captured')),
  expires_at    TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_at   TIMESTAMPTZ
);
CREATE INDEX idx_holds_wallet_active ON holds(wallet_id) WHERE status = 'active';

-- =====================================================================
-- Idempotency
-- =====================================================================
CREATE TABLE idempotency_keys (
  scope           TEXT NOT NULL,                       -- e.g. user id + route
  key             TEXT NOT NULL CHECK (length(key) BETWEEN 8 AND 100),
  request_hash    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress','completed')),
  response_code   INT,
  response_body   JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

-- =====================================================================
-- Transfers
-- =====================================================================
CREATE TYPE transfer_status AS ENUM ('pending_confirmation','processing','completed','failed','reversed','cancelled');

CREATE TABLE transfers (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  initiated_by          UUID NOT NULL REFERENCES users(id),
  source_wallet_id      UUID NOT NULL REFERENCES wallets(id),
  destination_wallet_id UUID NOT NULL REFERENCES wallets(id),
  beneficiary_id        UUID REFERENCES beneficiaries(id),
  amount                NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  fee                   NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (fee >= 0),
  currency              CHAR(3) NOT NULL,
  memo                  TEXT CHECK (length(memo) <= 140),
  status                transfer_status NOT NULL,
  failure_code          TEXT,
  idempotency_key       TEXT NOT NULL,
  journal_id            UUID REFERENCES journal_transactions(id),
  reversal_journal_id   UUID REFERENCES journal_transactions(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_wallet_id <> destination_wallet_id),
  UNIQUE (initiated_by, idempotency_key)
);
CREATE INDEX idx_transfers_source_time ON transfers(source_wallet_id, created_at DESC);
CREATE INDEX idx_transfers_dest_time ON transfers(destination_wallet_id, created_at DESC);

-- Explicit state machine enforced in the database too (defense in depth)
CREATE OR REPLACE FUNCTION assert_transfer_transition() RETURNS trigger AS $$
BEGIN
  IF OLD.status = NEW.status THEN RETURN NEW; END IF;
  IF NOT (
    (OLD.status = 'pending_confirmation' AND NEW.status IN ('processing','cancelled','failed')) OR
    (OLD.status = 'processing'           AND NEW.status IN ('completed','failed')) OR
    (OLD.status = 'completed'            AND NEW.status = 'reversed')
  ) THEN
    RAISE EXCEPTION 'INVALID_STATE_TRANSITION: transfer % -> %', OLD.status, NEW.status USING ERRCODE = 'P0004';
  END IF;
  NEW.updated_at = now();
  RETURN NEW;
END; $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_transfer_transition BEFORE UPDATE ON transfers FOR EACH ROW EXECUTE FUNCTION assert_transfer_transition();

-- =====================================================================
-- Payment intents (top-ups via simulated provider), refunds, provider events, settlements
-- =====================================================================
CREATE TYPE payment_intent_status AS ENUM ('requires_payment','processing','succeeded','failed','canceled','refunded','partially_refunded');

CREATE TABLE payment_intents (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  customer_id           UUID NOT NULL REFERENCES customers(id),
  wallet_id             UUID NOT NULL REFERENCES wallets(id),
  amount                NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  currency              CHAR(3) NOT NULL,
  status                payment_intent_status NOT NULL DEFAULT 'requires_payment',
  provider              TEXT NOT NULL DEFAULT 'simpay',
  provider_payment_id   TEXT UNIQUE,
  refunded_amount       NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (refunded_amount >= 0),
  idempotency_key       TEXT NOT NULL,
  journal_id            UUID REFERENCES journal_transactions(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (refunded_amount <= amount),
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX idx_pi_customer_time ON payment_intents(customer_id, created_at DESC);

CREATE TABLE refunds (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            UUID NOT NULL REFERENCES tenants(id),
  payment_intent_id    UUID NOT NULL REFERENCES payment_intents(id),
  amount               NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  reason               TEXT NOT NULL CHECK (length(reason) BETWEEN 3 AND 200),
  status               TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed')),
  requested_by         UUID NOT NULL REFERENCES users(id),
  provider_refund_id   TEXT UNIQUE,
  idempotency_key      TEXT NOT NULL,
  journal_id           UUID REFERENCES journal_transactions(id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (requested_by, idempotency_key)
);

-- Every inbound webhook is stored once (dedupe on provider event id), then processed by a worker.
CREATE TABLE provider_events (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider           TEXT NOT NULL,
  provider_event_id  TEXT NOT NULL,
  type               TEXT NOT NULL,
  payload            JSONB NOT NULL,
  status             TEXT NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','failed','ignored')),
  attempts           INT NOT NULL DEFAULT 0,
  last_error         TEXT,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at       TIMESTAMPTZ,
  UNIQUE (provider, provider_event_id)
);
CREATE INDEX idx_provider_events_status ON provider_events(status, received_at);

CREATE TABLE settlements (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES tenants(id),
  provider              TEXT NOT NULL,
  provider_settlement_id TEXT NOT NULL,
  currency              CHAR(3) NOT NULL,
  gross_amount          NUMERIC(20,4) NOT NULL CHECK (gross_amount >= 0),
  fee_amount            NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
  status                TEXT NOT NULL CHECK (status IN ('pending','settled','failed')),
  payment_ids           TEXT[] NOT NULL DEFAULT '{}',
  failure_reason        TEXT,
  journal_id            UUID REFERENCES journal_transactions(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (provider, provider_settlement_id)
);

-- =====================================================================
-- Disputes
-- =====================================================================
CREATE TYPE dispute_status AS ENUM ('open','investigating','resolved_customer_favor','resolved_rejected','escalated');

CREATE TABLE disputes (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  customer_id     UUID NOT NULL REFERENCES customers(id),
  transfer_id     UUID REFERENCES transfers(id),
  payment_intent_id UUID REFERENCES payment_intents(id),
  reason_code     TEXT NOT NULL CHECK (reason_code IN ('unauthorized','not_received','duplicate','incorrect_amount','other')),
  description     TEXT NOT NULL CHECK (length(description) BETWEEN 10 AND 2000),
  status          dispute_status NOT NULL DEFAULT 'open',
  assigned_to     UUID REFERENCES users(id),
  resolution_note TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(transfer_id, payment_intent_id) = 1)
);
CREATE INDEX idx_disputes_status ON disputes(tenant_id, status, created_at DESC);
CREATE UNIQUE INDEX uq_dispute_open_transfer ON disputes(transfer_id) WHERE status IN ('open','investigating','escalated');

-- =====================================================================
-- Reconciliation & risk
-- =====================================================================
CREATE TABLE reconciliation_runs (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  provider        TEXT NOT NULL,
  period_start    TIMESTAMPTZ NOT NULL,
  period_end      TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('running','balanced','breaks_found','failed')),
  summary         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_by      UUID REFERENCES users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (period_end > period_start)
);

CREATE TABLE reconciliation_items (
  id               BIGSERIAL PRIMARY KEY,
  run_id           UUID NOT NULL REFERENCES reconciliation_runs(id),
  category         TEXT NOT NULL CHECK (category IN ('matched','missing_internal','missing_provider','amount_mismatch','status_mismatch','failed_settlement')),
  provider_ref     TEXT,
  internal_ref     UUID,
  internal_amount  NUMERIC(20,4),
  provider_amount  NUMERIC(20,4),
  detail           TEXT
);
CREATE INDEX idx_recon_items_run ON reconciliation_items(run_id, category);

CREATE TABLE risk_alerts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       UUID NOT NULL REFERENCES tenants(id),
  customer_id     UUID NOT NULL REFERENCES customers(id),
  transfer_id     UUID REFERENCES transfers(id),
  score           NUMERIC(5,2) NOT NULL CHECK (score BETWEEN 0 AND 100),
  flags           TEXT[] NOT NULL,
  model_version   TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','dismissed','escalated')),
  reviewed_by     UUID REFERENCES users(id),
  review_note     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (transfer_id)
);
CREATE INDEX idx_risk_alerts_status ON risk_alerts(tenant_id, status, created_at DESC);

-- =====================================================================
-- Notifications outbox (email/SMS sandbox) and failed jobs
-- =====================================================================
CREATE TABLE notifications (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         UUID NOT NULL REFERENCES users(id),
  channel         TEXT NOT NULL CHECK (channel IN ('email','sms')),
  template        TEXT NOT NULL,
  dedupe_key      TEXT NOT NULL UNIQUE,
  payload         JSONB NOT NULL,
  status          TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sent','failed')),
  provider_msg_id TEXT,
  attempts        INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at         TIMESTAMPTZ
);

CREATE TABLE failed_jobs (
  id            BIGSERIAL PRIMARY KEY,
  queue         TEXT NOT NULL,
  job_name      TEXT NOT NULL,
  job_id        TEXT NOT NULL,
  payload       JSONB NOT NULL,
  error         TEXT NOT NULL,
  attempts      INT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'dead' CHECK (status IN ('dead','requeued','resolved')),
  failed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (queue, job_id)
);

-- =====================================================================
-- Audit trail: append-only, hash-chained for tamper evidence
-- =====================================================================
CREATE TABLE audit_log (
  id            BIGSERIAL PRIMARY KEY,
  tenant_id     UUID,
  actor_id      UUID,
  actor_role    TEXT,
  action        TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id   TEXT,
  request_id    TEXT,
  ip            TEXT,
  metadata      JSONB NOT NULL DEFAULT '{}'::jsonb,
  prev_hash     TEXT,
  hash          TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_resource ON audit_log(resource_type, resource_id);
CREATE INDEX idx_audit_tenant_time ON audit_log(tenant_id, created_at DESC);
CREATE TRIGGER trg_audit_immutable BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
