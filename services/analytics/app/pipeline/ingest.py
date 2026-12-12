"""Reproducible knowledge pipeline (AI extension of Assessment 05).

  load -> validate (Pydantic) -> normalise -> dedupe (content sha256) -> chunk -> embed (batched,
  retry with bounded backoff on throttling) -> upsert document + chunks -> checkpoint per item.

Idempotent & resumable: ai.ingest_jobs records (dataset, item_key, content_sha256). Re-running
skips completed items; a changed document gets version+1 and its chunks are re-indexed; items
removed/revoked in the dataset are marked revoked so retrieval excludes them.

Usage:  python -m app.pipeline.ingest --dataset data/sample_v1 --tenant fincore-demo
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import logging
import re
import sys
import unicodedata
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Literal

from pydantic import BaseModel, Field, ValidationError, field_validator

from ..ai.embeddings import Embedder, HashEmbedder, ThrottledError, to_pgvector

log = logging.getLogger("fincore.pipeline")

ROLE = Literal["customer", "support_agent", "operations_analyst", "finance_admin", "platform_admin"]


class SourceDoc(BaseModel):
    source_ref: str = Field(pattern=r"^[a-z0-9][a-z0-9/_-]{2,120}$")
    source_type: Literal["help_article", "policy", "dispute_note", "ops_runbook"]
    title: str = Field(min_length=3, max_length=200)
    body: str
    allowed_roles: list[ROLE] = Field(min_length=1)
    owner_customer_email: str | None = None
    retention_until: date | None = None
    status: Literal["active", "revoked", "deleted"] = "active"

    @field_validator("body")
    @classmethod
    def not_empty(cls, v: str) -> str:
        if not v or not v.strip():
            raise ValueError("empty content")
        return v


def normalise(text: str) -> str:
    text = unicodedata.normalize("NFKC", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def chunk(text: str, max_chars: int = 600, overlap: int = 80) -> list[str]:
    """Paragraph-aware chunking with a small character overlap for context continuity."""
    paras = [p.strip() for p in text.split("\n\n") if p.strip()]
    chunks: list[str] = []
    cur = ""
    for p in paras:
        if len(cur) + len(p) + 2 <= max_chars:
            cur = f"{cur}\n\n{p}" if cur else p
            continue
        if cur:
            chunks.append(cur)
        while len(p) > max_chars:
            chunks.append(p[:max_chars])
            p = p[max_chars - overlap:]
        cur = (chunks[-1][-overlap:] + " " + p) if chunks and overlap else p
    if cur:
        chunks.append(cur)
    return chunks


def sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


@dataclass
class Report:
    loaded: int = 0
    invalid: int = 0
    duplicates: int = 0
    skipped_unchanged: int = 0
    indexed: int = 0
    reindexed: int = 0
    revoked: int = 0
    failed: int = 0
    chunks: int = 0
    errors: list[str] = field(default_factory=list)


async def embed_with_retry(embedder: Embedder, texts: list[str], attempts: int = 4, base_delay: float = 0.2) -> list[list[float]]:
    for i in range(attempts):
        try:
            return await embedder.embed(texts)
        except ThrottledError:
            if i == attempts - 1:
                raise
            await asyncio.sleep(min(5.0, base_delay * 2**i))
    raise RuntimeError("unreachable")


def load_dataset(path: Path, report: Report) -> list[SourceDoc]:
    docs: list[SourceDoc] = []
    seen_hash: set[str] = set()
    for f in sorted(path.glob("*.json")):
        if f.name == "manifest.json":
            continue
        try:
            raw = json.loads(f.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, UnicodeDecodeError) as e:
            report.invalid += 1
            report.errors.append(f"{f.name}: malformed file ({e.__class__.__name__})")
            continue
        for item in raw if isinstance(raw, list) else [raw]:
            report.loaded += 1
            try:
                d = SourceDoc.model_validate(item)
            except ValidationError as e:
                report.invalid += 1
                report.errors.append(f"{f.name}:{item.get('source_ref', '?') if isinstance(item, dict) else '?'}: {e.errors()[0]['msg']}")
                continue
            d.body = normalise(d.body)
            h = sha(d.body)
            if h in seen_hash and d.status == "active":
                report.duplicates += 1
                continue
            seen_hash.add(h)
            docs.append(d)
    return docs


async def ingest(pool, dataset: Path, tenant_name: str, embedder: Embedder | None = None, embedding_version: int = 1) -> Report:
    embedder = embedder or HashEmbedder()
    report = Report()
    docs = load_dataset(dataset, report)
    async with pool.connection() as conn:
        t = await (await conn.execute("SELECT id FROM tenants WHERE name = %s", (tenant_name,))).fetchone()
        if not t:
            raise SystemExit(f"tenant {tenant_name} not found; run the API seed first")
        tenant_id = t["id"]
    for d in docs:
        h = sha(d.body + "|" + ",".join(sorted(d.allowed_roles)) + "|" + d.status)
        try:
            async with pool.connection() as conn:
                async with conn.transaction():
                    done = await (await conn.execute("SELECT status FROM ai.ingest_jobs WHERE dataset=%s AND item_key=%s AND content_sha256=%s",
                                                    (dataset.name, d.source_ref, h))).fetchone()
                    if done and done["status"] == "done":
                        report.skipped_unchanged += 1
                        continue
                    owner = None
                    if d.owner_customer_email:
                        o = await (await conn.execute("SELECT c.id FROM customers c JOIN users u ON u.id=c.user_id WHERE u.email=%s AND c.tenant_id=%s",
                                                     (d.owner_customer_email, tenant_id))).fetchone()
                        owner = o["id"] if o else None
                    existing = await (await conn.execute("SELECT id, version, content_sha256, status FROM ai.documents WHERE tenant_id=%s AND source_ref=%s FOR UPDATE",
                                                        (tenant_id, d.source_ref))).fetchone()
                    if d.status != "active":
                        if existing:
                            await conn.execute("UPDATE ai.documents SET status=%s, updated_at=now() WHERE id=%s", (d.status, existing["id"]))
                            await conn.execute("DELETE FROM ai.chunks WHERE document_id=%s", (existing["id"],))
                        report.revoked += 1
                    else:
                        if existing:
                            version = existing["version"] + 1
                            await conn.execute(
                                """UPDATE ai.documents SET title=%s, content_sha256=%s, allowed_roles=%s::user_role[], owner_customer_id=%s, status='active',
                                          retention_until=%s, version=%s, source_type=%s, updated_at=now() WHERE id=%s""",
                                (d.title, h, d.allowed_roles, owner, d.retention_until, version, d.source_type, existing["id"]))
                            await conn.execute("DELETE FROM ai.chunks WHERE document_id=%s", (existing["id"],))
                            doc_id = existing["id"]
                            report.reindexed += 1
                        else:
                            version = 1
                            r = await (await conn.execute(
                                """INSERT INTO ai.documents(tenant_id, source_type, source_ref, title, content_sha256, allowed_roles, owner_customer_id, retention_until)
                                   VALUES (%s,%s,%s,%s,%s,%s::user_role[],%s,%s) RETURNING id""",
                                (tenant_id, d.source_type, d.source_ref, d.title, h, d.allowed_roles, owner, d.retention_until))).fetchone()
                            doc_id = r["id"]
                            report.indexed += 1
                        pieces = chunk(f"{d.title}\n\n{d.body}")
                        vectors = await embed_with_retry(embedder, pieces)
                        for i, (p, v) in enumerate(zip(pieces, vectors)):
                            await conn.execute(
                                """INSERT INTO ai.chunks(document_id, tenant_id, allowed_roles, owner_customer_id, chunk_index, content, embedding, embedding_model, embedding_version, doc_version)
                                   VALUES (%s,%s,%s::user_role[],%s,%s,%s,%s::vector,%s,%s,%s)""",
                                (doc_id, tenant_id, d.allowed_roles, owner, i, p, to_pgvector(v), embedder.model, embedding_version, version))
                        report.chunks += len(pieces)
                    await conn.execute(
                        """INSERT INTO ai.ingest_jobs(dataset, item_key, content_sha256, status, attempts) VALUES (%s,%s,%s,'done',1)
                           ON CONFLICT (dataset, item_key, content_sha256) DO UPDATE SET status='done', attempts=ai.ingest_jobs.attempts+1, updated_at=now()""",
                        (dataset.name, d.source_ref, h))
        except Exception as e:  # partial failure: record and continue with the next item
            report.failed += 1
            report.errors.append(f"{d.source_ref}: {e.__class__.__name__}: {str(e)[:200]}")
            log.warning("ingest item failed", extra={"item": d.source_ref})
            async with pool.connection() as conn:
                await conn.execute(
                    """INSERT INTO ai.ingest_jobs(dataset, item_key, content_sha256, status, attempts, error) VALUES (%s,%s,%s,'failed',1,%s)
                       ON CONFLICT (dataset, item_key, content_sha256) DO UPDATE SET status='failed', attempts=ai.ingest_jobs.attempts+1, error=EXCLUDED.error, updated_at=now()""",
                    (dataset.name, d.source_ref, h, str(e)[:500]))
    return report


async def _main() -> int:
    from ..config import get_settings
    from ..db import close_pool, open_pool

    ap = argparse.ArgumentParser()
    ap.add_argument("--dataset", default="data/sample_v1")
    ap.add_argument("--tenant", default="fincore-demo")
    args = ap.parse_args()
    s = get_settings()
    pool = await open_pool(s.database_url)
    try:
        rep = await ingest(pool, Path(args.dataset), args.tenant, embedding_version=s.embedding_version)
    finally:
        await close_pool()
    print(json.dumps(rep.__dict__, indent=2))
    return 0 if rep.failed == 0 else 1


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    sys.exit(asyncio.run(_main()))
