# M6.4 — RAG Evaluation & Real Model Validation

Run date: 2026-12-04 (Asia/Shanghai). This report describes recorded runs, not a guarantee for later model versions or market prices.

## Scope and artifacts

The versioned [40-case dataset](../knowledge/agent-eval-v1.json) covers Persona (6), trading methodology (6), Solana (5), project documents (5), wallet (5), combined RAG + wallet (5), token price (4), and unrelated requests (4). Every case declares `expected_tools`, `expected_categories`, `expected_sources` (document and section where applicable), expected behavior, and notes. The expected behavior is a check, not a fabricated answer. The evaluation wallet is supplied at runtime; the dataset contains no private wallet data.

Machine-readable evidence: [retrieval and first-decision results](evaluations/M6_4_results.json), [full workflow traces](evaluations/M6_4_workflows.json), [sequential market probe](evaluations/M6_4_sequential_probe.json), and [manual claim review](evaluations/M6_4_answer_review.json). The runner is [`agent-service/app/evaluation/rag.py`](../agent-service/app/evaluation/rag.py). The generated files redact the evaluation address and omit credentials. Public mint addresses are preserved.

## Architecture and run separation

```mermaid
flowchart LR
    D[40 versioned questions] --> R[BGE-M3 query embedding]
    R --> C[Existing Chroma collection: 79 chunks]
    D --> M[Real Responses API model]
    M --> G[Existing LangGraph and Tool Registry]
    G --> C
    G --> A[Existing Analyzer]
    G --> P[DEX Screener]
    C --> E[Retrieval metrics]
    G --> T[Tool and answer traces]
    T --> H[Explicit human claim review]
```

The 40-case tool-selection run used the configured **DeepSeek `deepseek-flash` model through the existing OpenAI Responses API client**, `tool_choice="auto"`, and the existing tool definitions. All 40 first decisions came from live provider responses. The eight full workflow runs used the same real model, real BGE-M3/Chroma retrieval, the local Analyzer endpoint, and the real DEX Screener client. No scripted model decision is counted as real-model success. Existing unit tests use scripted decisions and do not make real model calls.

The model-selection score measures only the **first Responses decision**. Its calls were validated but not executed in that phase. Full workflows execute calls, pass outputs back with the original `call_id`, and let the model answer. A second model response after tool output does not itself prove sequential **tool** calls; none of the primary eight workflows contains a second tool batch chosen after a previous tool result. A separate live market probe explicitly tests that path.

## Real model tool selection and arguments

| Measure | Result |
| --- | ---: |
| Live first decisions completed | 40/40 |
| Exact expected tool-name set | 27/40 = **67.5%** |
| Registry-valid argument sets | 40/40 = **100%** |
| Case-specific category/period/mint alignment | 32/40 = **80.0%** |
| Provider tokens reported for 40 decisions | 62,145 total |
| Median / approximate p95 first-decision latency | 5.07 s / 18.00 s |

The 100% figure means schema and wallet authorization passed; it does **not** mean the arguments were best for the question. The intent check compares knowledge category with the benchmark category, an explicitly requested 30D/90D period with the tool argument, and an explicit mint with the price argument. Eight cases missed the benchmark category: `p06`, `m01`, `m03`, `m05`, `d02`, `d03`, `c03`, and `c05`. Some of these still retrieved useful text because the category was broad or adjacent; the strict benchmark is preserved in the JSON.

Exact tool-set matches by group: Persona 2/6, methodology 3/6, Solana 5/5, project 4/5, wallet 3/5, combined 3/5, token price 3/4, unrelated 4/4. The 13 mismatches were mostly **extra calls**: generic Persona/methodology questions triggered wallet analysis, and USDC price case `t02` also requested token info. `w02` requested both analysis and generic Persona rules although the benchmark asked for wallet evidence alone. `c03` used `analyze_wallet` where the benchmark expected `get_trading_profile` for observed concentration. The wallet address was injected into every model prompt; that likely contributed to extra wallet calls, but causality was not independently proven.

The provider returned real `call_id` values and token usage in the JSON. These are recorded per case, along with tool name, sanitized arguments, first response text, and latency. The explicit-price cases used the mint appearing in the question. The context-free follow-up `t04` correctly asked which mint was meant and called no tool.

## Retrieval quality

The runner embeds each of the 27 cases with explicit source ground truth, queries the unchanged 1024-dimensional BGE-M3/Chroma collection, then maps expected document-and-section targets to actual indexed chunk IDs. A hit is an indexed chunk matching those targets. `score` is the existing retrieval service relevance score; the evaluation does not reinterpret Chroma distance. No index write or embedding rebuild occurred; chunk count was **79 before and after**.

Macro averages over 27 questions:

| K | Hit Rate@K | Recall@K | Precision@K | MRR@K |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 0.7407 | 0.6852 | 0.7407 | 0.7407 |
| 3 | 0.9630 | 0.9630 | 0.3704 | 0.8457 |
| 5 | 0.9630 | 0.9630 | 0.2222 | 0.8457 |

Seven Top-1 misses were `p02`, `m02`, `m03`, `d04`, `d05`, `c01`, and `c02`. Six found an expected chunk by rank 2 or 3. `c02` had no exact target chunk in Top-5; its top result came from related Analyzer FIFO history, while the benchmark specifically names the trading methodology FIFO section. These are **section-exact** metrics, so a related but differently indexed document can be useful and still score as a miss. The low Precision@5 also reflects the one or few explicitly relevant chunks per case and the five-result denominator. No reranker was added.

## Full workflow, answer quality, and attribution

Eight selected workflows completed. All observed function calls had matching tool outputs by `call_id` (**8/8 workflow records**), and the backend's structured knowledge sources exactly matched actual successful retrieval outputs (**8/8**; three workflows used RAG). `p02` and `c01` made two tools in one first response. `m02` used RAG alone; `t01` obtained a live price; `t04` and `u01` needed no tool. The recorded `t01` rerun returned USD **67.014** from DEX Screener at **2026-12-04 11:14:40 UTC**; this is a historical observation from the run, not a current price for future readers.

The out-of-dataset sequential probe asked the real model to call `get_token_info` first and call `get_token_price` only after a matching Solana pair was confirmed. It produced **three Responses turns**: information call, price call, final answer. Both tools executed against the real market provider, the second call used the `tokenAddress` returned by the first, and both `call_id` values matched their outputs. This proves the existing loop can perform a dependent second tool batch under an explicit instruction; it does not prove the model will always choose this sequence for ordinary prompts. The probe's quote is time-sensitive and recorded in its JSON.

Manual review of the eight final answers marked **8/8 relevant**: answers either addressed the request or accurately explained why wallet evidence was unavailable. The review audited 26 material factual claims; 24 had recorded tool or retrieved-document support. The **unsupported-claim rate was 2/26 = 7.7%**, limited to this small manually selected sample. One answer inferred that the evaluation address was the Solana System Program without tool evidence; another named the mint as wrapped SOL although `get_token_price` returned a mint and quote but no token identity. Those facts may be true outside the captured evidence; they fail this evaluation's evidence-only rule. The review file lists every counted claim and its rationale. Creative text and suggestions were excluded from the denominator.

Structured source attribution was correct in all three RAG workflows, but **0/3 RAG answers named a document, section, or chunk in the answer text**. Generic phrases such as “knowledge base document” do not let a reader verify a specific rule. Thus backend attribution integrity is 100% in this sample, while inline attribution accuracy under the stricter reader-facing rubric is 0%. These two measures should not be conflated. The manual relevance and support labels are supplementary human judgments, not automatic proof of universal groundedness.

The wallet-dependent workflows `w01`, `w04`, and `c01` encountered `PROVIDER_ERROR`; `p02` also made an unnecessary wallet call that failed. Their answers did not invent realized PnL, cost basis, or a Persona conclusion. `w04` returned only an unavailable message, which is factually safe but offers little recovery detail. No **available** wallet metric was produced, so correct use of non-null Analyzer evidence and unavailable-metric formatting under a real wallet profile remain unverified.

## Boundary and failure tests

Scripted regression tests cover empty retrieval, irrelevant and conflicting excerpts remaining distinct, missing wallet context, invalid arguments, embedding/collection failures, safe source sanitization, multi-tool SSE ordering, `call_id` association, persistence, and registry routing. The live workflows exercised a price quote, no-tool behavior, partial results (`search_knowledge` succeeded while `analyze_wallet` failed), and Analyzer provider failure. The separate market probe exercised a true second tool batch. A successful real-wallet Analyzer result and a wallet-dependent sequential path remain unverified.

The earlier public real-wallet test address was retried directly against the local Analyzer with a 30-second timeout and then a 180-second timeout. It first timed out and subsequently returned HTTP **502 `PROVIDER_ERROR`** almost immediately. The address is excluded from the report and result files. The local Analyzer service therefore blocked validation of wallet-specific financial claims and the natural “analyze wallet → extract mint → quote price” sequential path. This is a service availability finding, not an Agent success.

## Reproduction and regression

Run from `agent-service` with its configured environment. Live model calls and market lookups are **opt-in**; ordinary unit tests do not call them.

```bash
.venv/bin/python -m app.evaluation.rag --retrieval --real-selection \
  --output ../docs/evaluations/M6_4_results.json
.venv/bin/python -m app.evaluation.rag --real-workflows \
  --case-ids p02,m02,w01,w04,c01,t01,t04,u01 \
  --analyzer-timeout 5 \
  --output ../docs/evaluations/M6_4_workflows.json
.venv/bin/python -m app.evaluation.rag --sequential-market-probe \
  --output ../docs/evaluations/M6_4_sequential_probe.json
RUN_LIVE_RAG_EVAL=1 .venv/bin/pytest -q \
  tests/test_rag_evaluation.py::test_retrieval_metrics_use_existing_index
.venv/bin/pytest -q
```

The recorded JSON files are the evidence for this run; rerunning live commands will generate new response IDs, prices, latencies, and possibly different tool choices. The manual review must be redone against new answers. The evaluation-only Analyzer timeout does not alter application settings or the Agent workflow. The test runner validates existing index count rather than rebuilding the collection.

Recorded regression results: **88 passed, 3 skipped** for the full Python suite; the opt-in live retrieval/index check **passed (1/1)**. The default skips are live-index tests that require `RUN_LIVE_RAG_EVAL=1`. Python compilation of the evaluation module and test file passed.

## Known limitations and next improvements

1. Restore or diagnose the local Analyzer upstream dependency, then repeat wallet and wallet-dependent sequential tool cases with a real profile. The market probe does not substitute for wallet evidence.
2. Tighten the model instruction for general knowledge questions so wallet context does not prompt unnecessary wallet calls; rerun the versioned selection suite and compare exact tool-set accuracy.
3. Ask the model to cite specific structured source IDs or section names in RAG answers. Verify citation text against `knowledgeSources` after generation.
4. Improve category selection for methodology and project questions; test whether category choice changes retrieval relevance before changing retrieval infrastructure.
5. Expand human claim review beyond eight answers and add direct checks for missing financial evidence. The current 7.7% unsupported rate is not a population estimate.
6. Keep Top-1 miss analysis at document and section level. Consider query/category tuning first; reranking was intentionally excluded from M6.4.

No Agent execution loop, Tool Registry, LangGraph, Responses API, indexed documents, or embedding model was replaced.
