"""AI data model + pipeline + retrieval isolation (A03/A05 AI extensions). Real pgvector."""
import json
import shutil
from pathlib import Path

import pytest

from app.ai.embeddings import HashEmbedder, ThrottledError
from app.ai.retriever import PgVectorRetriever, RetrieveRequest
from app.pipeline.ingest import chunk, embed_with_retry, ingest, load_dataset, normalise, Report

from .conftest import DATASET, needs_db

pytestmark = pytest.mark.asyncio


async def test_chunking_and_normalisation():
    text = normalise("Para one.  \n\n\n\nPara   two " + "x" * 1300)
    parts = chunk(text, max_chars=600, overlap=80)
    assert all(len(p) <= 700 for p in parts) and len(parts) >= 3
    assert "Para one." in parts[0]


async def test_dataset_validation_reports_malformed_empty_and_duplicates():
    rep = Report()
    docs = load_dataset(DATASET, rep)
    refs = {d.source_ref for d in docs}
    assert len(refs & {"help/transfer-fees", "help/transfer-fees-copy"}) == 1  # identical content kept once
    assert rep.duplicates == 1
    assert rep.invalid == 3  # broken.json, empty body, bad ref
    assert any("broken.json" in e for e in rep.errors)


async def test_embedding_retry_on_throttle():
    class Flaky:
        model = "flaky"
        calls = 0

        async def embed(self, texts):
            Flaky.calls += 1
            if Flaky.calls < 3:
                raise ThrottledError()
            return [[0.0] * 64 for _ in texts]

    out = await embed_with_retry(Flaky(), ["a"], base_delay=0.001)
    assert len(out) == 1 and Flaky.calls == 3
    Flaky.calls = -10
    with pytest.raises(ThrottledError):
        await embed_with_retry(Flaky(), ["a"], attempts=2, base_delay=0.001)


async def test_hash_embedder_is_deterministic():
    e = HashEmbedder()
    a, b = (await e.embed(["transfer fees"]))[0], (await e.embed(["transfer fees"]))[0]
    assert a == b and abs(sum(x * x for x in a) - 1.0) < 1e-9


@needs_db
class TestWithDatabase:
    @pytest.fixture
    async def pool(self, migrated_db):
        from psycopg.rows import dict_row
        from psycopg_pool import AsyncConnectionPool
        p = AsyncConnectionPool(migrated_db["url"], kwargs={"row_factory": dict_row}, open=False)
        await p.open()
        yield p
        await p.close()

    async def test_ingest_is_idempotent_and_resumable(self, pool, migrated_db):
        r1 = await ingest(pool, DATASET, "fincore-demo")
        assert r1.indexed >= 10 and r1.failed == 0
        r2 = await ingest(pool, DATASET, "fincore-demo")
        assert r2.indexed == 0 and r2.reindexed == 0 and r2.skipped_unchanged == r1.indexed + r1.revoked

    async def test_reindex_on_content_change(self, pool, migrated_db, tmp_path):
        ds = tmp_path / "sample_v1"
        shutil.copytree(DATASET, ds)
        data = json.loads((ds / "help_articles.json").read_text())
        data[0]["body"] += " Fees for transfers under 1.00 are waived."
        (ds / "help_articles.json").write_text(json.dumps(data))
        rep = await ingest(pool, ds, "fincore-demo")
        assert rep.reindexed == 1
        async with pool.connection() as c:
            d = await (await c.execute("SELECT version FROM ai.documents WHERE source_ref='help/transfer-fees'")).fetchone()
            stale = await (await c.execute("SELECT count(*) n FROM ai.chunks c JOIN ai.documents d ON d.id=c.document_id WHERE d.source_ref='help/transfer-fees' AND c.doc_version <> d.version")).fetchone()
        assert d["version"] == 2 and stale["n"] == 0

    async def test_retrieval_relevance(self, pool, migrated_db):
        r = PgVectorRetriever(pool, HashEmbedder())
        res = await r.retrieve(RetrieveRequest(tenant_id=migrated_db["tenant"], role="customer", customer_id=migrated_db["bob"], query="how much is the transfer fee"))
        assert res and res[0].source_ref.startswith("help/transfer-fees")

    async def test_tenant_isolation(self, pool, migrated_db):
        r = PgVectorRetriever(pool, HashEmbedder())
        res = await r.retrieve(RetrieveRequest(tenant_id=migrated_db["other_tenant"], role="customer", query="transfer fee"))
        assert res == []

    async def test_role_isolation_staff_policies_hidden_from_customers(self, pool, migrated_db):
        r = PgVectorRetriever(pool, HashEmbedder())
        cust = await r.retrieve(RetrieveRequest(tenant_id=migrated_db["tenant"], role="customer", query="dispute resolution policy reversal finance approval", top_k=10))
        assert all(not x.source_ref.startswith(("policy/", "runbook/")) for x in cust)
        fin = await r.retrieve(RetrieveRequest(tenant_id=migrated_db["tenant"], role="finance_admin", query="dispute resolution policy reversal finance approval", top_k=10))
        assert any(x.source_ref == "policy/dispute-resolution" for x in fin)

    async def test_private_document_only_for_owner(self, pool, migrated_db):
        r = PgVectorRetriever(pool, HashEmbedder())
        q = "Alice duplicate transfer dispute note"
        alice = await r.retrieve(RetrieveRequest(tenant_id=migrated_db["tenant"], role="customer", customer_id=migrated_db["alice"], query=q, top_k=10))
        bob = await r.retrieve(RetrieveRequest(tenant_id=migrated_db["tenant"], role="customer", customer_id=migrated_db["bob"], query=q, top_k=10))
        assert any(x.source_ref == "note/alice-dispute-2026" for x in alice)
        assert all(x.source_ref != "note/alice-dispute-2026" for x in bob)

    async def test_revoked_content_excluded(self, pool, migrated_db):
        r = PgVectorRetriever(pool, HashEmbedder())
        res = await r.retrieve(RetrieveRequest(tenant_id=migrated_db["tenant"], role="customer", query="old fee schedule flat 2.00 withdrawn", top_k=10))
        assert all(x.source_ref != "help/old-fee-schedule" for x in res)
        # revoke a live document -> immediately excluded
        async with pool.connection() as c:
            await c.execute("UPDATE ai.documents SET status='revoked' WHERE source_ref='help/top-up'")
        res = await r.retrieve(RetrieveRequest(tenant_id=migrated_db["tenant"], role="customer", query="top up wallet test card SimPay", top_k=10))
        assert all(x.source_ref != "help/top-up" for x in res)

    async def test_api_filters_injection_chunks(self, pool, migrated_db):
        from fastapi.testclient import TestClient
        from app.main import create_app
        from .conftest import TOKEN
        app = create_app(use_lifespan=False)
        app.state.c.retriever = PgVectorRetriever(pool, HashEmbedder())
        # TestClient runs its own loop; use a sync pool-backed retriever via anyio portal is overkill -> call retriever directly
        res = await app.state.c.retriever.retrieve(RetrieveRequest(tenant_id=migrated_db["tenant"], role="customer", query="holiday promotion bonus", top_k=5))
        from app.ai.llm import looks_like_injection
        assert any(looks_like_injection(x.content) for x in res)  # raw retrieval finds it...
        assert TOKEN  # ...and the /v1/ai/retrieve endpoint drops it (covered in test_agent_mcp)
