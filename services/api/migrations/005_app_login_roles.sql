-- 005_app_login_roles.sql
-- Least-privilege runtime roles. Migrations run as the owner; the services connect as:
--   fincore_app        -> api + worker: DML only (no DDL, cannot drop/alter tables or disable triggers)
--   fincore_analytics  -> analytics + ingest: ai schema + minimal identity lookups, NO money tables (see 003)
-- Roles stay NOLOGIN here. The migration runner grants LOGIN + password only when
-- APP_DB_PASSWORD(_FILE) / ANALYTICS_DB_PASSWORD(_FILE) are provided (never stored in git).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fincore_app') THEN
    CREATE ROLE fincore_app NOLOGIN;
  END IF;
END $$;

GRANT USAGE ON SCHEMA public, ai, simpay TO fincore_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public, ai, simpay TO fincore_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public, ai, simpay TO fincore_app;
-- immutability is enforced by triggers; additionally the app role may never delete ledger or audit rows
REVOKE DELETE ON ledger_entries, journal_transactions, audit_log FROM fincore_app;

-- analytics: owner email lookup during ingestion needs only these two columns of users
GRANT SELECT (id, email) ON users TO fincore_analytics;
GRANT USAGE ON SCHEMA public TO fincore_analytics;

-- future tables created by later migrations inherit the same grants
ALTER DEFAULT PRIVILEGES IN SCHEMA public, ai, simpay GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fincore_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, ai, simpay GRANT USAGE, SELECT ON SEQUENCES TO fincore_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA ai GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fincore_analytics;
