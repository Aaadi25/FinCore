"""Assessment 06 — risk analytics on synthetic data."""
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from app.main import create_app
from app.risk.engine import DISCLAIMER, ScoreRequest, score

from .conftest import TOKEN

NOW = datetime(2026, 12, 1, 12, 0, tzinfo=timezone.utc)


def hist(n, minutes_apart=5, amount="20.00", dest="w1"):
    return [{"amount": amount, "created_at": (NOW - timedelta(minutes=minutes_apart * (i + 1))).isoformat(), "destination_id": dest} for i in range(n)]


def test_low_risk_normal_transfer():
    r = score(ScoreRequest(transfer={"amount": "25.00", "created_at": NOW.isoformat(), "beneficiary_age_hours": 500}, history=hist(3, minutes_apart=600)))
    assert r.score == 0 and r.flags == [] and r.disclaimer == DISCLAIMER


def test_velocity_spike_and_new_beneficiary():
    r = score(ScoreRequest(transfer={"amount": "950.00", "created_at": NOW.isoformat(), "beneficiary_age_hours": 1}, history=hist(6)))
    assert {"HIGH_VELOCITY_1H", "AMOUNT_SPIKE", "LARGE_AMOUNT", "NEW_BENEFICIARY"} <= set(r.flags)
    assert r.score == 90


def test_fan_out_and_score_cap():
    h = [{"amount": "100.00", "created_at": (NOW - timedelta(minutes=i)).isoformat(), "destination_id": f"w{i}"} for i in range(1, 20)]
    r = score(ScoreRequest(transfer={"amount": "1000.00", "created_at": NOW.isoformat(), "beneficiary_age_hours": 0}, history=h))
    assert "FAN_OUT" in r.flags and r.score == 100


def test_future_history_is_ignored():
    future = [{"amount": "1.00", "created_at": (NOW + timedelta(minutes=1)).isoformat()}] * 10
    assert score(ScoreRequest(transfer={"amount": "5.00", "created_at": NOW.isoformat()}, history=future)).features["history_size"] == 0


def test_api_validation_and_report():
    c = TestClient(create_app(use_lifespan=False))
    assert c.post("/v1/risk/score", json={"transfer": {"amount": "-1", "created_at": NOW.isoformat()}}, headers=TOKEN).status_code == 422
    r = c.post("/v1/risk/report", json={"transfers": [{"amount": "10.00", "created_at": NOW.isoformat(), "customer_id": "c1", "status": "completed"},
                                                      {"amount": "5.00", "created_at": NOW.isoformat(), "customer_id": "c1", "status": "failed"}]}, headers=TOKEN)
    body = r.json()
    assert body["completed_volume"] == "10.00" and body["failure_rate"] == "0.5000" and body["data"] == "synthetic"
