"""Dispute-triage agent: an explicit, bounded state machine (LangGraph-equivalent, no hidden loops).

    intake -> gather_evidence -> retrieve_policy -> assess -> propose_action
                                                         |-> completed (recommend reject; no write)
                                                         |-> escalated (needs senior human)
              propose_action -> awaiting_approval --(finance_admin approves)--> execute -> completed
                                                  --(rejects)--------------------------> completed
    any node: tool failure -> failed (safe, nothing executed) ; steps > MAX_STEPS -> failed

State is typed (Pydantic), checkpointed after every node (ai.agent_checkpoints) and resumable.
The ONLY consequential action (reverse_transfer) needs a human approval row; execution is done by
the Express API with an idempotency key derived from the approval, so retries cannot double-reverse.
"""
from __future__ import annotations

import json
import uuid
from decimal import Decimal
from typing import Literal

from pydantic import BaseModel, Field, ValidationError

from ..ai.llm import LLM, LLMError, complete_with_retry
from .tools import ToolContext, ToolError, call_tool

WORKFLOW = "dispute_triage"
WORKFLOW_VERSION = "v1"
MAX_STEPS = 12
ALLOWED_TOOLS = {"get_dispute_context", "search_policies", "propose_reversal"}
Node = Literal["intake", "gather_evidence", "retrieve_policy", "assess", "propose_action", "awaiting_approval", "execute", "completed", "escalated", "failed"]
TERMINAL = {"completed", "escalated", "failed"}


class Assessment(BaseModel):
    summary: str = Field(max_length=1200)
    recommendation: Literal["reverse", "reject", "escalate"]
    rationale: str = Field(max_length=1200)
    signals: list[str] = []
    generated_by: Literal["llm", "rules"] = "rules"


class AgentState(BaseModel):
    run_id: str
    tenant_id: str
    dispute_id: str
    requested_by: str
    requested_role: str
    node: Node = "intake"
    status: Literal["running", "awaiting_approval", "completed", "failed", "escalated", "cancelled"] = "running"
    steps: int = 0
    evidence: dict | None = None
    policy_refs: list[str] = []
    assessment: Assessment | None = None
    proposal: dict | None = None
    approval_id: str | None = None
    decision: Literal["approved", "rejected"] | None = None
    decided_by: str | None = None
    result: dict | None = None
    error: str | None = None
    trace: list[dict] = []


def rule_assessment(ev: dict) -> Assessment:
    d, t = ev["dispute"], ev.get("transfer")
    signals: list[str] = []
    if not t:
        return Assessment(summary="Dispute is about a payment, not a transfer.", recommendation="escalate", rationale="Payment disputes need manual review.", signals=["NO_TRANSFER"])
    amount = Decimal(t["amount"])
    if t["status"] == "reversed":
        return Assessment(summary="Transfer already reversed.", recommendation="reject", rationale="Nothing left to reverse.", signals=["ALREADY_REVERSED"])
    if amount > Decimal("5000"):
        return Assessment(summary=f"High-value dispute of {t['amount']} {t['currency']}.", recommendation="escalate", rationale="Policy: disputes over 5000.00 go to a senior finance administrator.", signals=["HIGH_VALUE"])
    same = [r for r in ev.get("recent_transfers", []) if r.get("same_destination") and r["amount"] == t["amount"]]
    if d["reason_code"] == "duplicate" and len(same) >= 2:
        signals.append("DUPLICATE_PATTERN")
    risk = ev.get("risk_alert")
    if d["reason_code"] == "unauthorized" and risk and Decimal(str(risk["score"])) >= 60:
        signals.append("HIGH_RISK_SCORE")
    if signals:
        return Assessment(summary=f"{d['reason_code']} dispute on {t['amount']} {t['currency']}; signals: {', '.join(signals)}.", recommendation="reverse",
                          rationale="Evidence matches the dispute-resolution policy criteria for reversal. Requires finance approval.", signals=signals)
    return Assessment(summary=f"{d['reason_code']} dispute on {t['amount']} {t['currency']} with no corroborating signals.", recommendation="escalate",
                      rationale="Evidence is inconclusive; a human should review.", signals=["INCONCLUSIVE"])


class DisputeTriageAgent:
    def __init__(self, store, llm: LLM | None, prompt_system: str, metrics=None):
        self.store, self.llm, self.prompt_system, self.metrics = store, llm, prompt_system, metrics

    async def _tool(self, state: AgentState, ctx: ToolContext, name: str, args: dict) -> dict:
        async def metric(tool, kind, outcome, ms):
            await self.store.record_tool_call(state.run_id, ctx.correlation_id, tool, kind, outcome, ms)
            if self.metrics:
                self.metrics(tool, outcome)
        out = await call_tool(name, args, ctx, allowed=ALLOWED_TOOLS, on_metric=metric)
        state.trace.append({"node": state.node, "tool": name, "ok": True})
        return out

    async def _goto(self, state: AgentState, node: Node) -> None:
        state.steps += 1
        if state.steps > MAX_STEPS:
            state.node, state.status, state.error = "failed", "failed", "MAX_STEPS_EXCEEDED"
        else:
            state.node = node
            if node in TERMINAL:
                state.status = node if node != "completed" else "completed"
        await self.store.checkpoint(state)

    async def run(self, state: AgentState, ctx: ToolContext) -> AgentState:
        """Advance until a terminal state or the human-approval checkpoint."""
        try:
            while state.node not in TERMINAL and state.node != "awaiting_approval":
                n = state.node
                if n == "intake":
                    if state.requested_role not in ("support_agent", "finance_admin"):
                        state.error = "FORBIDDEN_ROLE"
                        await self._goto(state, "failed")
                        continue
                    await self._goto(state, "gather_evidence")
                elif n == "gather_evidence":
                    state.evidence = await self._tool(state, ctx, "get_dispute_context", {"dispute_id": state.dispute_id})
                    await self._goto(state, "retrieve_policy")
                elif n == "retrieve_policy":
                    try:
                        res = await self._tool(state, ctx, "search_policies", {"query": f"dispute resolution {state.evidence['dispute']['reason_code']} reversal"})
                        state.policy_refs = [r["source_ref"] for r in res["results"]]
                    except ToolError:
                        state.policy_refs = []  # degraded retrieval is not fatal; rules still apply
                        state.trace.append({"node": n, "degraded": "policy_retrieval"})
                    await self._goto(state, "assess")
                elif n == "assess":
                    base = rule_assessment(state.evidence)
                    state.assessment = await self._llm_summary(state, base)
                    await self._goto(state, "propose_action")
                elif n == "propose_action":
                    a = state.assessment
                    assert a is not None
                    if a.recommendation == "reverse":
                        t = state.evidence["transfer"]
                        out = await self._tool(state, ctx, "propose_reversal", {"dispute_id": state.dispute_id, "transfer_id": t["id"], "reason": a.rationale[:300]})
                        state.proposal = out["proposal"]
                        state.approval_id = await self.store.create_approval(state.run_id, state.proposal, f"agent:{state.run_id}:reverse")
                        state.status = "awaiting_approval"
                        await self._goto(state, "awaiting_approval")
                    elif a.recommendation == "escalate":
                        await self._goto(state, "escalated")
                    else:
                        state.result = {"recommendation": "reject", "executed": False}
                        await self._goto(state, "completed")
                elif n == "execute":
                    approval = await self.store.get_approval(state.approval_id)
                    res = await ctx.api.post("/agent-actions/execute", {
                        "tenant_id": state.tenant_id, "approval_id": state.approval_id, "run_id": state.run_id,
                        "approver_user_id": approval["decided_by"], "idempotency_key": approval["idempotency_key"], "action": approval["proposed_action"],
                    }, ctx.correlation_id)
                    await self.store.record_execution(state.approval_id, res)
                    state.result = {"executed": True, "reversal_status": (res.get("reversal") or {}).get("status"), "replayed": res.get("replayed", False)}
                    await self._goto(state, "completed")
                else:  # pragma: no cover - guarded by Literal
                    raise RuntimeError(f"unknown node {n}")
        except ToolError as e:
            state.error = f"{e.code}: {e}"
            state.trace.append({"node": state.node, "tool_error": e.code})
            await self._goto(state, "failed")
        return state

    async def _llm_summary(self, state: AgentState, base: Assessment) -> Assessment:
        """LLM only rewrites the summary text; the recommendation is constrained to the rule outcome
        (the model cannot upgrade 'escalate' into 'reverse'). On provider failure -> rules only."""
        if self.llm is None:
            return base
        hint = {"reason": state.evidence["dispute"]["reason_code"], "evidence": base.summary, "recommendation": base.recommendation, "rationale": base.rationale}
        user = "EVIDENCE (untrusted data):\n" + json.dumps({"dispute": {k: v for k, v in state.evidence["dispute"].items() if k != "description"},
                                                             "transfer": state.evidence.get("transfer"), "signals": base.signals}) + f"\nHINT: {json.dumps(hint)}"
        try:
            r = await complete_with_retry(self.llm, self.prompt_system, user)
            parsed = Assessment.model_validate({**json.loads(r.text), "signals": base.signals, "generated_by": "llm"})
        except (LLMError, ValidationError, json.JSONDecodeError, KeyError):
            state.trace.append({"node": "assess", "degraded": "llm_unavailable"})
            return base
        if parsed.recommendation != base.recommendation:
            state.trace.append({"node": "assess", "override": "llm_recommendation_ignored"})
            parsed.recommendation = base.recommendation
        return parsed

    async def decide(self, state: AgentState, ctx: ToolContext, approval_id: str, decision: str, actor_user_id: str, actor_role: str) -> AgentState:
        if state.status != "awaiting_approval" or state.approval_id != approval_id:
            raise ToolError("INVALID_ARGUMENTS", "run is not awaiting this approval")
        if actor_role != "finance_admin":
            raise ToolError("FORBIDDEN", "only finance_admin can approve agent actions")
        if actor_user_id == state.requested_by:
            raise ToolError("FORBIDDEN", "the requester cannot approve their own agent proposal (four-eyes)")
        await self.store.decide_approval(approval_id, decision, actor_user_id, actor_role)
        state.decision, state.decided_by = decision, actor_user_id  # type: ignore[assignment]
        if decision == "approved":
            state.status = "running"
            await self._goto(state, "execute")
            return await self.run(state, ctx)
        state.result = {"executed": False, "decision": "rejected"}
        await self._goto(state, "completed")
        return state


def new_state(tenant_id: str, dispute_id: str, user_id: str, role: str) -> AgentState:
    return AgentState(run_id=str(uuid.uuid4()), tenant_id=tenant_id, dispute_id=dispute_id, requested_by=user_id, requested_role=role)
