# M6.1 — Onchain Persona Knowledge Base

## Scope and architecture

This phase adds a reproducible, persistent **document ingestion** pipeline. It does not add retrieval as an Agent tool or change the OpenAI Responses API loop, LangGraph workflow, Tool Registry, wallet authorization, or chat sessions.

```text
knowledge/sources.json (explicit allowlist)
  → Markdown loader + SHA-256 document version
  → heading-aware, overlapping chunks + stable content IDs
  → independent embedding provider (default: local Ollama BGE-M3)
  → persistent Chroma collection
```

The Python service had no embedding or vector dependency before M6.1. Chat persistence uses SQLite in `app/core/chat_history.py`; no PostgreSQL/pgvector deployment or reusable vector collection was found in project code, dependencies, environment, or documentation. Chroma adds one local persistent vector store without changing the chat database. It is not evidence of a production persistent volume.

## Knowledge source inventory

The exact allowlist is `knowledge/sources.json`. No directory crawl or wallet transaction cache is ingested.

| Category | Selected documents | Authority |
| --- | --- | --- |
| Persona | `knowledge/personas.md` | Existing `data/personaDefinitions.ts` labels and `lib/persona/personaScoring.ts` eligibility, scoring, and history gates for Sisyphus, Newton, Caesar, Croesus, Icarus, Midas, Don Quixote, Napoleon |
| Trading methodology | `knowledge/trading-methodology.md` | `lib/analysis/tradingProfile.ts` formulas, `lib/analysis/fifoCostLedger.ts`, and `docs/TRADING_PROFILE_FIELD_MAP.md` |
| Blockchain | `knowledge/blockchain.md` | Curated explanations citing official Solana, Jupiter, and Raydium documentation |
| Project | `docs/M3_HISTORY_FIFO.md`, `docs/M4_2_INVENTORY_PROVENANCE.md`, `docs/M4_COST_DIAGNOSTICS.md`, `docs/TRADING_PROFILE_FIELD_MAP.md`, `docs/M5_2_UNIFIED_CHAT_REPORT.md`, `agent-service/README.md`, `docs/AI_CHAT_V1.md` | Existing architecture, inventory provenance, data quality, Agent/Tool Registry, and API documentation |

Project documents can contain historical test-wallet summaries, but the manifest contains no raw transaction log, transaction cache, or per-wallet record collection. Sensitive project docs should be reviewed before adding them to the allowlist.

## Chunking and metadata

The loader requires UTF-8 Markdown with an H1, rejects empty/NUL/oversize documents, validates unique manifest IDs and categories, and blocks paths outside the repository. A document's `version` is the SHA-256 of normalized Markdown content. Headings define section boundaries and heading paths. Long sections use a configurable token proxy (`CHUNK_SIZE` default 550, `CHUNK_OVERLAP` default 80), preserve original text, and repeat section context in each window. This proxy counts CJK characters and word-like identifiers; it is not the BGE tokenizer, so effective model tokens may vary. IDs are SHA-256 of document ID, heading path, and chunk content; unchanged content keeps the same ID.

Chroma records include `chunk_id` (ID), `document_id`, `content`, `embedding`, `category`, `source`, `section`, document `version`, UTC `created_at`, `model`, and `embedding_version`. Collection metadata stores embedding model and dimension. Category filtering and per-document lookup are supported. Changing model or dimensions requires a separate `KNOWLEDGE_DB_PATH`; an existing mismatched collection fails closed.

## Embedding and vector decisions

The default is **BGE-M3 via local Ollama** (`bge-m3`, 1024 dimensions). This matches the multilingual Chinese/English corpus and keeps embeddings independent from the chat LLM provider. [BAAI's model card](https://huggingface.co/BAAI/bge-m3) documents 1024-dimensional vectors; [Ollama's model page](https://ollama.com/library/bge-m3) provides the local model and embed endpoint. `OpenAIEmbeddings` is an optional provider using `text-embedding-3-small` (default 1536 dimensions, explicitly configurable), based on [OpenAI's embedding guide](https://developers.openai.com/api/docs/guides/embeddings). It needs `OPENAI_API_KEY`; the CLI does not silently fall back to another model. Provider calls are batched, dimension/count/finite-value checked, bounded by timeout, and retried for transient Ollama transport/429/5xx failures. The local Ollama model digest is recorded as `embedding_version`, and an unchanged document is re-embedded if that digest changes. Hosted OpenAI records the model name because its response does not expose an immutable weight digest.

Chroma `PersistentClient` provides a local collection with explicit vectors and metadata, consistent with [Chroma client documentation](https://github.com/chroma-core/docs/blob/main/docs/reference/Client.md). It was chosen because no pgvector infrastructure exists in this repository. The chat SQLite store remains independent. Chroma files are under `agent-service/knowledge_index` by default and ignored by Git.

## Ingestion commands

Install Python dependencies with `cd agent-service && .venv/bin/pip install -e '.[test]'`. Pull the local model with `ollama pull bge-m3`. Configure variables in `agent-service/.env` (sample in `.env.example`): `KNOWLEDGE_DB_PATH`, `KNOWLEDGE_MANIFEST`, `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, `EMBEDDING_DIMENSION`, `EMBEDDING_BATCH_SIZE`, `EMBEDDING_RETRIES`, `EMBEDDING_TIMEOUT`, `OLLAMA_BASE_URL`, `CHUNK_SIZE`, and `CHUNK_OVERLAP`. For OpenAI, set `EMBEDDING_PROVIDER=openai`, `EMBEDDING_MODEL=text-embedding-3-small`, `EMBEDDING_DIMENSION=1536`, and `OPENAI_API_KEY`.

```sh
cd agent-service
.venv/bin/python -m app.knowledge ingest
.venv/bin/python -m app.knowledge ingest --category persona
.venv/bin/python -m app.knowledge reindex --category project
.venv/bin/python -m app.knowledge stats
.venv/bin/python -m app.knowledge stats --category blockchain
.venv/bin/python -m app.knowledge prune
.venv/bin/python -m app.knowledge prune --apply
```

`ingest` skips an unchanged document and indexes changed versions. Each document is embedded fully before upsert; stale chunks are deleted after upsert. `reindex` forces regeneration. `prune` defaults to dry run. With `--apply`, it may delete chunks of a removed manifest document, or an older version only after the new version exists in the collection. This prevents a changed but unindexed document from being wiped by cleanup. The collection is local persistent storage; production use needs a persistent mount and backups, which are not configured by this repository.

## Tests and validation

`agent-service/tests/test_knowledge.py` covers loading, source/heading metadata, stable chunks, Chinese text boundaries, invalid documents and paths, provider validation, HTTP retry, model digest lookup, Chroma persistence, duplicate prevention, updates, category stats, model-dimension isolation, and safe prune. Full Python suite: **63 passed**. Automated persistence tests use a deterministic test-only embedding provider; the separate real-model validation below uses BGE-M3.

### Real BGE-M3 validation (2026-12-04)

The local `bge-m3:latest` model was pulled successfully. Default `python -m app.knowledge ingest` embedded and indexed **10 documents / 79 chunks** into the persistent `agent-service/knowledge_index` collection (1024 dimensions). The stored Ollama model digest begins `790764642607`. A second `ingest` reported **0 indexed / 10 skipped**, confirming idempotence. `stats` reported **9 persona**, **8 trading methodology**, **6 blockchain**, and **56 project** chunks. `prune` dry run reported **0 stale** chunks. A real BGE-M3 query for “FIFO 成本基础如何计算？” with `category=trading_methodology` returned the FIFO Cost Basis section first and the PnL metric section second; both hits carried the requested category. This is a smoke test of storage and filtering, not a retrieval-quality evaluation.

An optional OpenAI embedding smoke test returned `insufficient_quota` from the provider before writing vectors. No OpenAI vectors were stored or mixed into the BGE-M3 collection.

## Known limitations and next phase

- The corpus is curated but project docs may drift from implementation; re-index after reviewing changes. The `source` field is traceable provenance, not a cryptographic verification of claims.
- The token proxy approximates chunk length. Extremely long code blocks or sentences may split; 80-token overlap keeps context but cannot guarantee semantic boundaries.
- Chroma local storage is suitable for this MVP, not yet backed by a verified production volume or backup policy.
- The model is 1.2 GB locally, and the host had about 1.8 GiB free after installation. A larger corpus or additional models need a storage plan.
- No retrieval endpoint, ranking evaluation, citation policy, or Agent tool is implemented in M6.1. Those belong to a later phase after measuring retrieval quality.
