"""Fee, interest, statement and reconciliation calculations (Assessment 05)."""
from __future__ import annotations

from collections import defaultdict
from datetime import date
from decimal import Decimal

from .money import BASIS, round_money
from .schemas import (
    FeeRequest, FeeResponse, InterestRequest, InterestResponse, ReconcileItem, ReconcileRequest,
    ReconcileResponse, StatementRequest, StatementResponse,
)


def calculate_fee(req: FeeRequest) -> FeeResponse:
    """fee = fixed + amount * bps / 10_000, clamped to [min_fee, max_fee], rounded half-even to cents."""
    raw = req.fixed + req.amount * Decimal(req.bps) / Decimal(10_000)
    clamped = max(req.min_fee, raw)
    if req.max_fee is not None:
        clamped = min(clamped, req.max_fee)
    fee = round_money(clamped)
    return FeeResponse(amount=req.amount, fee=fee, total=round_money(req.amount + fee), raw_fee=raw, rounding="ROUND_HALF_EVEN")


def _days_in_year(d: date, basis: str) -> int:
    if basis == "ACT/360":
        return 360
    y = d.year
    return 366 if (y % 4 == 0 and y % 100 != 0) or y % 400 == 0 else 365


def calculate_interest(req: InterestRequest) -> InterestResponse:
    """Daily simple accrual on end-of-day balances. Accrue at 4 dp per day, round the TOTAL to cents
    once at posting (avoids cumulative rounding drift)."""
    total = Decimal(0)
    daily = []
    for b in req.daily_balances:
        if b.balance <= 0:
            daily.append({"date": b.date.isoformat(), "accrual": "0.0000"})
            continue
        a = round_money(b.balance * req.annual_rate / Decimal(_days_in_year(b.date, req.day_count)), BASIS)
        total += a
        daily.append({"date": b.date.isoformat(), "accrual": str(a)})
    return InterestResponse(accrued_4dp=total, posted=round_money(total), daily=daily, day_count=req.day_count)


def build_statement(req: StatementRequest) -> StatementResponse:
    running = req.opening_balance
    credits = debits = Decimal(0)
    lines = []
    for e in sorted(req.entries, key=lambda x: (x.posted_at, x.entry_id)):
        if e.direction == "credit":
            running += e.amount
            credits += e.amount
        else:
            running -= e.amount
            debits += e.amount
        lines.append({"entry_id": e.entry_id, "posted_at": e.posted_at.isoformat(), "direction": e.direction, "amount": str(e.amount), "running_balance": str(running)})
    closing = req.opening_balance + credits - debits
    return StatementResponse(
        opening_balance=req.opening_balance, total_credits=credits, total_debits=debits, closing_balance=closing,
        lines=lines, balanced=closing == running,
    )


def reconcile(req: ReconcileRequest) -> ReconcileResponse:
    """Three-way match: provider payments <-> internal payment intents <-> settlements.
    Matching key = provider payment id; amounts compared exactly as Decimals."""
    items: list[ReconcileItem] = []
    internal_by_ref = {i.provider_ref: i for i in req.internal_records}
    seen: set[str] = set()
    status_map = {"succeeded": {"succeeded", "refunded", "partially_refunded"}, "failed": {"failed"}, "pending": {"processing", "requires_payment"}, "refunded": {"refunded"}}
    for p in req.provider_records:
        i = internal_by_ref.get(p.provider_ref)
        seen.add(p.provider_ref)
        if i is None:
            items.append(ReconcileItem(category="missing_internal", provider_ref=p.provider_ref, provider_amount=p.amount, detail="Provider has a payment FinCore does not know"))
        elif i.amount != p.amount or i.currency != p.currency:
            items.append(ReconcileItem(category="amount_mismatch", provider_ref=p.provider_ref, internal_ref=i.internal_ref, internal_amount=i.amount, provider_amount=p.amount, detail=f"internal {i.amount} {i.currency} vs provider {p.amount} {p.currency}"))
        elif i.status not in status_map.get(p.status, {p.status}):
            items.append(ReconcileItem(category="status_mismatch", provider_ref=p.provider_ref, internal_ref=i.internal_ref, internal_amount=i.amount, provider_amount=p.amount, detail=f"internal {i.status} vs provider {p.status}"))
        else:
            items.append(ReconcileItem(category="matched", provider_ref=p.provider_ref, internal_ref=i.internal_ref, internal_amount=i.amount, provider_amount=p.amount))
    for i in req.internal_records:
        if i.provider_ref not in seen:
            items.append(ReconcileItem(category="missing_provider", internal_ref=i.internal_ref, provider_ref=i.provider_ref, internal_amount=i.amount, detail="FinCore payment not found at provider"))
    for s in req.settlements:
        if s.status == "failed":
            items.append(ReconcileItem(category="failed_settlement", provider_ref=s.provider_settlement_id, provider_amount=s.gross_amount, detail="Provider settlement failed; clearing balance not received"))
    totals: dict[str, Decimal] = defaultdict(Decimal)
    for it in items:
        totals[it.category] += it.provider_amount or it.internal_amount or Decimal(0)
    counts: dict[str, int] = defaultdict(int)
    for it in items:
        counts[it.category] += 1
    return ReconcileResponse(items=items, summary={"counts": dict(counts), "amounts": {k: str(v) for k, v in totals.items()}, "breaks": sum(c for k, c in counts.items() if k != "matched")})
