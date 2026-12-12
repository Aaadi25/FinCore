-- 004_simulated_provider.sql
-- "simpay" schema = the EXTERNAL payment provider's own records, simulated locally (test mode).
-- FinCore never trusts these rows directly: it learns about payments only through signed webhooks.
-- Reconciliation compares this provider-side truth with FinCore's payment_intents/settlements.
CREATE SCHEMA IF NOT EXISTS simpay;

CREATE TABLE simpay.payments (
  id            TEXT PRIMARY KEY,                 -- pay_xxx
  merchant_ref  UUID NOT NULL,                    -- our payment_intent id
  amount        NUMERIC(20,4) NOT NULL,
  currency      CHAR(3) NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed','refunded')),
  settlement_id TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE simpay.refunds (
  id          TEXT PRIMARY KEY,
  payment_id  TEXT NOT NULL REFERENCES simpay.payments(id),
  amount      NUMERIC(20,4) NOT NULL,
  status      TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE simpay.outbound_events (
  id          TEXT PRIMARY KEY,                    -- evt_xxx (stable, so replays carry the same id)
  type        TEXT NOT NULL,
  payload     JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
