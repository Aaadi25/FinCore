"""Tenant- and role-aware retrieval over ai.chunks (pgvector).

Authorization is applied as SQL predicates BEFORE ranking (filter-then-rank), so a chunk from
another tenant, a role that is not allowed, another customer's private document, or a
revoked/deleted/expired document can never be returned — no matter how similar it is.
"""
from __future__ import annotations

from typing import Protocol

from pydantic import BaseModel, Field

from .embeddings import Embedder, to_pgvector

ROLES = ("customer", "support_agent", "operations_analyst", "finance_admin", "platform_admin")


class RetrieveRequest(BaseModel):
    tenant_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    role: str = Field(pattern="^(" + "|".join(ROLES) + ")$")
    customer_id: str | None = Field(None, pattern=r"^[0-9a-f-]{36}$")
    query: str = Field(min_length=1, max_length=1000)
    top_k: int = Field(3, ge=1, le=10)
    source_types: list[str] | None = None


class RetrievedChunk(BaseModel):
    chunk_id: str
    source_ref: str
    source_type: str
    title: str
    content: str
    score: float
    doc_version: int
    embedding_model: str


class Retriever(Protocol):
    async def retrieve(self, req: RetrieveRequest) -> list[RetrievedChunk]: ...


class PgVectorRetriever:
    def __init__(self, pool, embedder: Embedder, min_score: float = 0.05):
        self.pool, self.embedder, self.min_score = pool, embedder, min_score

    async def retrieve(self, req: RetrieveRequest) -> list[RetrievedChunk]:
        [vec] = await self.embedder.embed([req.query])
        sql = """
          SELECT c.id::text AS chunk_id, d.source_ref, d.source_type, d.title, c.content, c.doc_version, c.embedding_model,
                 1 - (c.embedding <=> %(vec)s::vector) AS score
            FROM ai.chunks c JOIN ai.documents d ON d.id = c.document_id
           WHERE c.tenant_id = %(tenant)s::uuid
             AND d.tenant_id = %(tenant)s::uuid
             AND %(role)s::user_role = ANY(c.allowed_roles)
             AND (c.owner_customer_id IS NULL OR c.owner_customer_id = %(customer)s::uuid)
             AND d.status = 'active'
             AND (d.retention_until IS NULL OR d.retention_until >= current_date)
             AND c.doc_version = d.version
             AND c.embedding_model = %(model)s
             AND (%(types)s::text[] IS NULL OR d.source_type = ANY(%(types)s::text[]))
           ORDER BY c.embedding <=> %(vec)s::vector
           LIMIT %(k)s"""
        async with self.pool.connection() as conn:
            rows = await (await conn.execute(sql, {"vec": to_pgvector(vec), "tenant": req.tenant_id, "role": req.role, "customer": req.customer_id,
                                                    "model": self.embedder.model, "types": req.source_types, "k": req.top_k})).fetchall()
        return [RetrievedChunk(**r) for r in rows if r["score"] >= self.min_score]
