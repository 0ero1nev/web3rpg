from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

SERVICE_ROOT = Path(__file__).resolve().parents[2]
PROJECT_ROOT = SERVICE_ROOT.parent


class KnowledgeSettings(BaseSettings):
    knowledge_db_path: str = "knowledge_index"
    knowledge_manifest: str = "knowledge/sources.json"
    embedding_provider: Literal["ollama", "openai"] = "ollama"
    embedding_model: str = "bge-m3"
    embedding_dimension: int = Field(default=1024, gt=0, le=4096)
    embedding_batch_size: int = Field(default=16, ge=1, le=128)
    embedding_retries: int = Field(default=2, ge=0, le=5)
    embedding_timeout: float = Field(default=90, gt=0, le=600)
    ollama_base_url: str = "http://127.0.0.1:11434"
    openai_api_key: SecretStr | None = None
    chunk_size: int = Field(default=550, ge=100, le=2000)
    chunk_overlap: int = Field(default=80, ge=0, le=500)
    model_config = SettingsConfigDict(env_file=SERVICE_ROOT / ".env", extra="ignore")

    def db_path(self) -> Path:
        path = Path(self.knowledge_db_path).expanduser()
        return (path if path.is_absolute() else SERVICE_ROOT / path).resolve()

    def manifest_path(self) -> Path:
        path = Path(self.knowledge_manifest).expanduser()
        return (path if path.is_absolute() else PROJECT_ROOT / path).resolve()
