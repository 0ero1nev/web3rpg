"""Persistent Chroma collection with document-version replacement."""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

from app.knowledge.documents import Chunk
from app.knowledge.embeddings import validate_vectors


class KnowledgeStore:
    def __init__(self, path: Path, model: str, dimension: int, collection_name: str = "onchain_persona_knowledge"):
        import chromadb

        path.mkdir(parents=True, exist_ok=True)
        self.client = chromadb.PersistentClient(path=str(path))
        self.collection = self.client.get_or_create_collection(name=collection_name,
                                                               embedding_function=None)
        metadata = self.collection.metadata or {}
        if metadata and (metadata.get("model") != model or metadata.get("dimension") != dimension):
            raise ValueError("Collection embedding model or dimension differs; use a separate KNOWLEDGE_DB_PATH.")
        if not metadata:
            self.collection.modify(metadata={"model": model, "dimension": dimension})
        self.model = model
        self.dimension = dimension

    def document_rows(self, document_id: str) -> dict:
        return self.collection.get(where={"document_id": document_id},
                                   include=["metadatas"])

    def is_current(self, document_id: str, version: str, expected_ids: set[str],
                   embedding_version: str) -> bool:
        rows = self.document_rows(document_id)
        return set(rows["ids"]) == expected_ids and all(
            item["version"] == version and item.get("embedding_version") == embedding_version
            for item in rows["metadatas"]
        )

    def upsert_document(self, chunks: list[Chunk], vectors: list[list[float]],
                        embedding_version: str) -> int:
        if not chunks or len({item.document_id for item in chunks}) != 1:
            raise ValueError("One nonempty document is required per upsert.")
        validate_vectors(vectors, len(chunks), self.dimension)
        document_id = chunks[0].document_id
        old = set(self.document_rows(document_id)["ids"])
        created_at = datetime.now(timezone.utc).isoformat()
        self.collection.upsert(
            ids=[item.chunk_id for item in chunks],
            documents=[item.content for item in chunks],
            embeddings=vectors,
            metadatas=[{"document_id": item.document_id, "category": item.category,
                        "source": item.source, "section": item.section, "version": item.version,
                        "created_at": created_at, "model": self.model,
                        "embedding_version": embedding_version} for item in chunks],
        )
        stale = old - {item.chunk_id for item in chunks}
        if stale:
            self.collection.delete(ids=list(stale))
        return len(chunks)

    def stats(self, category: str | None = None) -> dict:
        kwargs = {"where": {"category": category}} if category else {}
        rows = self.collection.get(include=["metadatas"], **kwargs)
        documents = {(item["document_id"], item["version"]) for item in rows["metadatas"]}
        categories: dict[str, int] = {}
        for item in rows["metadatas"]:
            categories[item["category"]] = categories.get(item["category"], 0) + 1
        return {"chunks": len(rows["ids"]), "documents": len(documents),
                "categories": categories, "model": self.model, "dimension": self.dimension}

    def stale_ids(self, current_versions: dict[str, str]) -> list[str]:
        rows = self.collection.get(include=["metadatas"])
        return [id_ for id_, item in zip(rows["ids"], rows["metadatas"])
                if current_versions.get(item["document_id"]) != item["version"]]

    def delete_ids(self, ids: list[str]) -> None:
        if ids:
            self.collection.delete(ids=ids)
