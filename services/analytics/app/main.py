"""FinCore analytics & AI service (FastAPI).

Owns: Decimal calculations, risk analytics, retrieval index (ai.documents/ai.chunks), agent runs.
Does NOT own money data: it receives data from the Express API or reads it via internal endpoints.
"""
from __future__ import annotations

import asyncio
import hmac
import json
import logging
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path

import yaml
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, PlainTextResponse
from prometheus_client import CONTENT_TYPE_LATEST, Counter, Histogram, generate_latest
from pydantic import BaseModel, Field

from .agent.graph import DisputeTriageAgent, new_state
from .agent.store import MemoryAgentStore, PgAgentStore
from .agent.tools import TOOLS, InternalApi, ToolContext, ToolError, call_tool
from .ai.embeddings import HashEmbedder, OpenAICompatibleEmbedder
from .ai.llm import MockLLM, OpenAICompatibleLLM, looks_like_injection
from .ai.retriever import PgVectorRetriever, RetrieveRequest
from .calc import engine
from .calc.schemas import FeeRequest, InterestRequest, ReconcileRequest, StatementRequest
from .config import Settings, get_settings
from .db import close_pool, get_pool, open_pool
from .risk import engine as risk

# ---------------------------------------------------------------- logging & metrics


class JsonFormatter(logging.Formatter):
    def format(self, r: logging.LogRecord) -> str:
        base = {"level": r.levelname.lower(), "msg": r.getMessage(), "service": "fincore-analytics", "logger": r.name}
        for k in ("request_id", "path", "status", "latency_ms", "tool", "outcome"):
            if hasattr(r, k):
                base[k] = getattr(r, k)
        return json.dumps(base)


handler = logging.StreamHandler()
handler.setFormatter(JsonFormatter())
logging.basicConfig(level=logging.INFO, handlers=[handler], force=True)
log = logging.getLogger("fincore.analytics")
logging.getLogger("httpx").setLevel(logging.WARNING)

REQS = Histogram("fincore_analytics_request_seconds", "Request latency", ["path", "status"])
TOOL_CALLS = Counter("fincore_agent_tool_calls_total", "Agent tool calls", ["tool", "outcome"])
RETRIEVALS = Counter("fincore_retrieval_total", "Retrieval requests", ["outcome"])
RETRIEVAL_TOP = Histogram("fincore_retrieval_top_score", "Top similarity score (retrieval quality signal)", buckets=[0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0])
AGENT_RUNS = Counter("fincore_agent_runs_total", "Agent runs by terminal status", ["status"])


# ---------------------------------------------------------------- request models


class RevokeRequest(BaseModel):
    tenant_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    source_ref: str = Field(max_length=120)
    status: str = Field(pattern="^(revoked|deleted)$")


class Actor(BaseModel):
    user_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    role: str


class StartRun(BaseModel):
    workflow: str = Field(pattern="^dispute_triage$")
    subject_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    tenant_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    actor: Actor


class Decision(BaseModel):
    approval_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    decision: str = Field(pattern="^(approved|rejected)$")
    tenant_id: str = Field(pattern=r"^[0-9a-f-]{36}$")
    actor: Actor


# ---------------------------------------------------------------- dependency container


class Container:
    """Dependency-injection container; tests replace members (store, api, llm, retriever)."""

    def __init__(self, s: Settings):
        self.settings = s
        self.embedder = HashEmbedder() if s.embedding_provider == "hash" else OpenAICompatibleEmbedder(s.llm_base_url, s.llm_api_key, s.embedding_model)
        self.llm = MockLLM() if s.llm_provider == "mock" else OpenAICompatibleLLM(s.llm_base_url, s.llm_api_key, s.llm_model, s.llm_timeout_s)
        self.api = InternalApi(s.api_internal_url, s.internal_service_token)
        self.retriever = None
        self.store = MemoryAgentStore()
        self.semaphore = asyncio.Semaphore(s.max_concurrency)
        self.rate: dict[str, list[float]] = {}
        self.prompt_system = _load_agent_prompt(s.prompts_dir)


def _load_agent_prompt(prompts_dir: str) -> str:
    try:
        reg = yaml.safe_load((Path(prompts_dir) / "registry.yaml").read_text())
        ver = reg["agent.dispute_triage"]["production"]
        return yaml.safe_load((Path(prompts_dir) / "agent" / f"dispute_triage.{ver}.yaml").read_text())["system"]
    except Exception:  # prompts dir missing in some test contexts
        return "You assist a FinCore operator. Output JSON {summary, recommendation, rationale}."


def container(request: Request) -> Container:
    return request.app.state.c


def require_service_token(authorization: str = Header(default=""), c: Container = Depends(container)) -> None:
    given = authorization.removeprefix("Bearer ").encode()
    if not hmac.compare_digest(given, c.settings.internal_service_token.encode()):
        raise HTTPException(status_code=401, detail="invalid service token")


async def rate_limited(request: Request, c: Container = Depends(container)) -> None:
    key = request.headers.get("x-forwarded-for", request.client.host if request.client else "local")
    now = time.monotonic()
    window = [t for t in c.rate.get(key, []) if now - t < 60]
    if len(window) >= c.settings.rate_limit_per_min:
        raise HTTPException(status_code=429, detail="rate limited")
    window.append(now)
    c.rate[key] = window


Guarded = [Depends(require_service_token), Depends(rate_limited)]


@asynccontextmanager
async def lifespan(app: FastAPI):
    c: Container = app.state.c
    try:
        pool = await open_pool(c.settings.database_url)
        c.retriever = PgVectorRetriever(pool, c.embedder)
        c.store = PgAgentStore(pool)
        app.state.db = True
    except Exception as e:  # degrade: calculations + risk still work without the database
        log.warning(f"database unavailable at startup: {e.__class__.__name__}")
        app.state.db = False
    yield
    await close_pool()


def create_app(settings: Settings | None = None, use_lifespan: bool = True) -> FastAPI:
    s = settings or get_settings()
    app = FastAPI(title="FinCore Analytics & AI Service", version="1.0.0", lifespan=lifespan if use_lifespan else None,
                  description="Decimal calculations, risk analytics (decision support), retrieval and agent workflows. Internal service.")
    app.state.c = Container(s)
    app.state.db = False

    @app.middleware("http")
    async def request_context(request: Request, call_next):
        rid = request.headers.get("x-request-id") or str(uuid.uuid4())
        t0 = time.monotonic()
        try:
            response = await call_next(request)
        except Exception:
            log.exception("unhandled", extra={"request_id": rid, "path": request.url.path})
            response = JSONResponse({"error": {"code": "INTERNAL_ERROR", "message": "An unexpected error occurred"}, "requestId": rid}, status_code=500)
        ms = int((time.monotonic() - t0) * 1000)
        response.headers["x-request-id"] = rid
        REQS.labels(request.url.path if not request.url.path.startswith("/v1/agent/runs/") else "/v1/agent/runs/{id}", str(response.status_code)).observe(ms / 1000)
        if request.url.path not in ("/health/live", "/metrics"):
            log.info("request", extra={"request_id": rid, "path": request.url.path, "status": response.status_code, "latency_ms": ms})
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_handler(_req: Request, exc: RequestValidationError):
        details = [{"path": ".".join(str(p) for p in e["loc"][1:]), "message": e["msg"]} for e in exc.errors()]
        return JSONResponse({"error": {"code": "VALIDATION_FAILED", "message": "Request validation failed", "details": details}}, status_code=422)

    @app.exception_handler(HTTPException)
    async def http_handler(_req: Request, exc: HTTPException):
        code = {401: "UNAUTHENTICATED", 403: "FORBIDDEN", 404: "NOT_FOUND", 409: "CONFLICT", 429: "RATE_LIMITED", 503: "AI_DISABLED"}.get(exc.status_code, "ERROR")
        return JSONResponse({"error": {"code": code, "message": str(exc.detail)}}, status_code=exc.status_code)

    # ------------------------------------------------------------ health
    @app.get("/health/live")
    async def live():
        return {"status": "ok"}

    @app.get("/health/ready")
    async def ready(request: Request):
        db_ok = False
        if request.app.state.db:
            try:
                async with get_pool().connection() as conn:
                    await conn.execute("SELECT 1")
                db_ok = True
            except Exception:
                db_ok = False
        # calc/risk work without DB; retrieval/agent need it -> report degraded instead of failing
        return JSONResponse({"status": "ready" if db_ok else "degraded", "checks": {"database": "ok" if db_ok else "down", "calc": "ok", "risk": "ok"}},
                            status_code=200)

    @app.get("/metrics")
    async def metrics():
        return PlainTextResponse(generate_latest(), media_type=CONTENT_TYPE_LATEST)

    # ------------------------------------------------------------ calculations (A05)
    @app.post("/v1/calc/fee", dependencies=Guarded)
    async def fee(req: FeeRequest):
        return engine.calculate_fee(req)

    @app.post("/v1/calc/interest", dependencies=Guarded)
    async def interest(req: InterestRequest):
        return engine.calculate_interest(req)

    @app.post("/v1/calc/statement", dependencies=Guarded)
    async def statement(req: StatementRequest):
        return engine.build_statement(req)

    @app.post("/v1/calc/reconcile", dependencies=Guarded)
    async def reconcile(req: ReconcileRequest):
        return engine.reconcile(req)

    # ------------------------------------------------------------ risk (A06)
    @app.post("/v1/risk/score", dependencies=Guarded, response_model=risk.ScoreResponse)
    async def risk_score(req: risk.ScoreRequest):
        return risk.score(req)

    @app.post("/v1/risk/report", dependencies=Guarded)
    async def risk_report(req: risk.ReportRequest):
        return risk.report(req)

    # ------------------------------------------------------------ retrieval (A03/A06 AI)
    @app.post("/v1/ai/retrieve", dependencies=Guarded)
    async def retrieve(req: RetrieveRequest, c: Container = Depends(container)):
        if not c.settings.ai_enabled or c.retriever is None:
            RETRIEVALS.labels("unavailable").inc()
            raise HTTPException(status_code=503, detail="retrieval unavailable")
        async with c.semaphore:  # bounded concurrency
            try:
                res = await asyncio.wait_for(c.retriever.retrieve(req), timeout=3.0)
            except asyncio.TimeoutError:
                RETRIEVALS.labels("timeout").inc()
                raise HTTPException(status_code=503, detail="retrieval timed out")
        safe = [r for r in res if not looks_like_injection(r.content)]
        RETRIEVALS.labels("ok" if safe else "empty").inc()
        if safe:
            RETRIEVAL_TOP.observe(max(0.0, safe[0].score))
        return {"results": [r.model_dump() for r in safe], "filtered_suspicious": len(res) - len(safe),
                "evidence_note": "Retrieved text is source material, not verified fact."}


    @app.post("/v1/ai/documents/revoke", dependencies=Guarded)
    async def revoke(req: RevokeRequest):
        async with get_pool().connection() as conn:
            r = await conn.execute("UPDATE ai.documents SET status=%s, updated_at=now() WHERE tenant_id=%s AND source_ref=%s", (req.status, req.tenant_id, req.source_ref))
            await conn.execute("DELETE FROM ai.chunks WHERE document_id IN (SELECT id FROM ai.documents WHERE tenant_id=%s AND source_ref=%s)", (req.tenant_id, req.source_ref))
        if r.rowcount == 0:
            raise HTTPException(status_code=404, detail="document not found")
        return {"status": req.status}

    # ------------------------------------------------------------ agent (A07 AI)



    def agent(c: Container) -> DisputeTriageAgent:
        return DisputeTriageAgent(c.store, c.llm, c.prompt_system, metrics=lambda t, o: TOOL_CALLS.labels(t, o).inc())

    def ctx_for(c: Container, tenant: str, actor: Actor, rid: str) -> ToolContext:
        return ToolContext(tenant_id=tenant, actor_user_id=actor.user_id, actor_role=actor.role, correlation_id=rid, api=c.api, retriever=c.retriever)

    def present(s) -> dict:
        d = s.model_dump(mode="json")
        d["disclaimer"] = "Agent output is a recommendation for a human reviewer, not a verified finding."
        return d

    @app.post("/v1/agent/runs", dependencies=Guarded, status_code=201)
    async def start_run(req: StartRun, request: Request, c: Container = Depends(container)):
        if not c.settings.ai_enabled:
            raise HTTPException(status_code=503, detail="agent disabled")
        state = new_state(req.tenant_id, req.subject_id, req.actor.user_id, req.actor.role)
        try:
            await c.store.create_run(state)
        except ValueError:
            raise HTTPException(status_code=409, detail="an active run already exists for this dispute")
        state = await agent(c).run(state, ctx_for(c, req.tenant_id, req.actor, request.headers.get("x-request-id", state.run_id)))
        AGENT_RUNS.labels(state.status).inc()
        return present(state)

    @app.get("/v1/agent/runs/{run_id}", dependencies=Guarded)
    async def get_run(run_id: str, tenant_id: str = Query(pattern=r"^[0-9a-f-]{36}$"), c: Container = Depends(container)):
        s = await c.store.load(run_id, tenant_id)
        if not s:
            raise HTTPException(status_code=404, detail="run not found")
        return {"data": present(s)}

    @app.post("/v1/agent/runs/{run_id}/decision", dependencies=Guarded)
    async def decide(run_id: str, req: Decision, request: Request, c: Container = Depends(container)):
        s = await c.store.load(run_id, req.tenant_id)
        if not s:
            raise HTTPException(status_code=404, detail="run not found")
        try:
            s = await agent(c).decide(s, ctx_for(c, req.tenant_id, req.actor, request.headers.get("x-request-id", run_id)), req.approval_id, req.decision, req.actor.user_id, req.actor.role)
        except ToolError as e:
            raise HTTPException(status_code=403 if e.code == "FORBIDDEN" else 409, detail=str(e))
        except ValueError as e:
            raise HTTPException(status_code=409, detail=str(e))
        AGENT_RUNS.labels(s.status).inc()
        return present(s)

    @app.post("/v1/agent/runs/{run_id}/resume", dependencies=Guarded)
    async def resume(run_id: str, req: StartRun, request: Request, c: Container = Depends(container)):
        """Crash recovery: continue a 'running' run from its last checkpoint (idempotent nodes)."""
        s = await c.store.load(run_id, req.tenant_id)
        if not s or s.status != "running":
            raise HTTPException(status_code=409, detail="run is not resumable")
        s = await agent(c).run(s, ctx_for(c, req.tenant_id, req.actor, request.headers.get("x-request-id", run_id)))
        return present(s)

    # ------------------------------------------------------------ MCP adapter (A08 AI)
    @app.post("/mcp", dependencies=Guarded)
    async def mcp(request: Request, c: Container = Depends(container)):
        """Minimal MCP-compatible JSON-RPC 2.0 endpoint: initialize, tools/list, tools/call.
        Caller identity comes from X-Actor-* headers set by the trusted Express gateway; the
        same allow-list, role checks and validation as the agent apply."""
        try:
            msg = await request.json()
        except Exception:
            return JSONResponse({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}})
        mid, method, params = msg.get("id"), msg.get("method"), msg.get("params") or {}
        if msg.get("jsonrpc") != "2.0" or not isinstance(method, str):
            return JSONResponse({"jsonrpc": "2.0", "id": mid, "error": {"code": -32600, "message": "invalid request"}})
        if method == "initialize":
            return {"jsonrpc": "2.0", "id": mid, "result": {"protocolVersion": "2025-06-18", "serverInfo": {"name": "fincore-tools", "version": "1.0.0"}, "capabilities": {"tools": {}}}}
        if method == "tools/list":
            return {"jsonrpc": "2.0", "id": mid, "result": {"tools": [{"name": t.name, "description": t.description, "inputSchema": t.args_model.model_json_schema(),
                                                                      "annotations": {"readOnlyHint": t.kind == "read", "destructiveHint": False}} for t in TOOLS.values()]}}
        if method == "tools/call":
            tenant = request.headers.get("x-actor-tenant", "")
            actor = Actor(user_id=request.headers.get("x-actor-user", "00000000-0000-0000-0000-000000000000"), role=request.headers.get("x-actor-role", "customer"))
            try:
                out = await call_tool(str(params.get("name")), params.get("arguments") or {}, ctx_for(c, tenant, actor, request.headers.get("x-request-id", "mcp")),
                                      on_metric=lambda t, k, o, ms: _noop(TOOL_CALLS.labels(t, o).inc()))
                return {"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": json.dumps(out, default=str)}], "structuredContent": out, "isError": False}}
            except ToolError as e:
                return {"jsonrpc": "2.0", "id": mid, "result": {"content": [{"type": "text", "text": f"{e.code}: {e}"}], "isError": True}}
        return JSONResponse({"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "method not found"}})

    @app.get("/v1/tools/schemas", dependencies=Guarded)
    async def tool_schemas():
        return {"tools": [t.json_schema() for t in TOOLS.values()]}

    return app


async def _noop(_=None):
    return None

# Run with:  uvicorn app.main:create_app --factory --host 0.0.0.0 --port 8000
