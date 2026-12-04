# M6.2 — RAG Retrieval Engine

## Retrieval architecture

M6.2 adds a read-only service in `agent-service/app/rag/retrieve.py`. It reuses M6.1 `KnowledgeSettings`, the existing Ollama BGE-M3 embedding provider, and the existing `onchain_persona_knowledge` Chroma collection under `agent-service/knowledge_index`. The collection remained **10 documents / 79 chunks / 1024 dimensions** throughout this work. No ingestion, Agent Responses API, Tool Registry, LangGraph, or public route was changed.

```text
query → input/category validation → open existing collection
      → check model, dimension, distance space, local model digest
      → BGE-M3 query embedding → Chroma similarity search
      → optional score cutoff → duplicate suppression → structured hits
```

The async API is `retrieve_knowledge(query: str, category: str | None = None, top_k: int = 5, min_score: float | None = None)`. `KnowledgeRetriever` accepts settings/provider injection for tests. Results contain `content`, `source`, `section`, `category`, `document_id`, `chunk_id`, and `score`; the envelope contains `query`, `total_results`, `applied_filters`, and `score_semantics`. No embedding vectors leave the retrieval service. `total_results` is the number of returned hits after filtering, not an estimate of all matching documents.

## Query processing and score interpretation

The installed Chroma collection was inspected directly: its configuration says `hnsw.space = l2`, its metadata says `model = bge-m3` and `dimension = 1024`, and indexed chunks carry Ollama model digest `790764642607…`. The retriever rejects mismatched model/dimension/digest or a changed distance space instead of silently combining incompatible vectors. It uses `query_embeddings`, so Chroma does not invoke another embedding model or regenerate document vectors.

[Chroma's collection documentation](https://cookbook.chromadb.dev/core/collections/) defines default `l2` as **squared Euclidean distance**, where smaller is closer. The exposed `score = 1 / (1 + distance)` is a monotonic conversion: higher means closer, 1 means identical vectors. It is **not a probability, correctness score, or calibrated semantic relevance measure**. `min_score` applies to this transformed score and accepts 0–1. With no threshold, the service returns nearest neighbors even for an unrelated query; callers must inspect evidence. A high threshold may discard valid answers, as shown below.

`top_k` is limited to 1–20. The service asks Chroma for up to three times `top_k` candidates, then removes repeated chunk IDs and byte-identical content before returning at most `top_k`. It preserves Chroma's distance ordering. Category accepts the canonical metadata values `persona`, `trading_methodology`, `blockchain`, `project`; the CLI also accepts the hyphenated alias `trading-methodology`. Filtering uses Chroma's `where` clause before vector ranking.

## Retrieval evaluation dataset and actual results

The checked-in dataset is `knowledge/retrieval-eval.json`: six questions with expected source document IDs and, where useful, expected section terms. The evaluation used the **real local BGE-M3** and persisted 79-chunk collection, with no new document embeddings. Results below are from an unfiltered `top_k=5` run on 2026-12-04. Scores are rounded for display.

| Query | Top results (rank: source/section, score) | First expected rank | Assessment |
| --- | --- | ---: | --- |
| What is FIFO cost basis? | 1: M4.1 data quality heading, .5425; 2: M3 FIFO history, .5350; 3: Trading methodology / FIFO Cost Basis, .5241 | 2 | Definition is present, but a diagnostic heading outranks it. |
| Why can a wallet have priced swaps but unavailable realized PnL? | 1: Agent README / wallet research workflow, .5598; 2: Trading field map, .5494; 4: Trading methodology / Gross and fee-net realized PnL, .5382 | 2 | Top hit is off topic; category filtering improves it. |
| What is the difference between Token Account and Owner? | 1: Blockchain / SPL token, token mint, token account, and owner, .5928 | 1 | Direct technical explanation first. |
| How is Win Rate calculated? | 1: Trading methodology / Win Rate…, .5735 | 1 | Formula first. |
| What distinguishes Newton from Midas? | 1: Persona / Midas, .4600; 2: Persona / Newton, .4563 | 1 | Both definitions present in top two; scores are lower than other questions. |
| Why are external token transfers not automatically classified as buys? | 1: Blockchain / Swap and transfer, .5975; 2–3: Inventory provenance, .5877/.5682 | 1 | Correct explanation and project rule near the top. |

By the dataset's strict source IDs, **6/6 questions had an expected source in the top five**, **4/6 had one at rank one**, and mean reciprocal rank was **0.833**. These are small-corpus diagnostic numbers, not a production accuracy claim. For the priced-swaps/PnL query, `category=trading_methodology` moved `Gross and fee-net realized PnL` to rank one (score .5382). For the Newton/Midas question, a blanket cutoff above .5 would drop both relevant chunks; no universal threshold is configured. A high `min_score=.99` returns zero rather than fabricating an answer. A missing category returns an empty result without a model call.

## Failure handling

- Empty/oversize queries, unknown categories, invalid `top_k`, and invalid thresholds raise `ValueError` before a query embedding is made.
- Missing index files or collection raise `KnowledgeCollectionUnavailable`; the retriever does not create a replacement collection.
- Model, dimension, digest, or distance-space mismatches raise `KnowledgeModelMismatch`.
- Embedding provider failures are wrapped as `KnowledgeEmbeddingError` without returning fabricated hits.
- Empty collections, categories with no chunks, and threshold-filtered searches return `total_results=0` and `results=[]`.
- Invalid non-finite/negative Chroma distances fail closed. Duplicate IDs and identical content are suppressed.

## Developer interface

```sh
cd agent-service
.venv/bin/python -m app.rag.retrieve \
  --query "Why is my realized PnL unavailable?" \
  --category trading-methodology --top-k 5
.venv/bin/python -m app.rag.retrieve \
  --query "What is FIFO cost basis?" --min-score 0.5
```

The CLI prints query/filters, score semantics, each hit's score, source, section, chunk ID, and full content. Errors exit nonzero with a concise reason. It is a developer command, not a public API.

## Tests and limitations

`agent-service/tests/test_rag_retrieve.py` tests validation, filtering, top-K, thresholds, metadata, duplicate suppression, no-result behavior, missing collection, provider failure, model mismatch, and reopening the persisted collection from a new process. The optional live test reads `knowledge/retrieval-eval.json` and checks all six queries against BGE-M3 with `RUN_LIVE_RAG_EVAL=1`. The full Python suite returned **66 passed, 1 skipped** (the opt-in live test); the separate live retrieval suite returned **4 passed**. `compileall` and `git diff --check` passed. A post-query collection check still reported **10 documents / 79 chunks**. The CLI with `min_score=.99` returned **0 results** for the Newton/Midas query, as expected.

- Dense vector search alone can rank headings or adjacent project docs above the exact answer. The second evaluation question demonstrates this; a later phase should compare lexical or hybrid retrieval and reranking before Agent integration.
- The six-question dataset is small and authored from the current corpus. It is an initial regression check, not a broad relevance benchmark.
- Scores depend on the existing squared-L2 collection and model version. They are not comparable to cosine scores or a rebuilt collection.
- M6.2 does not answer questions or determine factual truth. Retrieved text still needs evidence-aware synthesis and citations in a future Agent integration phase.
