import json
import os
import subprocess
import sys

import pytest

from app.knowledge.config import PROJECT_ROOT, KnowledgeSettings
from app.knowledge.documents import Chunk
from app.knowledge.storage import KnowledgeStore
from app.rag.retrieve import (
    KnowledgeCollectionUnavailable,
    KnowledgeEmbeddingError,
    KnowledgeModelMismatch,
    KnowledgeRetriever,
)


class FakeProvider:
    model = "bge-m3"
    dimension = 3
    version = "digest-test"

    async def embed(self, texts):
        return [[1.0, 0.0, 0.0] for _ in texts]


def make_index(tmp_path):
    settings = KnowledgeSettings(knowledge_db_path=str(tmp_path / "index"),
                                 embedding_dimension=3)
    store = KnowledgeStore(settings.db_path(), "bge-m3", 3)
    for doc_id, category, items, vectors in [
        ("first", "trading_methodology", [("a", "FIFO lot cost", "FIFO")], [[1.0, 0.0, 0.0]]),
        ("second", "blockchain", [("b", "Token owner", "Accounts"),
                                   ("c", "FIFO lot cost", "Duplicate")],
         [[0.0, 1.0, 0.0], [0.9, 0.1, 0.0]]),
    ]:
        chunks = [Chunk(chunk_id, doc_id, category, f"{doc_id}.md", section, "v1", content)
                  for chunk_id, content, section in items]
        store.upsert_document(chunks, vectors, "digest-test")
    return settings


@pytest.mark.asyncio
async def test_retrieve_metadata_topk_filter_threshold_and_duplicates(tmp_path):
    settings = make_index(tmp_path)
    result = await KnowledgeRetriever(settings, FakeProvider()).retrieve_knowledge(" FIFO ", top_k=3)
    assert result.query == "FIFO" and result.total_results == 2
    assert result.results[0].chunk_id == "a" and result.results[0].score == 1
    assert result.results[0].source == "first.md"
    assert result.results[0].document_id == "first" and result.results[0].section == "FIFO"
    assert "embedding" not in result.to_dict()["results"][0]
    filtered = await KnowledgeRetriever(settings, FakeProvider()).retrieve_knowledge(
        "FIFO", category="trading-methodology", top_k=1)
    assert filtered.applied_filters["category"] == "trading_methodology"
    assert [hit.chunk_id for hit in filtered.results] == ["a"]
    low = await KnowledgeRetriever(settings, FakeProvider()).retrieve_knowledge(
        "FIFO", category="blockchain", min_score=0.99)
    assert low.total_results == 0 and low.results == []
    none = await KnowledgeRetriever(settings, FakeProvider()).retrieve_knowledge(
        "FIFO", category="project")
    assert none.total_results == 0


@pytest.mark.asyncio
async def test_validation_and_missing_collection(tmp_path):
    settings = KnowledgeSettings(knowledge_db_path=str(tmp_path / "missing"),
                                 embedding_dimension=3)
    retriever = KnowledgeRetriever(settings, FakeProvider())
    for options in ({"query": ""}, {"query": "x", "category": "other"},
                    {"query": "x", "category": 42},
                    {"query": "x", "top_k": 0}, {"query": "x", "min_score": 1.1}):
        with pytest.raises(ValueError):
            await retriever.retrieve_knowledge(**options)
    with pytest.raises(KnowledgeCollectionUnavailable):
        await retriever.retrieve_knowledge("query")
    assert not settings.db_path().exists()


@pytest.mark.asyncio
async def test_model_mismatch_embedding_error_and_restart(tmp_path):
    settings = make_index(tmp_path)
    class BadVersion(FakeProvider):
        version = "other-digest"
    with pytest.raises(KnowledgeModelMismatch):
        await KnowledgeRetriever(settings, BadVersion()).retrieve_knowledge("query")

    class FailingProvider(FakeProvider):
        async def embed(self, texts):
            raise RuntimeError("offline")
    with pytest.raises(KnowledgeEmbeddingError):
        await KnowledgeRetriever(settings, FailingProvider()).retrieve_knowledge("query")

    wrong = KnowledgeSettings(knowledge_db_path=str(settings.db_path()), embedding_dimension=4)
    with pytest.raises(KnowledgeModelMismatch):
        await KnowledgeRetriever(wrong, FakeProvider()).retrieve_knowledge("query")
    reopened = KnowledgeRetriever(settings, FakeProvider())
    assert (await reopened.retrieve_knowledge("query", top_k=1)).results[0].chunk_id == "a"
    process = subprocess.run(
        [sys.executable, "-c", "import sys; from pathlib import Path; "
         "from app.knowledge.storage import KnowledgeStore; "
         "print(KnowledgeStore(Path(sys.argv[1]), 'bge-m3', 3).stats()['chunks'])",
         str(settings.db_path())], capture_output=True, text=True, check=True,
    )
    assert process.stdout.strip() == "3"


@pytest.mark.skipif(os.getenv("RUN_LIVE_RAG_EVAL") != "1", reason="requires local BGE-M3 index")
@pytest.mark.asyncio
async def test_live_retrieval_dataset():
    cases = json.loads((PROJECT_ROOT / "knowledge/retrieval-eval.json").read_text())
    retriever = KnowledgeRetriever()
    for case in cases:
        result = await retriever.retrieve_knowledge(case["query"], top_k=5)
        assert any(hit.document_id in case["expected_document_ids"] for hit in result.results), case["id"]
        for term in case["expected_section_terms"]:
            assert any(term.lower() in hit.section.lower() for hit in result.results), (case["id"], term)
