"""Batch embedding providers, independent from the chat model."""
from __future__ import annotations

import asyncio
import math
from typing import Protocol

import httpx

from app.knowledge.config import KnowledgeSettings


class EmbeddingProvider(Protocol):
    model: str
    dimension: int
    version: str

    async def embed(self, texts: list[str]) -> list[list[float]]: ...


def validate_vectors(vectors: list[list[float]], expected_count: int, dimension: int) -> None:
    if len(vectors) != expected_count or any(
        len(vector) != dimension or not all(isinstance(value, (int, float))
                                             and math.isfinite(value) for value in vector)
        for vector in vectors
    ):
        raise ValueError("Embedding count, dimension, or values are invalid.")


class OllamaEmbeddings:
    def __init__(self, settings: KnowledgeSettings):
        self.model = settings.embedding_model
        self.dimension = settings.embedding_dimension
        self.version = settings.embedding_model
        self.base_url = settings.ollama_base_url.rstrip("/")
        self.timeout = settings.embedding_timeout
        self.retries = settings.embedding_retries

    async def resolve_version(self) -> None:
        """Record Ollama's immutable local model digest when available."""
        async with httpx.AsyncClient(timeout=self.timeout) as client:
            try:
                response = await client.get(f"{self.base_url}/api/tags")
                response.raise_for_status()
                names = {self.model, f"{self.model}:latest"}
                model = next((item for item in response.json().get("models", [])
                              if item.get("name") in names or item.get("model") in names), None)
                if not model or not model.get("digest"):
                    raise ValueError("Embedding model not installed in Ollama.")
                self.version = str(model["digest"])
            except (httpx.HTTPError, ValueError, KeyError, TypeError) as error:
                raise RuntimeError("Cannot verify Ollama embedding model digest; install the model first.") from error

    async def embed(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        async with httpx.AsyncClient(timeout=self.timeout) as client:
            for attempt in range(self.retries + 1):
                try:
                    response = await client.post(f"{self.base_url}/api/embed",
                                                 json={"model": self.model, "input": texts})
                    response.raise_for_status()
                    vectors = response.json()["embeddings"]
                    validate_vectors(vectors, len(texts), self.dimension)
                    return vectors
                except (ValueError, KeyError, TypeError) as error:
                    raise RuntimeError("Ollama returned invalid embedding data.") from error
                except (httpx.TransportError, httpx.HTTPStatusError) as error:
                    if (isinstance(error, httpx.HTTPStatusError)
                            and error.response.status_code not in (429, 500, 502, 503, 504)) or attempt == self.retries:
                        raise RuntimeError("Ollama embedding request failed.") from error
                    await asyncio.sleep(min(2 ** attempt, 4))
        raise RuntimeError("Ollama embedding request failed.")


class OpenAIEmbeddings:
    def __init__(self, settings: KnowledgeSettings):
        if settings.openai_api_key is None:
            raise ValueError("OPENAI_API_KEY is required for OpenAI embeddings.")
        self.model = settings.embedding_model
        self.dimension = settings.embedding_dimension
        self.version = settings.embedding_model
        self.api_key = settings.openai_api_key.get_secret_value()
        self.timeout = settings.embedding_timeout
        self.retries = settings.embedding_retries

    async def embed(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        from openai import AsyncOpenAI

        async with AsyncOpenAI(api_key=self.api_key, timeout=self.timeout,
                               max_retries=self.retries) as client:
            response = await client.embeddings.create(model=self.model, input=texts,
                                                      dimensions=self.dimension)
        vectors = [item.embedding for item in sorted(response.data, key=lambda item: item.index)]
        validate_vectors(vectors, len(texts), self.dimension)
        return vectors


def create_provider(settings: KnowledgeSettings) -> EmbeddingProvider:
    if settings.embedding_provider == "ollama":
        return OllamaEmbeddings(settings)
    if settings.embedding_provider == "openai":
        return OpenAIEmbeddings(settings)
    raise ValueError(f"Unknown embedding provider: {settings.embedding_provider}")
