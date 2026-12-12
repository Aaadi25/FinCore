"""Safe defaults: the service starts with an empty environment in development; production refuses placeholders."""
import pytest

from app import config


@pytest.fixture(autouse=True)
def _fresh(monkeypatch):
    config.get_settings.cache_clear()
    yield
    config.get_settings.cache_clear()


def test_empty_env_values_use_safe_defaults(monkeypatch):
    monkeypatch.delenv("INTERNAL_SERVICE_TOKEN", raising=False)
    monkeypatch.setenv("ANALYTICS_DATABASE_URL", "")  # empty must not crash or shadow the default
    s = config.get_settings()
    assert s.internal_service_token == config.DEV_INTERNAL_TOKEN
    assert "localhost:5433" in s.database_url


def test_production_refuses_dev_token(monkeypatch):
    monkeypatch.delenv("INTERNAL_SERVICE_TOKEN", raising=False)
    monkeypatch.setenv("NODE_ENV", "production")
    with pytest.raises(RuntimeError):
        config.get_settings()


def test_db_password_file_fills_placeholder(monkeypatch, tmp_path):
    f = tmp_path / "pw"
    f.write_text("s3cr3t/+\n")
    monkeypatch.setenv("ANALYTICS_DATABASE_URL", "postgresql://fincore_analytics:${DB_PASSWORD}@db:5432/fincore")
    monkeypatch.setenv("DB_PASSWORD_FILE", str(f))
    monkeypatch.delenv("DB_PASSWORD", raising=False)
    assert config.get_settings().database_url == "postgresql://fincore_analytics:s3cr3t%2F%2B@db:5432/fincore"
