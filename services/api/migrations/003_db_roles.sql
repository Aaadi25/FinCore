-- 003_db_roles.sql
-- Least-privilege database roles. Passwords are set out-of-band by deploy/db/init-roles.sh (never in git).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fincore_analytics') THEN
    CREATE ROLE fincore_analytics NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fincore_readonly') THEN
    CREATE ROLE fincore_readonly NOLOGIN;
  END IF;
END $$;

-- Analytics service: full control of the ai schema it owns; NO access to money tables.
GRANT USAGE ON SCHEMA ai TO fincore_analytics;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ai TO fincore_analytics;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ai TO fincore_analytics;
GRANT SELECT ON tenants, customers TO fincore_analytics;

-- Read-only reporting role (ops dashboards / BI): no write access anywhere.
GRANT USAGE ON SCHEMA public, ai TO fincore_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO fincore_readonly;
REVOKE SELECT ON users, refresh_tokens, mfa_challenges FROM fincore_readonly;
