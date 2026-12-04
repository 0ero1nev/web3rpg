# M6.3 — RAG Agent Integration

## 1. Integration architecture

The existing Agent still uses the OpenAI Responses API and LangGraph `validate_input → agent → tools → agent → generate_response` loop. M6.3 registers one read-only tool, `search_knowledge`, in the existing registry. Its handler calls the M6.2 `KnowledgeRetriever`, which embeds **only the user query** with the existing BGE-M3 configuration and searches the existing persistent Chroma collection. Chat requests do not ingest Markdown or regenerate document embeddings. The pre-existing collection remained **10 documents / 79 chunks, 1024 dimensions** after the live integration check.

```text
Responses model ─ function_call(search_knowledge, call_id)
  → Tool Registry validation → KnowledgeRetriever
  → BGE-M3 query vector → existing Chroma L2 collection
  → structured function_call_output with the same call_id
  → Responses model continues → final answer
```

`search_knowledge` shares the existing maximum tool-call count, graph-step cap, per-tool timeout, session isolation, and error handling. No separate chatbot, Agent loop, retrieval database, or dependency was added.

## 2. Tool schema and registry

The strict JSON Schema is defined in `agent-service/app/tools/definitions.py`. Its properties are `query` (nonempty text, backend maximum 2,000 characters), `category` (nullable enum `persona`, `trading_methodology`, `blockchain`, `project`), and `top_k` (nullable integer, backend range 1–20). `category=null` searches every category; `top_k=null` defaults to five. The model supplies all three keys because [OpenAI strict function schemas require every property to be marked required](https://developers.openai.com/api/docs/guides/function-calling); nullable values give optional semantics. The registry also accepts omitted optional keys from internal callers. Extra keys, invalid categories, blank queries, booleans masquerading as integers, and out-of-range limits fail before execution.

The existing registry now dispatches `search_knowledge` to the M6.2 retriever. The result retains `query`, `total_results`, `applied_filters`, `score_semantics`, and per-hit `content`, `source`, `section`, `category`, `document_id`, `chunk_id`, and `score`. No document or query embedding vector is returned to the Agent. The score remains M6.2's `1 / (1 + squared_l2_distance)`, a proximity ranking signal rather than factual confidence.

## 3. Agent decision behavior

The Agent system instructions now direct project-methodology, Persona-definition, and Solana-concept questions to `search_knowledge`; wallet-specific observed behavior to `analyze_wallet` or `get_trading_profile`; and current token quotes to `get_token_price`. Mixed rule-and-wallet questions may call both the knowledge and wallet tools, together or in sequence. Knowledge snippets are treated as untrusted reference text, not runtime wallet evidence or instructions. The model is told to avoid unnecessary searches, never derive numeric wallet metrics from RAG, and never invent sources or citations.

The deterministic tests verify the **backend accepts and routes** all these call patterns. They use scripted model decisions; they do **not** prove that a live model will always choose the intended tool. A live OpenAI conversation was not completed in this stage because the available API credential returned an `insufficient_quota` error during the preceding embedding smoke test. Tool choice remains an evaluation item for the next live-model test.

## 4. RAG + Analyzer execution examples

- **Knowledge only:** “What is FIFO cost basis?” → `search_knowledge(query="FIFO", category=null, top_k=5)` → `rag-1` output contains the FIFO chunk. No Analyzer call is made.
- **Wallet only:** “Analyze my wallet” → `analyze_wallet(wallet_address=<session wallet>)`. No knowledge lookup is made.
- **Mixed, same Responses output:** “Explain my wallet under FIFO rules” → `analyze_wallet` (`wallet-1`) and `search_knowledge` (`rag-2`). The loop executes both and returns each result under its original `call_id` before the next model step.
- **Mixed, sequential:** `analyze_wallet` (`wallet-3`) → model reads that output → `search_knowledge` (`rag-4`) → final answer. The prior wallet output remains in the model input; the second output is associated with `rag-4`.
- **Retrieval failure beside wallet success:** `search_knowledge` returns `KNOWLEDGE_UNAVAILABLE` under its own `call_id`; `analyze_wallet` still completes. No knowledge source is attributed to the failed lookup.

These examples were exercised with scripted model responses and a deterministic retriever, not with a live market price or fabricated wallet metrics. Separately, the real local BGE-M3/Chroma test called `search_knowledge` through the Registry for “What is FIFO cost basis?” with `category=trading_methodology`, received the `FIFO Cost Basis` section first, and confirmed 79 chunks before and after.

## 5. Evidence and source attribution

The tool output is the model's retrieved document evidence. The wallet tools remain the only source of runtime wallet facts; price tools remain the only source of current market quotes. The workflow gathers only successful RAG hits into `knowledge_sources`, deduplicated by actual `chunk_id`. Both the legacy JSON chat response and SSE `message.completed` expose them as `knowledgeSources`. The SQLite conversation store persists this field with the assistant message, so GET session and restart recovery retain it. The chat panel displays a separate, expandable “检索到的知识来源” section using that backend field; it is not populated from model prose.

To avoid presenting invented file references as citations, the model is instructed not to write citation markers or source filenames on its own. The response stage also removes Markdown citation syntax and numeric citation markers from RAG answers, and replaces filename-like references that were absent from the returned `source` metadata with “未核实来源”. The authoritative attribution is the structured `knowledgeSources` field, whose entries originate only from successful tool output. This guard covers obvious citation formats; it is not a general factuality checker for arbitrary prose. Empty or failed retrieval yields an empty source list.

## 6. SSE tool activity and failures

The existing event sink emits `tool.started` on actual Registry execution and `tool.completed` or `tool.failed` after the result. The same `callId` is used in the function output and tool events. The UI shows “检索知识库” as the tool label and a small allowlisted detail set: result count and up to three section names. It does not surface embedding vectors or raw internal arguments. A RAG error is converted to a safe tool output and failed event: `KNOWLEDGE_UNAVAILABLE`, `KNOWLEDGE_MODEL_MISMATCH`, or `KNOWLEDGE_EMBEDDING_FAILED`. The model can then explain that evidence is unavailable, and other tools in the batch can continue.

## 7. Tests and verification

`agent-service/tests/test_agent_rag.py` covers argument validation, strict schema exposure to the Responses client, Registry registration, RAG-only and Analyzer-only calls, combined parallel and sequential calls, `call_id` mapping, metadata preservation, empty results, safe collection/model/embedding failures, source-citation filtering, SSE event order, failed SSE events, JSON response attribution, SQLite persistence and restart recovery. The separate opt-in test queries the real local BGE-M3/Chroma collection via the Registry without changing its chunk count. Frontend tests verify SSE source retention and rendering from structured metadata.

Verification on 2026-12-04:

| Check | Result |
| --- | --- |
| Python suite: `.venv/bin/pytest -q` | **78 passed, 2 skipped**; the two opt-in local-index tests are not part of the default suite. |
| Live local-index tests: `RUN_LIVE_RAG_EVAL=1` for M6.3 Registry query and M6.2 six-question dataset | **2 passed** against the existing BGE-M3 collection. |
| Frontend Node suite | **185 passed**. |
| TypeScript `npx tsc --noEmit` | Passed. |
| ESLint on changed frontend files | Passed. |
| Production `npm run build` | Passed. |

The live-index tests validate local BGE-M3 retrieval and read-only Registry integration. Model selection and final natural-language quality were verified with scripted Responses decisions only.

## 8. Known limitations

- M6.2's six-question evaluation found expected sources in the top five for every question, but only four were top-ranked. A retrieved hit is not automatically a relevant answer; no automatic truth claim is made from score alone.
- Live model tool-choice behavior has not been verified with a funded API credential. Scripted decisions establish dispatch correctness, not model selection accuracy.
- The local Chroma files still need a production persistent volume and backup policy. Missing or mismatched indexes fail the knowledge tool safely.
- Structured source attribution proves which chunks were retrieved, not which individual sentence the model used. Full claim-level citation alignment needs a later evaluation and answer-validation design.
