"""Tool registry for the dispute-triage agent and the MCP adapter.

Each tool has: name, description, JSON schema (from Pydantic), kind (read|write), allowed roles,
timeout, and an error contract. There is NO generic HTTP/SQL/shell tool: tools call fixed,
allow-listed internal endpoints with validated arguments only.
"""
from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Literal

import httpx
from pydantic import BaseModel, Field, ValidationError

from ..ai.llm import looks_like_injection
from ..ai.retriever import RetrieveRequest, Retriever


class ToolError(Exception):
    def __init__(self, code: Literal["INVALID_ARGUMENTS", "FORBIDDEN", "NOT_FOUND", "TIMEOUT", "UPSTREAM_ERROR", "INVALID_OUTPUT"], message: str):
        super().__init__(message)
        self.code = code


class DisputeContextArgs(BaseModel):
    dispute_id: str = Field(pattern=r"^[0-9a-f-]{36}$")


class DisputeContextOut(BaseModel):
    dispute: dict
    transfer: dict | None
    recent_transfers: list[dict] = Field(max_length=50)
    risk_alert: dict | None


class SearchPoliciesArgs(BaseModel):
    query: str = Field(min_length=3, max_length=300)


class SearchPoliciesOut(BaseModel):
    results: list[dict] = Field(max_length=5)


class ProposeReversalArgs(BaseModel):
    dispute_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    transfer_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    reason: str = Field(min_length=5, max_length=300)


class ProposeReversalOut(BaseModel):
    approval_required: Literal[True] = True
    proposal: dict


@dataclass
class ToolContext:
    tenant_id: str
    actor_user_id: str
    actor_role: str
    correlation_id: str
    api: "InternalApi"
    retriever: Retriever | None


@dataclass
class Tool:
    name: str
    description: str
    kind: Literal["read", "write"]
    args_model: type[BaseModel]
    out_model: type[BaseModel]
    allowed_roles: tuple[str, ...]
    timeout_s: float
    fn: Callable[[ToolContext, Any], Awaitable[dict]]
    requires_approval: bool = False

    def json_schema(self) -> dict:
        return {
            "name": self.name,
            "description": self.description,
            "kind": self.kind,
            "inputSchema": self.args_model.model_json_schema(),
            "outputSchema": self.out_model.model_json_schema(),
            "authorization": {"roles": list(self.allowed_roles), "requiresHumanApproval": self.requires_approval},
            "timeoutMs": int(self.timeout_s * 1000),
            "errors": ["INVALID_ARGUMENTS", "FORBIDDEN", "NOT_FOUND", "TIMEOUT", "UPSTREAM_ERROR", "INVALID_OUTPUT"],
        }


class InternalApi:
    """Client for the Express internal API (fixed base URL, service token, timeouts, GET retries only)."""

    def __init__(self, base_url: str, token: str, transport: httpx.AsyncBaseTransport | None = None):
        self.base_url, self.token, self.transport = base_url.rstrip("/"), token, transport

    def _client(self) -> httpx.AsyncClient:
        return httpx.AsyncClient(base_url=self.base_url, timeout=5.0, transport=self.transport, headers={"authorization": f"Bearer {self.token}"})

    async def get(self, path: str, params: dict, correlation_id: str) -> dict:
        last: Exception | None = None
        for i in range(3):
            try:
                async with self._client() as c:
                    r = await c.get(path, params=params, headers={"x-request-id": correlation_id})
                if r.status_code == 404:
                    raise ToolError("NOT_FOUND", "resource not found")
                if r.status_code >= 500:
                    raise httpx.HTTPStatusError("upstream", request=r.request, response=r)
                r.raise_for_status()
                return r.json()["data"]
            except ToolError:
                raise
            except (httpx.HTTPError, httpx.TimeoutException) as e:
                last = e
                await asyncio.sleep(0.05 * 2**i)
        raise ToolError("UPSTREAM_ERROR", f"core API unavailable: {last.__class__.__name__ if last else ''}")

    async def post(self, path: str, body: dict, correlation_id: str) -> dict:
        # writes are NOT retried blindly; the idempotency key makes a manual retry safe
        try:
            async with self._client() as c:
                r = await c.post(path, json=body, headers={"x-request-id": correlation_id})
        except httpx.HTTPError as e:
            raise ToolError("UPSTREAM_ERROR", f"core API unavailable: {e.__class__.__name__}") from e
        if r.status_code == 403:
            raise ToolError("FORBIDDEN", "core API refused the action")
        if r.status_code >= 400:
            raise ToolError("UPSTREAM_ERROR", f"core API error {r.status_code}")
        return r.json()["data"]


async def _get_dispute_context(ctx: ToolContext, a: DisputeContextArgs) -> dict:
    return await ctx.api.get(f"/disputes/{a.dispute_id}/context", {"tenant_id": ctx.tenant_id}, ctx.correlation_id)


async def _search_policies(ctx: ToolContext, a: SearchPoliciesArgs) -> dict:
    if ctx.retriever is None:
        return {"results": []}
    res = await ctx.retriever.retrieve(RetrieveRequest(tenant_id=ctx.tenant_id, role=ctx.actor_role, query=a.query, top_k=3, source_types=["policy", "ops_runbook"]))
    return {"results": [{"source_ref": r.source_ref, "title": r.title, "content": r.content[:500]} for r in res if not looks_like_injection(r.content)]}


async def _propose_reversal(ctx: ToolContext, a: ProposeReversalArgs) -> dict:
    # A proposal only. Nothing is executed until a finance_admin approves (see graph.decide).
    return {"approval_required": True, "proposal": {"type": "reverse_transfer", "dispute_id": a.dispute_id, "transfer_id": a.transfer_id, "reason": a.reason}}


TOOLS: dict[str, Tool] = {
    t.name: t
    for t in [
        Tool("get_dispute_context", "Read a dispute, its transfer, recent transfers from the same wallet and any risk alert (tenant-scoped, PII-minimised).",
             "read", DisputeContextArgs, DisputeContextOut, ("support_agent", "finance_admin"), 5.0, _get_dispute_context),
        Tool("search_policies", "Search approved staff policies and runbooks visible to the caller's role.",
             "read", SearchPoliciesArgs, SearchPoliciesOut, ("support_agent", "finance_admin", "operations_analyst"), 3.0, _search_policies),
        Tool("propose_reversal", "Propose reversing the disputed transfer. Creates a pending approval; never moves money by itself.",
             "write", ProposeReversalArgs, ProposeReversalOut, ("support_agent", "finance_admin"), 2.0, _propose_reversal, requires_approval=True),
    ]
}


async def call_tool(name: str, raw_args: dict, ctx: ToolContext, allowed: set[str] | None = None, on_metric: Callable[[str, str, str, int], Awaitable[None]] | None = None) -> dict:
    """Single choke point: allow-list -> role check -> argument validation -> timeout -> output validation."""
    t0 = time.monotonic()
    outcome = "ok"
    tool = TOOLS.get(name)
    try:
        if tool is None or (allowed is not None and name not in allowed):
            outcome = "forbidden"
            raise ToolError("FORBIDDEN", f"tool {name!r} is not allowed")
        if ctx.actor_role not in tool.allowed_roles:
            outcome = "forbidden"
            raise ToolError("FORBIDDEN", f"role {ctx.actor_role} may not call {name}")
        try:
            args = tool.args_model.model_validate(raw_args)
        except ValidationError as e:
            outcome = "invalid_arguments"
            raise ToolError("INVALID_ARGUMENTS", e.errors()[0]["msg"]) from e
        try:
            out = await asyncio.wait_for(tool.fn(ctx, args), timeout=tool.timeout_s)
        except asyncio.TimeoutError as e:
            outcome = "timeout"
            raise ToolError("TIMEOUT", f"{name} timed out") from e
        try:
            return tool.out_model.model_validate(out).model_dump()
        except ValidationError as e:
            outcome = "invalid_output"
            raise ToolError("INVALID_OUTPUT", "tool returned an unexpected shape") from e
    except ToolError as e:
        if outcome == "ok":
            outcome = e.code.lower()
        raise
    finally:
        if on_metric:
            await on_metric(name, tool.kind if tool else "read", outcome, int((time.monotonic() - t0) * 1000))
