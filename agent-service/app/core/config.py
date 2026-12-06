from functools import lru_cache
from typing import Literal

from pydantic import AnyHttpUrl, Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime configuration. SecretStr prevents accidental repr/log leakage."""

    analyzer_base_url: AnyHttpUrl = Field(default="http://127.0.0.1:3000")
    analyzer_service_token: SecretStr
    analyzer_timeout: float = Field(default=120.0, gt=0, le=600)
    analyzer_sites_auth_token: SecretStr | None = None

    ai_provider: Literal["openai", "deepseek"] = "openai"
    openai_api_key: SecretStr | None = None
    openai_model: str = Field(default="gpt-5-mini", min_length=1)
    deepseek_api_key: SecretStr | None = None
    deepseek_base_url: AnyHttpUrl = Field(default="https://api.deepseek.com")
    deepseek_model: str = Field(default="deepseek-flash", min_length=1)
    openai_timeout: float = Field(default=60.0, gt=0, le=300)
    model_max_output_tokens: int = Field(default=1800, ge=800, le=4096)
    model_retries: int = Field(default=2, ge=0, le=5)

    agent_request_timeout: float = Field(default=150.0, gt=0, le=900)
    agent_max_tool_calls: int = Field(default=4, ge=0, le=8)
    agent_max_graph_steps: int = Field(default=16, ge=4, le=40)
    tool_execution_timeout: float = Field(default=125.0, gt=0, le=600)
    chat_db_path: str = "data/chat.sqlite3"
    analysis_job_timeout: float = Field(default=900.0, gt=0, le=3600)
    analysis_job_lease_seconds: float = Field(default=30.0, ge=10, le=300)
    analysis_job_result_ttl: float = Field(default=600.0, gt=0, le=86400)

    log_level: str = Field(default="INFO")

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
        case_sensitive=False,
    )


@lru_cache
def get_settings() -> Settings:
    return Settings()  # type: ignore[call-arg]
