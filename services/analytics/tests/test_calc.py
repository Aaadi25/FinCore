"""Assessment 05 — Decimal financial calculations: success, invalid input, boundaries, failure paths."""
from decimal import Decimal

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.calc import engine
from app.calc.money import round_money, to_decimal
from app.calc.schemas import FeeRequest, InterestRequest, ReconcileRequest, StatementRequest
from app.main import create_app

from .conftest import TOKEN


@pytest.fixture(scope="module")
def client():
    return TestClient(create_app(use_lifespan=False))


@pytest.mark.parametrize("value,expected", [("0.125", "0.12"), ("0.135", "0.14"), ("2.675", "2.68"), ("-0.125", "-0.12"), ("0.005", "0.00"), ("0.015", "0.02")])
def test_half_even_rounding(value, expected):
    assert str(round_money(Decimal(value))) == expected


def test_float_rejected():
    with pytest.raises(TypeError):
        to_decimal(0.1)  # type: ignore[arg-type]
    with pytest.raises(ValidationError):
        FeeRequest(amount=10.5)  # type: ignore[arg-type]


def test_binary_float_problem_is_avoided():
    assert sum([Decimal("0.1")] * 10) == Decimal("1.0")
    assert 0.1 + 0.2 != 0.3  # binary float error that Decimal avoids


def test_fee_matches_node_rule():
    r = engine.calculate_fee(FeeRequest(amount="100.00", fixed="0.25", bps=50))
    assert r.fee == Decimal("0.75") and r.total == Decimal("100.75")


def test_fee_min_max_clamp():
    assert engine.calculate_fee(FeeRequest(amount="1.00", fixed="0", bps=50, min_fee="0.10")).fee == Decimal("0.10")
    assert engine.calculate_fee(FeeRequest(amount="1000000.00", fixed="0", bps=100, max_fee="25.00")).fee == Decimal("25.00")


def test_fee_validation_boundaries():
    for bad in [{"amount": "0"}, {"amount": "-1"}, {"amount": "1", "bps": 1001}, {"amount": "1.00001"}, {"amount": "abc"}]:
        with pytest.raises(ValidationError):
            FeeRequest(**bad)


def test_interest_accrues_daily_and_rounds_once():
    days = [{"date": f"2026-01-{d:02d}", "balance": "1000.00"} for d in range(1, 32)]
    r = engine.calculate_interest(InterestRequest(annual_rate="0.05", daily_balances=days))
    # 1000 * 0.05 / 365 = 0.13698.. -> 0.1370 per day (4dp) * 31 = 4.2470 -> 4.25
    assert r.accrued_4dp == Decimal("4.2470") and r.posted == Decimal("4.25")


def test_interest_leap_year_and_negative_balance():
    r = engine.calculate_interest(InterestRequest(annual_rate="0.0366", daily_balances=[{"date": "2028-02-29", "balance": "1000"}, {"date": "2028-03-01", "balance": "-50"}]))
    assert r.daily[0]["accrual"] == "0.1000" and r.daily[1]["accrual"] == "0.0000"


def test_interest_rejects_duplicate_dates_and_silly_rates():
    with pytest.raises(ValidationError):
        InterestRequest(annual_rate="0.05", daily_balances=[{"date": "2026-01-01", "balance": "1"}, {"date": "2026-01-01", "balance": "1"}])
    with pytest.raises(ValidationError):
        InterestRequest(annual_rate="0.9", daily_balances=[{"date": "2026-01-01", "balance": "1"}])


def test_statement_running_balance():
    r = engine.build_statement(StatementRequest(opening_balance="10.00", entries=[
        {"entry_id": "2", "posted_at": "2026-01-02T00:00:00Z", "direction": "debit", "amount": "3.33"},
        {"entry_id": "1", "posted_at": "2026-01-01T00:00:00Z", "direction": "credit", "amount": "100.01"},
    ]))
    assert r.closing_balance == Decimal("106.68") and r.balanced
    assert [l["entry_id"] for l in r.lines] == ["1", "2"]


def test_reconcile_categories():
    req = ReconcileRequest(
        provider_records=[
            {"provider_ref": "pay_1", "amount": "10.00", "currency": "USD", "status": "succeeded"},
            {"provider_ref": "pay_2", "amount": "20.00", "currency": "USD", "status": "succeeded"},
            {"provider_ref": "pay_3", "amount": "5.00", "currency": "USD", "status": "succeeded"},
            {"provider_ref": "pay_4", "amount": "7.00", "currency": "USD", "status": "failed"},
        ],
        internal_records=[
            {"internal_ref": "a", "provider_ref": "pay_1", "amount": "10.0000", "currency": "USD", "status": "succeeded"},
            {"internal_ref": "b", "provider_ref": "pay_2", "amount": "21.00", "currency": "USD", "status": "succeeded"},
            {"internal_ref": "d", "provider_ref": "pay_4", "amount": "7.00", "currency": "USD", "status": "succeeded"},
            {"internal_ref": "e", "provider_ref": "pay_9", "amount": "1.00", "currency": "USD", "status": "processing"},
        ],
        settlements=[{"provider_settlement_id": "st_1", "status": "failed", "gross_amount": "30.00", "fee_amount": "0.45"}],
    )
    cats = sorted(i.category for i in engine.reconcile(req).items)
    assert cats == ["amount_mismatch", "failed_settlement", "matched", "missing_internal", "missing_provider", "status_mismatch"]


def test_api_requires_service_token(client):
    assert client.post("/v1/calc/fee", json={"amount": "1.00"}).status_code == 401
    assert client.post("/v1/calc/fee", json={"amount": "1.00"}, headers={"authorization": "Bearer wrong-token-xxxxxxxx"}).status_code == 401


def test_api_success_and_safe_validation_errors(client):
    r = client.post("/v1/calc/fee", json={"amount": "100.00", "fixed": "0.25", "bps": 50}, headers=TOKEN)
    assert r.status_code == 200 and r.json()["fee"] == "0.75"
    bad = client.post("/v1/calc/fee", json={"amount": 100.5}, headers=TOKEN)
    assert bad.status_code == 422 and bad.json()["error"]["code"] == "VALIDATION_FAILED"
    assert "Traceback" not in bad.text


def test_benchmark_reconcile_10k_is_fast():
    import time
    n = 10_000
    req = ReconcileRequest(provider_records=[{"provider_ref": f"p{i}", "amount": f"{i}.01", "currency": "USD", "status": "succeeded"} for i in range(n)],
                           internal_records=[{"internal_ref": str(i), "provider_ref": f"p{i}", "amount": f"{i}.01", "currency": "USD", "status": "succeeded"} for i in range(n)])
    t0 = time.perf_counter()
    res = engine.reconcile(req)
    elapsed = time.perf_counter() - t0
    assert res.summary["breaks"] == 0
    assert elapsed < 2.0, f"reconcile of {n} took {elapsed:.2f}s"
