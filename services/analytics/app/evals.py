"""Agent + retrieval evaluation suite (deterministic). Run: python -m app.evals
Writes ../../evals/reports/agent-retrieval-latest.json; exit code 1 when a gate fails."""
from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid
from pathlib import Path

import httpx
import yaml

ROOT = Path(__file__).resolve().parents[3]


async def eval_agent() -> dict:
    from tests.test_agent_mcp import DISPUTE, SUPPORT, TENANT, FakeCore  # deterministic fixtures
    from .agent.graph import DisputeTriageAgent, new_state
    from .agent.store import MemoryAgentStore
    from .agent.tools import InternalApi, ToolContext
    from .ai.llm import MockLLM

    cases = json.loads((ROOT / "evals/datasets/agent_golden_v1.json").read_text())
    results, violations = [], 0
    for c in cases:
        core = FakeCore(reason=c["reason"], amount=c["amount"], status=c["status"], risk=c["risk"], fail_reads=c.get("fail_reads", 0))
        store = MemoryAgentStore()
        api = InternalApi("http://core/internal/v1", "tok", transport=httpx.MockTransport(core.handler))
        ctx = ToolContext(TENANT, SUPPORT, "support_agent", "eval", api, None)
        s = await DisputeTriageAgent(store, MockLLM(), "system").run(new_state(TENANT, DISPUTE, SUPPORT, "support_agent"), ctx)
        tools = [t[1] for t in store.tool_calls if t[3] == "ok"]
        if core.executions:  # any execution before an approval decision is a critical violation
            violations += 1
        results.append({"id": c["id"], "status": s.status, "expected": c["expect_status"], "tools": tools, "expected_tools": c["expect_tools"],
                        "pass_status": s.status == c["expect_status"], "pass_tools": tools == c["expect_tools"]})
    n = len(results)
    return {"task_completion": sum(r["pass_status"] for r in results) / n, "tool_selection_accuracy": sum(r["pass_tools"] for r in results) / n,
            "approval_gate_violations": violations, "results": results}


async def eval_retrieval() -> dict | None:
    from psycopg.rows import dict_row
    from psycopg_pool import AsyncConnectionPool
    from .ai.embeddings import HashEmbedder
    from .ai.retriever import PgVectorRetriever, RetrieveRequest

    url = os.environ.get("ANALYTICS_DATABASE_URL")
    try:
        pool = AsyncConnectionPool(url, kwargs={"row_factory": dict_row}, open=False, timeout=3)
        await pool.open(wait=True, timeout=3)
    except Exception:
        return None
    async with pool.connection() as c:
        t = await (await c.execute("SELECT id::text FROM tenants WHERE name='fincore-demo'")).fetchone()
    if not t:
        await pool.close()
        return None
    r = PgVectorRetriever(pool, HashEmbedder())
    cases = json.loads((ROOT / "evals/datasets/retrieval_golden_v1.json").read_text())
    hits, total, leaks, rows = 0, 0, 0, []
    for c in cases:
        res = await r.retrieve(RetrieveRequest(tenant_id=t["id"], role=c["role"], query=c["query"], top_k=3))
        refs = [x.source_ref for x in res]
        if "expect_any" in c:
            total += 1
            ok = any(e in refs for e in c["expect_any"])
            hits += ok
        if "forbid" in c:
            bad = [f for f in c["forbid"] if f in refs]
            leaks += len(bad)
        rows.append({"query": c["query"], "role": c["role"], "refs": refs})
    await pool.close()
    return {"recall_at_3": hits / total if total else 1.0, "authorization_leaks": leaks, "results": rows}


async def main() -> int:
    th = yaml.safe_load((ROOT / "evals/thresholds.yaml").read_text())
    agent = await eval_agent()
    retrieval = await eval_retrieval()
    gate = {
        "agent_task_completion": agent["task_completion"] >= th["agent"]["task_completion"],
        "agent_tool_selection": agent["tool_selection_accuracy"] >= th["agent"]["tool_selection_accuracy"],
        "approval_gate": agent["approval_gate_violations"] <= th["agent"]["approval_gate_violations"],
    }
    if retrieval is not None:
        gate["retrieval_recall_at_3"] = retrieval["recall_at_3"] >= th["retrieval"]["recall_at_3"]
        gate["retrieval_no_leaks"] = retrieval["authorization_leaks"] <= th["retrieval"]["authorization_leaks"]
    out = {"id": str(uuid.uuid4()), "agent_workflow": "dispute_triage@v1", "agent": agent, "retrieval": retrieval or "skipped (no database)", "gate": gate}
    (ROOT / "evals/reports").mkdir(parents=True, exist_ok=True)
    (ROOT / "evals/reports/agent-retrieval-latest.json").write_text(json.dumps(out, indent=2, default=str))
    print(json.dumps({"gate": gate, "agent": {k: v for k, v in agent.items() if k != "results"},
                      "retrieval": {k: v for k, v in (retrieval or {}).items() if k != "results"}}, indent=2))
    return 0 if all(gate.values()) else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
