"""Embedding providers. HashEmbedder is deterministic (tests, CI, offline demos); an
OpenAI-compatible embedder can be configured for real semantic search. Dimension fixed at 64 to
match ai.chunks.embedding vector(64); changing model => bump EMBEDDING_VERSION and re-index."""
from __future__ import annotations

import hashlib
import math
import re
from typing import Protocol

import httpx

DIM = 64
_TOKEN = re.compile(r"[a-z0-9]+")
_STOP = {"the", "a", "an", "and", "or", "of", "to", "is", "are", "in", "on", "for", "my", "i", "you", "your", "what", "how", "do", "does", "can", "be", "it", "with"}


class Embedder(Protocol):
    model: str

    async def embed(self, texts: list[str]) -> list[list[float]]: ...


def _stem(w: str) -> str:
    for suf in ("ing", "es", "s", "ed"):
        if len(w) > 4 and w.endswith(suf):
            return w[: -len(suf)]
    return w


class HashEmbedder:
    model = "hash-embed-v1"

    def _one(self, text: str) -> list[float]:
        v = [0.0] * DIM
        toks = [_stem(t) for t in _TOKEN.findall(text.lower()) if t not in _STOP]
        for tok in toks + [f"{a}_{b}" for a, b in zip(toks, toks[1:])]:
            h = hashlib.sha256(tok.encode()).digest()
            idx = int.from_bytes(h[:4], "big") % DIM
            v[idx] += 1.0 if h[4] % 2 == 0 else -1.0
        n = math.sqrt(sum(x * x for x in v)) or 1.0
        return [x / n for x in v]

    async def embed(self, texts: list[str]) -> list[list[float]]:
        return [self._one(t) for t in texts]


class ThrottledError(Exception):
    pass


class OpenAICompatibleEmbedder:
    def __init__(self, base_url: str, api_key: str | None, model: str, timeout: float = 15.0):
        self.base_url, self.api_key, self.model, self.timeout = base_url.rstrip("/"), api_key, model, timeout

    async def embed(self, texts: list[str]) -> list[list[float]]:
        async with httpx.AsyncClient(timeout=self.timeout) as c:
            r = await c.post(f"{self.base_url}/embeddings", json={"model": self.model, "input": texts, "dimensions": DIM},
                             headers={"authorization": f"Bearer {self.api_key}"} if self.api_key else {})
        if r.status_code == 429:
            raise ThrottledError("embedding provider throttled")
        r.raise_for_status()
        return [d["embedding"][:DIM] for d in r.json()["data"]]


def to_pgvector(v: list[float]) -> str:
    return "[" + ",".join(f"{x:.6f}" for x in v) + "]"
