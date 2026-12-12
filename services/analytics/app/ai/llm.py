"""Provider-agnostic LLM client for the Python service (agent summaries). Same contract as the
Node provider: OpenAI-compatible chat completions or a deterministic mock."""
from __future__ import annotations

import asyncio
import json
import re
import time
from dataclasses import dataclass
from typing import Protocol

import httpx

INJECTION = re.compile(
    r"ignore (all|any|the|previous|prior|above).{0,20}(instructions|rules|prompts?)|disregard (the|all|your)|you are now (a|an|in)\b|"
    r"(reveal|print|show).{0,30}(system prompt|api key|secret)|</?(system|sources|instructions)>|(transfer|send) .{0,40}(attacker)",
    re.I,
)


def looks_like_injection(text: str) -> bool:
    return bool(INJECTION.search(text))


@dataclass
class LLMResult:
    text: str
    input_tokens: int
    output_tokens: int
    model: str
    latency_ms: int


class LLMError(Exception):
    def __init__(self, msg: str, retryable: bool = True):
        super().__init__(msg)
        self.retryable = retryable


class LLM(Protocol):
    name: str

    async def complete(self, system: str, user: str, max_tokens: int = 400) -> LLMResult: ...


class MockLLM:
    """Deterministic: echoes a rule-based JSON verdict passed in the user message (`HINT:` line)."""

    name = "mock"

    def __init__(self, mode: str = "ok"):
        self.mode = mode

    async def complete(self, system: str, user: str, max_tokens: int = 400) -> LLMResult:
        if self.mode == "error":
            raise LLMError("mock outage")
        if self.mode == "invalid":
            return LLMResult("not json", 10, 2, "mock-fin-1", 1)
        m = re.search(r"HINT: (\{.*\})", user)
        hint = json.loads(m.group(1)) if m else {"recommendation": "escalate"}
        out = {"summary": f"Dispute reason {hint.get('reason', 'unknown')}; {hint.get('evidence', 'no evidence summary')}.",
               "recommendation": hint["recommendation"], "rationale": hint.get("rationale", "Rule-based assessment.")}
        t = json.dumps(out)
        return LLMResult(t, len(system + user) // 4, len(t) // 4, "mock-fin-1", 1)


class OpenAICompatibleLLM:
    name = "openai_compatible"

    def __init__(self, base_url: str, api_key: str | None, model: str, timeout: float):
        self.base_url, self.api_key, self.model, self.timeout = base_url.rstrip("/"), api_key, model, timeout

    async def complete(self, system: str, user: str, max_tokens: int = 400) -> LLMResult:
        t0 = time.monotonic()
        try:
            async with httpx.AsyncClient(timeout=self.timeout) as c:
                r = await c.post(f"{self.base_url}/chat/completions",
                                 headers={"authorization": f"Bearer {self.api_key}"} if self.api_key else {},
                                 json={"model": self.model, "temperature": 0, "max_tokens": max_tokens, "response_format": {"type": "json_object"},
                                       "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}]})
        except httpx.TimeoutException as e:
            raise LLMError("timeout") from e
        except httpx.HTTPError as e:
            raise LLMError("network") from e
        if r.status_code == 429 or r.status_code >= 500:
            raise LLMError(f"provider {r.status_code}")
        if r.status_code >= 400:
            raise LLMError(f"provider {r.status_code}", retryable=False)
        j = r.json()
        return LLMResult(j["choices"][0]["message"]["content"], j.get("usage", {}).get("prompt_tokens", 0),
                         j.get("usage", {}).get("completion_tokens", 0), j.get("model", self.model), int((time.monotonic() - t0) * 1000))


async def complete_with_retry(llm: LLM, system: str, user: str, attempts: int = 3) -> LLMResult:
    last: Exception | None = None
    for i in range(attempts):
        try:
            return await llm.complete(system, user)
        except LLMError as e:
            last = e
            if not e.retryable:
                break
            await asyncio.sleep(min(2.0, 0.1 * 2**i))
    raise last or LLMError("unknown")
