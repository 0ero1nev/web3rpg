"""BGE-M3 query embedding and read-only Chroma retrieval.

CLI: python -m app.rag.retrieve --query "What is FIFO cost basis?"
"""
from __future__ import annotations

import argparse
import asyncio
import math
from dataclasses import asdict, dataclass
from typing import Any

import chromadb

from app.knowledge.config import KnowledgeSettings
from app.knowledge.documents import CATEGORIES
from app.knowledge.embeddings import EmbeddingProvider, create_provider, validate_vectors

COLLECTION_NAME = "onchain_persona_knowledge"
MAX_TOP_K = 20


class KnowledgeCollectionUnavailable(RuntimeError):
    """The previously ingested collection cannot be opened."""


class KnowledgeModelMismatch(RuntimeError):
    """The query model or dimension differs from the stored vectors."""


class KnowledgeEmbeddingError(RuntimeError):
    """The configured query embedding provider failed."""


@dataclass(frozen=True)
class KnowledgeHit:
    content: str
    source: str
    section: str
    category: str
    document_id: str
    chunk_id: str
    score: float


@dataclass(frozen=True)
class RetrievalResult:
    query: str
    total_results: int
    applied_filters: dict[str, Any]
    results: list[KnowledgeHit]
    score_semantics: str = "1 / (1 + squared_l2_distance); higher is closer, not a probability"

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _category(value: str | None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("Knowledge category must be text.")
    normalized = value.strip().replace("-", "_")
    if normalized not in CATEGORIES:
        raise ValueError(f"Unknown knowledge category: {value}")
    return normalized


def validate_retrieval_request(query: str, category: str | None, top_k: int,
                               min_score: float | None) -> tuple[str, str | None]:
    if not isinstance(query, str) or not query.strip():
        raise ValueError("Query must be nonempty text.")
    clean = query.strip()
    if len(clean) > 2000:
        raise ValueError("Query exceeds 2000 characters.")
    normalized_category = _category(category)
    if isinstance(top_k, bool) or not isinstance(top_k, int) or not 1 <= top_k <= MAX_TOP_K:
        raise ValueError(f"top_k must be an integer from 1 to {MAX_TOP_K}.")
    if min_score is not None and (isinstance(min_score, bool)
                                  or not isinstance(min_score, (float, int))
                                  or not math.isfinite(min_score) or not 0 <= min_score <= 1):
        raise ValueError("min_score must be a finite number from 0 to 1.")
    return clean, normalized_category


class KnowledgeRetriever:
    def __init__(self, settings: KnowledgeSettings | None = None,
                 provider: EmbeddingProvider | None = None):
        self.settings = settings or KnowledgeSettings()
        self.provider = provider

    def _collection(self):
        path = self.settings.db_path()
        if not (path / "chroma.sqlite3").is_file():
            raise KnowledgeCollectionUnavailable(f"Knowledge index does not exist: {path}")
        try:
            client = chromadb.PersistentClient(path=str(path))
            collection = client.get_collection(COLLECTION_NAME, embedding_function=None)
        except Exception as error:
            raise KnowledgeCollectionUnavailable("Knowledge collection is unavailable.") from error
        metadata = collection.metadata or {}
        if (metadata.get("model") != self.settings.embedding_model
                or metadata.get("dimension") != self.settings.embedding_dimension):
            raise KnowledgeModelMismatch("Stored embedding model or dimension differs from query configuration.")
        space = (collection.configuration.get("hnsw") or {}).get("space")
        if space != "l2":
            raise KnowledgeModelMismatch(f"Unsupported collection distance space: {space}.")
        return collection

    async def retrieve_knowledge(self, query: str, category: str | None = None,
                                 top_k: int = 5, min_score: float | None = None) -> RetrievalResult:
        clean, category = validate_retrieval_request(query, category, top_k, min_score)
        filters = {"category": category, "top_k": top_k, "min_score": min_score}
        collection = self._collection()
        if collection.count() == 0:
            return RetrievalResult(clean, 0, filters, [])
        where = {"category": category} if category else None
        if where and not collection.get(where=where, limit=1, include=[])["ids"]:
            return RetrievalResult(clean, 0, filters, [])

        provider = self.provider or create_provider(self.settings)
        if provider.model != self.settings.embedding_model or provider.dimension != self.settings.embedding_dimension:
            raise KnowledgeModelMismatch("Query embedding provider differs from stored model or dimension.")
        try:
            if hasattr(provider, "resolve_version"):
                await provider.resolve_version()
            old = collection.get(where={"embedding_version": {"$ne": provider.version}},
                                 limit=1, include=[])
            if old["ids"]:
                raise KnowledgeModelMismatch("Stored chunks use another embedding model version; re-index first.")
            vectors = await provider.embed([clean])
            validate_vectors(vectors, 1, self.settings.embedding_dimension)
        except KnowledgeModelMismatch:
            raise
        except Exception as error:
            raise KnowledgeEmbeddingError("Could not embed knowledge query.") from error

        candidate_count = min(collection.count(), max(top_k * 3, top_k))
        try:
            raw = collection.query(query_embeddings=vectors, n_results=candidate_count,
                                   where=where, include=["documents", "metadatas", "distances"])
        except Exception as error:
            raise KnowledgeCollectionUnavailable("Knowledge similarity search failed.") from error
        hits: list[KnowledgeHit] = []
        seen_ids: set[str] = set()
        seen_content: set[str] = set()
        for chunk_id, content, metadata, distance in zip(
            raw["ids"][0], raw["documents"][0], raw["metadatas"][0], raw["distances"][0]
        ):
            if (not isinstance(distance, (int, float)) or not math.isfinite(distance)
                    or distance < -1e-6):
                raise KnowledgeCollectionUnavailable("Knowledge index returned an invalid distance.")
            score = 1 / (1 + max(0.0, distance))
            if min_score is not None and score < min_score:
                continue
            if chunk_id in seen_ids or content in seen_content:
                continue
            seen_ids.add(chunk_id)
            seen_content.add(content)
            hits.append(KnowledgeHit(content=content, source=metadata["source"],
                                     section=metadata["section"], category=metadata["category"],
                                     document_id=metadata["document_id"], chunk_id=chunk_id,
                                     score=score))
            if len(hits) == top_k:
                break
        return RetrievalResult(clean, len(hits), filters, hits)


async def retrieve_knowledge(query: str, category: str | None = None,
                             top_k: int = 5, min_score: float | None = None) -> RetrievalResult:
    return await KnowledgeRetriever().retrieve_knowledge(query, category, top_k, min_score)


def main() -> None:
    parser = argparse.ArgumentParser(description="Inspect the local Onchain Persona knowledge index")
    parser.add_argument("--query", required=True)
    parser.add_argument("--category", help="persona, trading-methodology, blockchain, or project")
    parser.add_argument("--top-k", type=int, default=5)
    parser.add_argument("--min-score", type=float)
    args = parser.parse_args()
    try:
        result = asyncio.run(retrieve_knowledge(args.query, args.category, args.top_k, args.min_score))
    except (ValueError, KnowledgeCollectionUnavailable, KnowledgeModelMismatch,
            KnowledgeEmbeddingError) as error:
        parser.exit(2, f"Retrieval failed: {error}\n")
    print(f"Query: {result.query}\nFilters: {result.applied_filters}\nResults: {result.total_results}")
    print(f"Score: {result.score_semantics}")
    for index, hit in enumerate(result.results, 1):
        print(f"\n[{index}] score={hit.score:.4f} category={hit.category} id={hit.chunk_id}")
        print(f"Source: {hit.source}\nSection: {hit.section}\n{hit.content}")


if __name__ == "__main__":
    main()
