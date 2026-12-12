from __future__ import annotations

from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, field_validator


def _no_float(v: object) -> object:
    if isinstance(v, float):
        raise ValueError("money must be sent as a string, not a float")
    return v


Money = Annotated[Decimal, BeforeValidator(_no_float), Field(max_digits=20, decimal_places=4)]
PositiveMoney = Annotated[Decimal, BeforeValidator(_no_float), Field(gt=0, max_digits=20, decimal_places=4)]


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class FeeRequest(Strict):
    amount: PositiveMoney
    fixed: Money = Decimal("0")
    bps: int = Field(0, ge=0, le=1000)
    min_fee: Money = Decimal("0")
    max_fee: Money | None = None


class FeeResponse(BaseModel):
    amount: Decimal
    fee: Decimal
    total: Decimal
    raw_fee: Decimal
    rounding: str


class DailyBalance(Strict):
    date: date
    balance: Money


class InterestRequest(Strict):
    annual_rate: Annotated[Decimal, BeforeValidator(_no_float), Field(ge=0, le=Decimal("0.5"))]
    day_count: Literal["ACT/365", "ACT/360"] = "ACT/365"
    daily_balances: list[DailyBalance] = Field(min_length=1, max_length=400)

    @field_validator("daily_balances")
    @classmethod
    def unique_dates(cls, v: list[DailyBalance]) -> list[DailyBalance]:
        if len({b.date for b in v}) != len(v):
            raise ValueError("duplicate dates in daily_balances")
        return v


class InterestResponse(BaseModel):
    accrued_4dp: Decimal
    posted: Decimal
    daily: list[dict]
    day_count: str


class StatementEntry(Strict):
    entry_id: str
    posted_at: datetime
    direction: Literal["credit", "debit"]
    amount: PositiveMoney


class StatementRequest(Strict):
    opening_balance: Money
    entries: list[StatementEntry] = Field(max_length=10_000)


class StatementResponse(BaseModel):
    opening_balance: Decimal
    total_credits: Decimal
    total_debits: Decimal
    closing_balance: Decimal
    lines: list[dict]
    balanced: bool


class ProviderRecord(BaseModel):
    provider_ref: str
    merchant_ref: str | None = None
    amount: Money
    currency: str = Field(min_length=3, max_length=3)
    status: str
    settlement_id: str | None = None


class InternalRecord(BaseModel):
    internal_ref: str
    provider_ref: str
    amount: Money
    currency: str = Field(min_length=3, max_length=3)
    status: str


class SettlementRecord(BaseModel):
    provider_settlement_id: str
    status: Literal["pending", "settled", "failed"]
    gross_amount: Money
    fee_amount: Money
    payment_ids: list[str] = []


class ReconcileRequest(BaseModel):
    provider_records: list[ProviderRecord] = Field(max_length=50_000)
    internal_records: list[InternalRecord] = Field(max_length=50_000)
    settlements: list[SettlementRecord] = []


class ReconcileItem(BaseModel):
    category: Literal["matched", "missing_internal", "missing_provider", "amount_mismatch", "status_mismatch", "failed_settlement"]
    provider_ref: str | None = None
    internal_ref: str | None = None
    internal_amount: Decimal | None = None
    provider_amount: Decimal | None = None
    detail: str = ""


class ReconcileResponse(BaseModel):
    items: list[ReconcileItem]
    summary: dict
