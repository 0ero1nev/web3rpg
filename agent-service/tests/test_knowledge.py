import json
from pathlib import Path

import httpx
import pytest

from app.knowledge.__main__ import ingest, prune
from app.knowledge.config import KnowledgeSettings
from app.knowledge.documents import Source, chunk_document, load_manifest, load_markdown
from app.knowledge.embeddings import OllamaEmbeddings, create_provider, validate_vectors
from app.knowledge.storage import KnowledgeStore


def fixture_settings(tmp_path: Path, monkeypatch) -> KnowledgeSettings:
    root = tmp_path / "docs"
    root.mkdir()
    (root / "one.md").write_text("# Example\n\n## Alpha\n中文 definition.\n\n## Beta\nSecond rule.")
    manifest = tmp_path / "sources.json"
    manifest.write_text(json.dumps([{"document_id": "example", "category": "persona",
                                     "path": "docs/one.md", "source": "local-test"}]))
    monkeypatch.setattr("app.knowledge.__main__.load_manifest",
                        lambda path: load_manifest(path, tmp_path))
    return KnowledgeSettings(knowledge_db_path=str(tmp_path / "index"),
                             knowledge_manifest=str(manifest), embedding_dimension=3)


class FakeProvider:
    model = "bge-m3"
    dimension = 3
    version = "bge-m3-test"

    async def embed(self, texts):
        return [[float(len(text)), 1.0, 0.0] for text in texts]


def test_markdown_metadata_and_heading_chunks(tmp_path):
    path = tmp_path / "doc.md"
    path.write_text("# Title\n\n## Rule A\n中文定义。\n\n## Rule B\nSecond definition.")
    doc = load_markdown(Source("example", "persona", path, "source-file"))
    assert doc.title == "Title" and len(doc.version) == 64
    chunks = chunk_document(doc, size=100, overlap=20)
    assert {chunk.section for chunk in chunks} >= {"Title / Rule A", "Title / Rule B"}
    assert all(chunk.source == "source-file" and chunk.version == doc.version for chunk in chunks)
    assert [chunk.chunk_id for chunk in chunks] == [chunk.chunk_id for chunk in chunk_document(doc, 100, 20)]


def test_long_chinese_chunk_keeps_original_text(tmp_path):
    path = tmp_path / "long.md"
    path.write_text("# 标题\n\n## 规则\n" + "中文连续文本。" * 40)
    doc = load_markdown(Source("example", "persona", path, "local"))
    chunks = chunk_document(doc, 100, 20)
    assert len(chunks) > 1 and "中 文" not in chunks[0].content
    assert all("Section: 标题 / 规则" in chunk.content for chunk in chunks if chunk.section.endswith("规则"))


def test_invalid_documents_and_manifest(tmp_path):
    invalid = tmp_path / "bad.md"
    invalid.write_text("No heading")
    with pytest.raises(ValueError, match="H1"):
        load_markdown(Source("bad", "persona", invalid, "local"))
    manifest = tmp_path / "manifest.json"
    manifest.write_text(json.dumps([{"document_id": "bad", "category": "persona",
                                     "path": "../elsewhere.md", "source": "local"}]))
    with pytest.raises(ValueError, match="escapes"):
        load_manifest(manifest, tmp_path)
    valid = tmp_path / "valid.md"
    valid.write_text("# Valid\ntext")
    with pytest.raises(ValueError):
        chunk_document(load_markdown(Source("x", "persona", valid, "local")), 100, 100)


def test_embedding_validation_and_missing_provider():
    validate_vectors([[1.0, 2.0, 3.0]], 1, 3)
    with pytest.raises(ValueError, match="dimension"):
        validate_vectors([[1.0, 2.0]], 1, 3)
    with pytest.raises(ValueError, match="OPENAI_API_KEY"):
        create_provider(KnowledgeSettings(embedding_provider="openai", openai_api_key=None))


@pytest.mark.asyncio
async def test_ollama_batch_request_and_retry(monkeypatch):
    calls = []

    async def fake_post(self, url, **kwargs):
        calls.append(kwargs["json"])
        if len(calls) == 1:
            return httpx.Response(503, request=httpx.Request("POST", url))
        return httpx.Response(200, json={"embeddings": [[1.0, 2.0, 3.0]]},
                              request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr("app.knowledge.embeddings.asyncio.sleep", lambda seconds: immediate())
    provider = OllamaEmbeddings(KnowledgeSettings(embedding_dimension=3))
    assert await provider.embed(["hello"]) == [[1.0, 2.0, 3.0]]
    assert len(calls) == 2 and calls[-1]["model"] == "bge-m3"


@pytest.mark.asyncio
async def test_ollama_model_digest_and_invalid_response(monkeypatch):
    async def fake_get(self, url, **kwargs):
        return httpx.Response(200, json={"models": [{"name": "bge-m3:latest", "digest": "sha256:test"}]},
                              request=httpx.Request("GET", url))

    async def fake_post(self, url, **kwargs):
        return httpx.Response(200, json={"embeddings": [[1.0, 2.0]]},
                              request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    provider = OllamaEmbeddings(KnowledgeSettings(embedding_dimension=3))
    await provider.resolve_version()
    assert provider.version == "sha256:test"
    with pytest.raises(RuntimeError, match="invalid embedding"):
        await provider.embed(["text"])


async def immediate():
    return None


@pytest.mark.asyncio
async def test_persistence_duplicate_update_stats_and_prune(tmp_path, monkeypatch):
    settings = fixture_settings(tmp_path, monkeypatch)
    monkeypatch.setattr("app.knowledge.__main__.create_provider", lambda _: FakeProvider())
    first = await ingest(settings)
    assert first["indexed"] == 1 and first["chunks"] >= 2
    assert (await ingest(settings))["skipped"] == 1
    store = KnowledgeStore(settings.db_path(), "bge-m3", 3)
    assert store.stats()["documents"] == 1
    assert store.stats("persona")["chunks"] == first["chunks"]
    assert store.stats("blockchain")["chunks"] == 0
    old_ids = set(store.document_rows("example")["ids"])
    doc = tmp_path / "docs" / "one.md"
    doc.write_text(doc.read_text() + "\n\n## Gamma\nThird rule.")
    assert prune(settings)["staleChunks"] == len(old_ids)
    assert prune(settings, apply=True)["deleted"] == 0
    assert set(store.document_rows("example")["ids"]) == old_ids
    updated = await ingest(settings)
    assert updated["indexed"] == 1
    reopened = KnowledgeStore(settings.db_path(), "bge-m3", 3)
    assert reopened.stats()["documents"] == 1
    assert all(item["embedding_version"] == "bge-m3-test"
               for item in reopened.document_rows("example")["metadatas"])
    class NewVersion(FakeProvider):
        version = "bge-m3-new-digest"
    monkeypatch.setattr("app.knowledge.__main__.create_provider", lambda _: NewVersion())
    assert (await ingest(settings))["indexed"] == 1
    assert (await ingest(settings))["skipped"] == 1
    assert not old_ids.intersection(reopened.stale_ids({"example": "not-current"})) == set()
    assert prune(settings)["staleChunks"] == 0
    with pytest.raises(ValueError, match="dimension"):
        KnowledgeStore(settings.db_path(), "bge-m3", 4)
