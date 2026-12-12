"""Checkpoint stores for agent runs. PgAgentStore persists to ai.agent_runs / ai.agent_checkpoints /
ai.approvals / ai.tool_calls; MemoryAgentStore is used by deterministic unit tests."""
from __future__ import annotations

import json
import uuid
from datetime import datetime, timezone

from psycopg.types.json import Jsonb

from .graph import WORKFLOW, WORKFLOW_VERSION, AgentState


class MemoryAgentStore:
    def __init__(self):
        self.runs: dict[str, AgentState] = {}
        self.checkpoints: list[tuple[str, str]] = []
        self.approvals: dict[str, dict] = {}
        self.tool_calls: list[tuple] = []

    async def create_run(self, s: AgentState) -> None:
        for r in self.runs.values():
            if r.dispute_id == s.dispute_id and r.status in ("running", "awaiting_approval"):
                raise ValueError("ACTIVE_RUN_EXISTS")
        self.runs[s.run_id] = s

    async def checkpoint(self, s: AgentState) -> None:
        self.runs[s.run_id] = s.model_copy(deep=True)
        self.checkpoints.append((s.run_id, s.node))

    async def load(self, run_id: str, tenant_id: str) -> AgentState | None:
        s = self.runs.get(run_id)
        return s.model_copy(deep=True) if s and s.tenant_id == tenant_id else None

    async def create_approval(self, run_id: str, proposal: dict, key: str) -> str:
        for a in self.approvals.values():
            if a["idempotency_key"] == key:
                return a["id"]
        aid = str(uuid.uuid4())
        self.approvals[aid] = {"id": aid, "run_id": run_id, "proposed_action": proposal, "idempotency_key": key, "decision": None, "decided_by": None}
        return aid

    async def get_approval(self, aid: str) -> dict:
        return self.approvals[aid]

    async def decide_approval(self, aid: str, decision: str, user: str, role: str) -> None:
        a = self.approvals[aid]
        if a["decision"] is not None:
            raise ValueError("ALREADY_DECIDED")
        a.update(decision=decision, decided_by=user, decided_role=role, decided_at=datetime.now(timezone.utc).isoformat())

    async def record_execution(self, aid: str, result: dict) -> None:
        self.approvals[aid]["execution_result"] = result

    async def record_tool_call(self, run_id, corr, tool, kind, outcome, ms) -> None:
        self.tool_calls.append((run_id, tool, kind, outcome, ms))


class PgAgentStore:
    def __init__(self, pool):
        self.pool = pool

    async def create_run(self, s: AgentState) -> None:
        async with self.pool.connection() as c:
            try:
                await c.execute(
                    """INSERT INTO ai.agent_runs(id, tenant_id, workflow, workflow_version, requested_by, requested_role, subject_id, state, status, data, steps)
                       VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                    (s.run_id, s.tenant_id, WORKFLOW, WORKFLOW_VERSION, s.requested_by, s.requested_role, s.dispute_id, s.node, s.status, Jsonb(s.model_dump(mode="json")), s.steps))
            except Exception as e:  # unique partial index: one active run per dispute
                if "uq_agent_active_subject" in str(e):
                    raise ValueError("ACTIVE_RUN_EXISTS") from e
                raise

    async def checkpoint(self, s: AgentState) -> None:
        data = Jsonb(s.model_dump(mode="json"))
        async with self.pool.connection() as c:
            async with c.transaction():
                await c.execute("UPDATE ai.agent_runs SET state=%s, status=%s, data=%s, steps=%s, updated_at=now() WHERE id=%s",
                                (s.node, s.status, data, min(s.steps, 20), s.run_id))
                await c.execute("INSERT INTO ai.agent_checkpoints(run_id, node, data) VALUES (%s,%s,%s)", (s.run_id, s.node, data))

    async def load(self, run_id: str, tenant_id: str) -> AgentState | None:
        async with self.pool.connection() as c:
            r = await (await c.execute("SELECT data FROM ai.agent_runs WHERE id=%s AND tenant_id=%s", (run_id, tenant_id))).fetchone()
        return AgentState.model_validate(r["data"]) if r else None

    async def create_approval(self, run_id: str, proposal: dict, key: str) -> str:
        async with self.pool.connection() as c:
            r = await (await c.execute(
                """INSERT INTO ai.approvals(run_id, proposed_action, idempotency_key) VALUES (%s,%s,%s)
                   ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key RETURNING id""",
                (run_id, Jsonb(proposal), key))).fetchone()
        return str(r["id"])

    async def get_approval(self, aid: str) -> dict:
        async with self.pool.connection() as c:
            r = await (await c.execute("SELECT id::text, run_id::text, proposed_action, idempotency_key, decision, decided_by::text FROM ai.approvals WHERE id=%s", (aid,))).fetchone()
        return dict(r)

    async def decide_approval(self, aid: str, decision: str, user: str, role: str) -> None:
        async with self.pool.connection() as c:
            r = await c.execute("UPDATE ai.approvals SET decision=%s, decided_by=%s, decided_role=%s, decided_at=now() WHERE id=%s AND decision IS NULL",
                                (decision, user, role, aid))
            if r.rowcount != 1:
                raise ValueError("ALREADY_DECIDED")

    async def record_execution(self, aid: str, result: dict) -> None:
        async with self.pool.connection() as c:
            await c.execute("UPDATE ai.approvals SET execution_result=%s WHERE id=%s", (Jsonb(json.loads(json.dumps(result, default=str))), aid))

    async def record_tool_call(self, run_id, corr, tool, kind, outcome, ms) -> None:
        async with self.pool.connection() as c:
            await c.execute("INSERT INTO ai.tool_calls(run_id, correlation_id, tool, kind, outcome, latency_ms) VALUES (%s,%s,%s,%s,%s,%s)",
                            (run_id, corr, tool, kind, outcome, ms))
