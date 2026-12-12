import os
from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """All configuration from environment; secrets injected at runtime, never baked into images."""

    # Docker secrets: files in /run/secrets named like the alias (e.g. INTERNAL_SERVICE_TOKEN) are read automatically
    model_config = SettingsConfigDict(env_file=None, extra="ignore", secrets_dir="/run/secrets" if os.path.isdir("/run/secrets") else None)

    env: str = Field("development", alias="NODE_ENV")
    database_url: str = Field("postgresql://fincore:fincore@localhost:5432/fincore", alias="ANALYTICS_DATABASE_URL")
    internal_service_token: str = Field(..., alias="INTERNAL_SERVICE_TOKEN", min_length=16)
    api_internal_url: str = Field("http://localhost:4000/internal/v1", alias="API_INTERNAL_URL")
    ai_enabled: bool = Field(True, alias="AI_ENABLED")
    llm_provider: str = Field("mock", alias="LLM_PROVIDER")  # mock | openai_compatible
    llm_base_url: str = Field("http://localhost:11434/v1", alias="LLM_BASE_URL")
    llm_api_key: str | None = Field(None, alias="LLM_API_KEY")
    llm_model: str = Field("mock-fin-1", alias="LLM_MODEL")
    llm_timeout_s: float = Field(15.0, alias="LLM_TIMEOUT_S")
    embedding_provider: str = Field("hash", alias="EMBEDDING_PROVIDER")  # hash | openai_compatible
    embedding_model: str = Field("hash-embed-v1", alias="EMBEDDING_MODEL")
    embedding_version: int = Field(1, alias="EMBEDDING_VERSION")
    max_concurrency: int = Field(8, alias="ANALYTICS_MAX_CONCURRENCY")
    rate_limit_per_min: int = Field(120, alias="ANALYTICS_RATE_LIMIT_PER_MIN")
    prompts_dir: str = Field("../../prompts", alias="PROMPTS_DIR")


@lru_cache
def get_settings() -> Settings:
    # empty env vars (e.g. compose interpolation of unset values) must not shadow Docker secrets
    for k in [k for k, v in os.environ.items() if v == ""]:
        del os.environ[k]
    s = Settings()  # type: ignore[call-arg]
    pw = os.environ.get("DB_PASSWORD") or _read_secret("db_password")
    if "${DB_PASSWORD}" in s.database_url and pw:
        from urllib.parse import quote
        s.database_url = s.database_url.replace("${DB_PASSWORD}", quote(pw))
    return s


def _read_secret(name: str) -> str | None:
    try:
        with open(f"/run/secrets/{name}") as f:
            return f.read().strip()
    except OSError:
        return None
