"""Test fixtures. Integration tests use a real Postgres+pgvector database (fincore_pytest),
migrated from the single source of truth: services/api/migrations/*.sql."""
import os
from pathlib import Path

import pytest

os.environ.setdefault("INTERNAL_SERVICE_TOKEN", "internal-test-token-0123456789")
os.environ.setdefault("ANALYTICS_DATABASE_URL", "postgresql://fincore:fincore@localhost:55432/fincore_pytest")
os.environ.setdefault("PROMPTS_DIR", str(Path(__file__).resolve().parents[1] / "prompts"))

MIGRATIONS = Path(__file__).resolve().parents[2] / "api" / "migrations"
DATASET = Path(__file__).resolve().parents[1] / "data" / "sample_v1"
TOKEN = {"authorization": "Bearer internal-test-token-0123456789"}


def _db_available() -> bool:
    try:
        import psycopg
        with psycopg.connect(os.environ["ANALYTICS_DATABASE_URL"], connect_timeout=2):
            return True
    except Exception:
        return False


DB = _db_available()
needs_db = pytest.mark.skipif(not DB, reason="Postgres with pgvector not available")


@pytest.fixture(scope="session")
def migrated_db():
    import psycopg
    url = os.environ["ANALYTICS_DATABASE_URL"]
    with psycopg.connect(url, autocommit=True) as c:
        c.execute("DROP SCHEMA IF EXISTS public CASCADE; DROP SCHEMA IF EXISTS ai CASCADE; DROP SCHEMA IF EXISTS simpay CASCADE; CREATE SCHEMA public;")
        for f in sorted(MIGRATIONS.glob("*.sql")):
            c.execute(f.read_text())
        t1 = c.execute("INSERT INTO tenants(name) VALUES ('fincore-demo') RETURNING id").fetchone()[0]
        t2 = c.execute("INSERT INTO tenants(name) VALUES ('other-tenant') RETURNING id").fetchone()[0]
        u = c.execute("INSERT INTO users(tenant_id, email, password_hash) VALUES (%s,'alice@demo.fincore.test','x') RETURNING id", (t1,)).fetchone()[0]
        alice = c.execute("INSERT INTO customers(tenant_id, user_id, full_name) VALUES (%s,%s,'Alice') RETURNING id", (t1, u)).fetchone()[0]
        u2 = c.execute("INSERT INTO users(tenant_id, email, password_hash) VALUES (%s,'bob@demo.fincore.test','x') RETURNING id", (t1,)).fetchone()[0]
        bob = c.execute("INSERT INTO customers(tenant_id, user_id, full_name) VALUES (%s,%s,'Bob') RETURNING id", (t1, u2)).fetchone()[0]
    return {"url": url, "tenant": str(t1), "other_tenant": str(t2), "alice": str(alice), "bob": str(bob)}
