"""Rule-based transaction risk scoring on synthetic data (Assessment 06).

IMPORTANT: scores are DECISION SUPPORT for human analysts. A high score is not proof of fraud;
every alert must be reviewed by an operations analyst before any customer-impacting action.
"""
from __future__ import annotations

from collections import Counter
from datetime import datetime, timedelta
from decimal import Decimal
from statistics import median

from pydantic import BaseModel, Field

from ..calc.schemas import Money, PositiveMoney

MODEL_VERSION = "rules-v1.2"
DISCLAIMER = "Risk scores are decision support only and are not proof of fraud. Human review is required."


class TxIn(BaseModel):
    id: str | None = None
    amount: PositiveMoney
    currency: str = "USD"
    created_at: datetime
    destination_id: str | None = None
    beneficiary_age_hours: float | None = Field(None, ge=0)


class HistTx(BaseModel):
    amount: Money
    created_at: datetime
    destination_id: str | None = None


class ScoreRequest(BaseModel):
    transfer: TxIn
    history: list[HistTx] = Field(default_factory=list, max_length=5000)


class ScoreResponse(BaseModel):
    score: Decimal
    flags: list[str]
    features: dict
    model_version: str = MODEL_VERSION
    disclaimer: str = DISCLAIMER


# weight per signal; final score capped at 100
WEIGHTS = {
    "HIGH_VELOCITY_1H": 25,
    "HIGH_VELOCITY_24H": 15,
    "AMOUNT_SPIKE": 25,
    "LARGE_AMOUNT": 20,
    "NEW_BENEFICIARY": 20,
    "ROUND_AMOUNT_PATTERN": 10,
    "FAN_OUT": 15,
}


def score(req: ScoreRequest) -> ScoreResponse:
    t = req.transfer
    now = t.created_at
    others = [h for h in req.history if h.created_at <= now]
    last_1h = [h for h in others if now - h.created_at <= timedelta(hours=1)]
    last_24h = [h for h in others if now - h.created_at <= timedelta(hours=24)]
    amounts = [h.amount for h in others]
    med = Decimal(median(amounts)) if amounts else Decimal(0)
    flags: list[str] = []
    if len(last_1h) >= 5:
        flags.append("HIGH_VELOCITY_1H")
    if len(last_24h) >= 15:
        flags.append("HIGH_VELOCITY_24H")
    if med > 0 and t.amount >= med * 5 and len(amounts) >= 3:
        flags.append("AMOUNT_SPIKE")
    if t.amount >= Decimal("900"):
        flags.append("LARGE_AMOUNT")
    if t.beneficiary_age_hours is not None and t.beneficiary_age_hours < 24:
        flags.append("NEW_BENEFICIARY")
    if sum(1 for h in last_24h if h.amount % 100 == 0) >= 3 and t.amount % 100 == 0:
        flags.append("ROUND_AMOUNT_PATTERN")
    if len({h.destination_id for h in last_24h if h.destination_id}) >= 5:
        flags.append("FAN_OUT")
    s = min(100, sum(WEIGHTS[f] for f in flags))
    return ScoreResponse(
        score=Decimal(s),
        flags=flags,
        features={"tx_1h": len(last_1h), "tx_24h": len(last_24h), "median_amount": str(med), "history_size": len(others)},
    )


class ReportTx(BaseModel):
    amount: Money
    created_at: datetime
    customer_id: str
    status: str


class ReportRequest(BaseModel):
    transfers: list[ReportTx] = Field(max_length=100_000)


def report(req: ReportRequest) -> dict:
    by_status = Counter(t.status for t in req.transfers)
    completed = [t for t in req.transfers if t.status in ("completed", "reversed")]
    volume = sum((t.amount for t in completed), Decimal(0))
    per_customer = Counter(t.customer_id for t in completed)
    by_day: dict[str, Decimal] = {}
    for t in completed:
        k = t.created_at.date().isoformat()
        by_day[k] = by_day.get(k, Decimal(0)) + t.amount
    return {
        "transfer_count": len(req.transfers),
        "by_status": dict(by_status),
        "completed_volume": str(volume),
        "failure_rate": str(round(Decimal(by_status.get("failed", 0)) / Decimal(len(req.transfers)), 4)) if req.transfers else "0",
        "top_senders": [{"customer_id": c, "count": n} for c, n in per_customer.most_common(5)],
        "daily_volume": [{"date": d, "volume": str(v)} for d, v in sorted(by_day.items())],
        "disclaimer": DISCLAIMER,
        "data": "synthetic",
    }
