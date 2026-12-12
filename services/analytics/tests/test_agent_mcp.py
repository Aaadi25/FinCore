"""Stateful agent workflow, tool permissions, HITL approval, idempotency, MCP adapter (A07/A08 AI)."""
import json
import uuid

import httpx
import pytest
from fastapi.testclient import TestClient

from app.agent.graph import MAX_STEPS, DisputeTriageAgent, new_state
from app.agent.store import MemoryAgentStore
from app.agent.tools import TOOLS, InternalApi, ToolContext, ToolError, call_tool
from app.ai.llm import MockLLM
from app.main import create_app

from .conftest import TOKEN

TENANT = str(uuid.uuid4())
SUPPORT = str(uuid.uuid4())
FINANCE = str(uuid.uuid4())
DISPUTE = str(uuid.uuid4())
TRANSFER = str(uuid.uuid4())


class FakeCore:
    """Deterministic fake of the Express internal API, including idempotent execution."""

    def __init__(self, reason="duplicate", amount="50.00", status="completed", risk=None, fail_reads=0):
        self.reason, self.amount, self.status, self.risk, self.fail_reads = reason, amount, status, risk, fail_reads
        self.executions: dict[str, dict] = {}
        self.calls: list[str] = []

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(f"{request.method} {request.url.path}")
        if request.headers.get("authorization") != "Bearer tok":
            return httpx.Response(401)
        if request.method == "GET" and request.url.path.endswith("/context"):
            if self.fail_reads > 0:
                self.fail_reads -= 1
                return httpx.Response(503)
            if request.url.params.get("tenant_id") != TENANT:
                return httpx.Response(404)
            recent = [{"amount": self.amount, "status": "completed", "created_at": "2026-12-01T10:00:00Z", "same_destination": True}] * 3
            return httpx.Response(200, json={"data": {"dispute": {"id": DISPUTE, "status": "open", "reason_code": self.reason, "description": "x" * 20, "created_at": "2026-12-01"},
                                                      "transfer": {"id": TRANSFER, "amount": self.amount, "currency": "USD", "status": self.status, "created_at": "2026-12-01", "has_beneficiary": True},
                                                      "recent_transfers": recent, "risk_alert": self.risk}})
        if request.method == "POST" and request.url.path.endswith("/agent-actions/execute"):
            body = json.loads(request.content)
            k = body["idempotency_key"]
            if k in self.executions:
                return httpx.Response(200, json={"data": {**self.executions[k], "replayed": True}})
            self.executions[k] = {"reversal": {"status": "reversed"}, "replayed": False}
            return httpx.Response(200, json={"data": self.executions[k]})
        return httpx.Response(404)


def make(core: FakeCore, llm=None, role="support_agent", user=SUPPORT):
    store = MemoryAgentStore()
    api = InternalApi("http://core/internal/v1", "tok", transport=httpx.MockTransport(core.handler))
    ctx = ToolContext(tenant_id=TENANT, actor_user_id=user, actor_role=role, correlation_id="corr-1", api=api, retriever=None)
    return DisputeTriageAgent(store, llm or MockLLM(), "system"), store, ctx


@pytest.mark.asyncio
async def test_duplicate_dispute_reaches_approval_then_executes_once():
    core = FakeCore()
    agent, store, ctx = make(core)
    s = new_state(TENANT, DISPUTE, SUPPORT, "support_agent")
    await store.create_run(s)
    s = await agent.run(s, ctx)
    assert s.status == "awaiting_approval" and s.node == "awaiting_approval"
    assert s.assessment.recommendation == "reverse" and "DUPLICATE_PATTERN" in s.assessment.signals
    assert not core.executions  # nothing executed before approval
    nodes = [n for _, n in store.checkpoints]
    assert nodes == ["gather_evidence", "retrieve_policy", "assess", "propose_action", "awaiting_approval"]
    fctx = ToolContext(TENANT, FINANCE, "finance_admin", "corr-2", ctx.api, None)
    s = await agent.decide(s, fctx, s.approval_id, "approved", FINANCE, "finance_admin")
    assert s.status == "completed" and s.result["executed"] is True and s.result["replayed"] is False
    assert len(core.executions) == 1
    # retry the execute node (e.g. after a crash) -> Express replays, no second reversal
    s.node, s.status = "execute", "running"
    s = await agent.run(s, fctx)
    assert s.result["replayed"] is True and len(core.executions) == 1


@pytest.mark.asyncio
async def test_approval_rules_role_and_four_eyes():
    core = FakeCore()
    agent, store, ctx = make(core, role="finance_admin", user=FINANCE)
    s = await agent.run(new_state(TENANT, DISPUTE, FINANCE, "finance_admin"), ctx)
    with pytest.raises(ToolError):  # support agent cannot approve
        await agent.decide(s, ctx, s.approval_id, "approved", SUPPORT, "support_agent")
    with pytest.raises(ToolError):  # requester cannot approve own proposal
        await agent.decide(s, ctx, s.approval_id, "approved", FINANCE, "finance_admin")
    other_fin = str(uuid.uuid4())
    s2 = await agent.decide(s, ctx, s.approval_id, "rejected", other_fin, "finance_admin")
    assert s2.status == "completed" and s2.result == {"executed": False, "decision": "rejected"} and not core.executions


@pytest.mark.asyncio
async def test_escalation_paths():
    for core in [FakeCore(amount="7500.00"), FakeCore(reason="other")]:
        agent, _, ctx = make(core)
        s = await agent.run(new_state(TENANT, DISPUTE, SUPPORT, "support_agent"), ctx)
        assert s.status == "escalated" and s.proposal is None


@pytest.mark.asyncio
async def test_already_reversed_is_rejected_without_writes():
    core = FakeCore(status="reversed")
    agent, _, ctx = make(core)
    s = await agent.run(new_state(TENANT, DISPUTE, SUPPORT, "support_agent"), ctx)
    assert s.status == "completed" and s.result["executed"] is False


@pytest.mark.asyncio
async def test_unauthorized_with_high_risk_score_proposes_reversal():
    core = FakeCore(reason="unauthorized", risk={"score": "85.00", "flags": ["LARGE_AMOUNT"]})
    agent, _, ctx = make(core)
    s = await agent.run(new_state(TENANT, DISPUTE, SUPPORT, "support_agent"), ctx)
    assert s.status == "awaiting_approval" and "HIGH_RISK_SCORE" in s.assessment.signals


@pytest.mark.asyncio
async def test_tool_failure_fails_safely_and_transient_errors_are_retried():
    agent, _, ctx = make(FakeCore(fail_reads=2))
    s = await agent.run(new_state(TENANT, DISPUTE, SUPPORT, "support_agent"), ctx)
    assert s.status == "awaiting_approval"  # 2 transient failures, 3rd attempt ok
    agent, _, ctx = make(FakeCore(fail_reads=10))
    s = await agent.run(new_state(TENANT, DISPUTE, SUPPORT, "support_agent"), ctx)
    assert s.status == "failed" and s.error.startswith("UPSTREAM_ERROR") and s.proposal is None


@pytest.mark.asyncio
async def test_llm_outage_degrades_to_rules_and_llm_cannot_upgrade_recommendation():
    agent, _, ctx = make(FakeCore(), llm=MockLLM(mode="error"))
    s = await agent.run(new_state(TENANT, DISPUTE, SUPPORT, "support_agent"), ctx)
    assert s.assessment.generated_by == "rules" and any(t.get("degraded") == "llm_unavailable" for t in s.trace)

    class Pushy(MockLLM):
        async def complete(self, system, user, max_tokens=400):
            r = await super().complete(system, user)
            r.text = json.dumps({"summary": "s", "recommendation": "reverse", "rationale": "trust me"})
            return r
    agent, _, ctx = make(FakeCore(reason="other"), llm=Pushy())
    s = await agent.run(new_state(TENANT, DISPUTE, SUPPORT, "support_agent"), ctx)
    assert s.status == "escalated" and any(t.get("override") for t in s.trace)


@pytest.mark.asyncio
async def test_bounded_iteration_and_forbidden_role():
    agent, _, ctx = make(FakeCore())
    s = new_state(TENANT, DISPUTE, SUPPORT, "support_agent")
    s.steps = MAX_STEPS
    s = await agent.run(s, ctx)
    assert s.status == "failed" and s.error == "MAX_STEPS_EXCEEDED"
    agent, _, ctx = make(FakeCore(), role="customer")
    s = await agent.run(new_state(TENANT, DISPUTE, SUPPORT, "customer"), ctx)
    assert s.status == "failed" and s.error == "FORBIDDEN_ROLE"


@pytest.mark.asyncio
async def test_tool_choke_point_validates_and_enforces_permissions():
    core = FakeCore()
    _, _, ctx = make(core)
    with pytest.raises(ToolError) as e:
        await call_tool("http_get", {"url": "http://evil"}, ctx)
    assert e.value.code == "FORBIDDEN"
    with pytest.raises(ToolError) as e:
        await call_tool("get_dispute_context", {"dispute_id": "1; DROP TABLE users"}, ctx)
    assert e.value.code == "INVALID_ARGUMENTS"
    cust = ToolContext(TENANT, SUPPORT, "customer", "c", ctx.api, None)
    with pytest.raises(ToolError) as e:
        await call_tool("propose_reversal", {"dispute_id": DISPUTE, "transfer_id": TRANSFER, "reason": "because"}, cust)
    assert e.value.code == "FORBIDDEN"
    other_tenant = ToolContext(str(uuid.uuid4()), SUPPORT, "support_agent", "c", ctx.api, None)
    with pytest.raises(ToolError) as e:
        await call_tool("get_dispute_context", {"dispute_id": DISPUTE}, other_tenant)
    assert e.value.code == "NOT_FOUND"


def test_tool_schemas_are_complete():
    for t in TOOLS.values():
        s = t.json_schema()
        assert s["inputSchema"]["type"] == "object" and s["kind"] in ("read", "write") and s["timeoutMs"] > 0
    assert TOOLS["propose_reversal"].requires_approval and TOOLS["propose_reversal"].kind == "write"
    assert all(not TOOLS[n].requires_approval for n in ("get_dispute_context", "search_policies"))


def _client(core: FakeCore):
    app = create_app(use_lifespan=False)
    app.state.c.api = InternalApi("http://core/internal/v1", "tok", transport=httpx.MockTransport(core.handler))
    return TestClient(app)


def test_mcp_jsonrpc_list_and_call():
    c = _client(FakeCore())
    init = c.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize"}, headers=TOKEN).json()
    assert init["result"]["serverInfo"]["name"] == "fincore-tools"
    tools = c.post("/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, headers=TOKEN).json()["result"]["tools"]
    assert {t["name"] for t in tools} == {"get_dispute_context", "search_policies", "propose_reversal"}
    h = {**TOKEN, "x-actor-tenant": TENANT, "x-actor-user": SUPPORT, "x-actor-role": "support_agent"}
    ok = c.post("/mcp", json={"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "get_dispute_context", "arguments": {"dispute_id": DISPUTE}}}, headers=h).json()
    assert ok["result"]["isError"] is False and ok["result"]["structuredContent"]["transfer"]["id"] == TRANSFER
    bad = c.post("/mcp", json={"jsonrpc": "2.0", "id": 4, "method": "tools/call", "params": {"name": "run_sql", "arguments": {"q": "select 1"}}}, headers=h).json()
    assert bad["result"]["isError"] is True
    assert c.post("/mcp", json={"jsonrpc": "2.0", "id": 5, "method": "nope"}, headers=TOKEN).json()["error"]["code"] == -32601
    assert c.post("/mcp", json={"jsonrpc": "2.0", "id": 6, "method": "tools/list"}).status_code == 401


def test_agent_http_flow_and_disabled_flag():
    core = FakeCore()
    c = _client(core)
    body = {"workflow": "dispute_triage", "subject_id": DISPUTE, "tenant_id": TENANT, "actor": {"user_id": SUPPORT, "role": "support_agent"}}
    r = c.post("/v1/agent/runs", json=body, headers=TOKEN)
    assert r.status_code == 201 and r.json()["status"] == "awaiting_approval"
    assert "not a verified finding" in r.json()["disclaimer"]
    assert c.post("/v1/agent/runs", json=body, headers=TOKEN).status_code == 409  # one active run per dispute
    run = r.json()
    d = c.post(f"/v1/agent/runs/{run['run_id']}/decision", json={"approval_id": run["approval_id"], "decision": "approved", "tenant_id": TENANT, "actor": {"user_id": FINANCE, "role": "finance_admin"}}, headers=TOKEN)
    assert d.status_code == 200 and d.json()["status"] == "completed"
    again = c.post(f"/v1/agent/runs/{run['run_id']}/decision", json={"approval_id": run["approval_id"], "decision": "approved", "tenant_id": TENANT, "actor": {"user_id": FINANCE, "role": "finance_admin"}}, headers=TOKEN)
    assert again.status_code == 409 and len(core.executions) == 1
    other = c.get(f"/v1/agent/runs/{run['run_id']}?tenant_id={uuid.uuid4()}", headers=TOKEN)
    assert other.status_code == 404
    c.app.state.c.settings.ai_enabled = False
    assert c.post("/v1/agent/runs", json={**body, "subject_id": str(uuid.uuid4())}, headers=TOKEN).status_code == 503
    assert c.post("/v1/calc/fee", json={"amount": "1.00"}, headers=TOKEN).status_code == 200  # core calc unaffected
    c.app.state.c.settings.ai_enabled = True
