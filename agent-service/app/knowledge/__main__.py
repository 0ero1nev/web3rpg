"""CLI: python -m app.knowledge {ingest,reindex,stats,prune}."""
from __future__ import annotations

import argparse
import asyncio
import json

from app.knowledge.config import KnowledgeSettings
from app.knowledge.documents import CATEGORIES, chunk_document, load_manifest, load_markdown
from app.knowledge.embeddings import create_provider
from app.knowledge.storage import KnowledgeStore


async def ingest(settings: KnowledgeSettings, category: str | None = None,
                 force: bool = False) -> dict:
    sources = load_manifest(settings.manifest_path())
    selected = [source for source in sources if category is None or source.category == category]
    store = KnowledgeStore(settings.db_path(), settings.embedding_model, settings.embedding_dimension)
    provider = create_provider(settings)
    if hasattr(provider, "resolve_version"):
        await provider.resolve_version()
    summary = {"documents": len(selected), "indexed": 0, "skipped": 0, "chunks": 0}
    for source in selected:
        document = load_markdown(source)
        chunks = chunk_document(document, settings.chunk_size, settings.chunk_overlap)
        if not force and store.is_current(document.document_id, document.version,
                                          {item.chunk_id for item in chunks}, provider.version):
            summary["skipped"] += 1
            continue
        vectors = []
        for start in range(0, len(chunks), settings.embedding_batch_size):
            batch = chunks[start:start + settings.embedding_batch_size]
            vectors.extend(await provider.embed([item.content for item in batch]))
        summary["chunks"] += store.upsert_document(chunks, vectors, provider.version)
        summary["indexed"] += 1
    return summary


def prune(settings: KnowledgeSettings, apply: bool = False) -> dict:
    sources = load_manifest(settings.manifest_path())
    current = {source.document_id: load_markdown(source).version for source in sources}
    store = KnowledgeStore(settings.db_path(), settings.embedding_model, settings.embedding_dimension)
    stale = store.stale_ids(current)
    if apply:
        rows = store.collection.get(include=["metadatas"])
        indexed = {(item["document_id"], item["version"]) for item in rows["metadatas"]}
        safe = [id_ for id_, item in zip(rows["ids"], rows["metadatas"])
                if id_ in stale and (item["document_id"] not in current
                                     or (item["document_id"], current[item["document_id"]]) in indexed)]
        store.delete_ids(safe)
    else:
        safe = []
    return {"staleChunks": len(stale), "deleted": len(safe),
            "dryRun": not apply, "protectedChunks": len(stale) - len(safe)}


def main() -> None:
    parser = argparse.ArgumentParser(description="Onchain Persona knowledge ingestion")
    parser.add_argument("command", choices=("ingest", "reindex", "stats", "prune"))
    parser.add_argument("--category", choices=sorted(CATEGORIES))
    parser.add_argument("--apply", action="store_true", help="Apply prune deletion; default is dry run")
    args = parser.parse_args()
    settings = KnowledgeSettings()
    if args.command in ("ingest", "reindex"):
        result = asyncio.run(ingest(settings, args.category, force=args.command == "reindex"))
    elif args.command == "stats":
        result = KnowledgeStore(settings.db_path(), settings.embedding_model,
                                settings.embedding_dimension).stats(args.category)
    else:
        result = prune(settings, args.apply)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
