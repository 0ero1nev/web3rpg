# M6.4.1 — Real Wallet Validation & Tool Selection Optimization

Run date: 2026-12-04 (Asia/Shanghai). This is a follow-up to [M6.4](M6_4_RAG_EVALUATION_REPORT.md). The original [M6.4 machine results](evaluations/M6_4_results.json) are unchanged. No embedding was regenerated; the existing Chroma collection remained at **79 chunks**.

## 1. Analyzer 502 and timeout diagnosis

The real request path is `Agent AnalyzerClient → http://127.0.0.1:5173/api/internal/v1/analyze-wallet → buildWalletProfile → Helius history/enrichment → pricing/ledger/Persona`. Authentication tokens in the two local configurations matched. A direct Helius history request returned HTTP 200, and a direct call to `fetchHeliusWalletData` with 100 transactions succeeded. The internal route accepts the same contract and returns the correct schema on success; Python parsed the returned `WalletProfile`.

Two different failure observations must remain separate:

1. **Confirmed timeout root cause for the full wallet run:** default history cap was 10,000 transactions. The public test wallet's complete 10,000-transaction Analyzer run took **588 seconds** (8,691 qualifying Swap events, history incomplete). Agent's default Analyzer HTTP timeout was **120 seconds**, tool execution timeout **125 seconds**, and request limit **150 seconds**. A synchronous full analysis cannot complete within those limits. Increasing retries would repeat the same expensive work, so no retry count was raised.
2. **Earlier HTTP 502 `PROVIDER_ERROR`: precise upstream trigger unknown.** The original route mapped a `WalletAnalysisError` or unexpected exception to a safe `PROVIDER_ERROR` response without logging a classified cause. An observed 502 occurred after about 15 seconds, while a later direct full Analyzer call succeeded. Helius connectivity, service URL, and bearer token were valid in the subsequent tests; those facts do not reconstruct the earlier provider failure. Claiming a specific Helius status, quota failure, or parsing exception for that historical 502 would be unsupported. The route now logs an allowlisted failure category (`HELIUS_HTTP_<status>`, connection/timeout, missing key, invalid JSON, or other) without credentials or wallet addresses, so a future 502 can be diagnosed.

The local vinext route runtime also **ignored history-cap variables supplied only on the `npm run dev` shell command**. It reported the default limits and still timed out at 125 seconds. Putting `ANALYSIS_HISTORY_MAX_TRANSACTIONS=100` and `ANALYSIS_HISTORY_MAX_PAGES=1` in the local ignored `.env.local` and restarting the service made the HTTP Analyzer succeed. This was a local evaluation setting; it was removed after the run. It is not a fix for production full-history latency, and the 100-transaction profile is explicitly partial.

## 2. Real wallet execution

The previously supplied public Solana wallet was used and redacted as `<real-public-evaluation-wallet>` in saved artifacts. The final [SSE/session trace](evaluations/M6_4_1_real_wallet_guarded.json) records:

| Check | Observed result |
| --- | --- |
| Internal Analyzer HTTP | 200, v1 profile parsed |
| Analyzed transactions | 100 of a truncated history window |
| Persona | Caesar, match 74, Persona confidence 86 |
| Data quality | `historyComplete=false`, overall confidence LOW, `pricingCoverage=0.6667` |
| Real Agent tools | `analyze_wallet`, `search_knowledge` |
| SSE order | message.started → both tool started/completed pairs → message.completed |
| `call_id` mapping | Both calls had matching outputs |
| Knowledge sources | Five real Chroma chunk IDs; persisted source list matched the SSE completion |
| SQLite session | Two messages restored; reopening the store retained messages, both tool outputs, and source metadata |

The model combined the actual Caesar classification with project Persona rules and disclosed incomplete history. Strict 30D, 90D, and ALL `gross_realized_pnl` metrics from a separate direct Analyzer profile inspection were **unavailable with zero verified samples**, so no strict realized-PnL amount can be reported. A deterministic answer guard now removes legacy dollar PnL claims when the strict ALL metric is unavailable. It also blocks the observed error of treating a `66/66` valued-Swap ratio or a `51%` concentration value as the *buy price coverage* percentage. The last recorded answer contained no legacy dollar realized-PnL amount, and it labeled the buy-coverage percentage as unverified.

**Answer quality is still partial.** The real model's wording varied across retries, sometimes left a “knowledge rule” heading without the rule text, and sometimes attached a threshold to the wrong metric. The output guard is narrow and does not establish general claim-level correctness. The tool execution, SSE, and persistence checks passed; the stricter “every factual sentence is grounded” criterion has **not** been marked passed. The 100-transaction window also cannot support a full-wallet Persona conclusion; the reported Caesar label is the Analyzer result *for that truncated window only*.

## 3. All 13 baseline tool-selection failures

Full per-case question, expected tools and arguments, actual tools and arguments, `call_id`, failure category, inferred root cause, and recommended fix are in [selection failure evidence](evaluations/M6_4_1_selection_failures.json). Root-cause labels are inferences from recorded calls, not access to the model's private reasoning. The first-decision run did **not** execute tools, so final-answer correctness is not attributed to these 13 records.

| Case | Failure | Specific observation |
| --- | --- | --- |
| `p01` | Unnecessary wallet call | Generic Sisyphus eligibility also called `analyze_wallet`. |
| `p02` | Unnecessary wallet call | Newton versus Midas definitions also called `analyze_wallet`. |
| `p03` | Unnecessary wallet call | Generic Icarus evidence criteria also called `analyze_wallet`. |
| `p04` | Unnecessary wallet call | Generic Caesar eligibility also called `analyze_wallet`. |
| `m03` | Unnecessary wallet call | General priced-Swap/PnL explanation also requested 30D profile. |
| `m04` | Unnecessary wallet call | General trading-frequency method also requested 30D profile. |
| `m06` | Unnecessary wallet call | General drawdown explanation also requested 30D profile. |
| `d03` | Unnecessary wallet call | Project's historical FIFO diagnosis was treated as a live-wallet question. |
| `w02` | Unnecessary RAG call | Actual wallet Persona rationale also requested a generic definition. |
| `w05` | Unnecessary wallet call | Profile strengths and weaknesses also called `analyze_wallet`. |
| `c03` | Wrong wallet tool and category | Observed numeric concentration used `analyze_wallet` and Persona category instead of profile and methodology. |
| `c04` | Unnecessary wallet call | Sisyphus rule plus actual eligibility also called numeric profile. |
| `t02` | Unnecessary market call | Explicit mint price also called `get_token_info`. |

There were **13 cases with extra calls**, one of which (`c03`) also missed the required profile tool. No baseline case failed registry argument validation, but eight had a category/intent mismatch under the benchmark's strict rubric.

## 4. Agent changes

The Responses API, LangGraph topology, Tool Registry, BGE-M3, and Chroma collection were preserved. The changes are confined to:

- [`openai_client.py`](../agent-service/app/clients/openai_client.py): instructions say the always-present wallet address is passive context; general definitions use RAG alone; actual Persona evidence uses Analyzer; numeric wallet metrics use trading profile; explicit mint price uses the price tool alone. It also warns against equating valued swaps with priced-buy coverage or legacy PnL with strict FIFO performance.
- [`definitions.py`](../agent-service/app/tools/definitions.py): tool descriptions clarify those boundaries without hardcoding evaluation questions.
- [`workflow.py`](../agent-service/app/graph/workflow.py): narrow post-answer checks remove unsupported legacy dollar realized-PnL claims and misidentified priced-buy coverage claims when the Analyzer snapshot lacks supporting strict evidence. This addresses observed real-model errors but is not a general-purpose factual verifier.
- [`route.ts`](../app/api/internal/v1/analyze-wallet/route.ts): safe categorized server logging for future provider failures; response codes and authentication behavior remain unchanged.
- [`real_wallet.py`](../agent-service/app/evaluation/real_wallet.py): opt-in real wallet, real model, SSE, and SQLite recovery runner; no real model call runs in ordinary unit tests. Saved output redacts the public evaluation wallet and omits credentials.

## 5. Before/after re-evaluation

The **same versioned 40-question dataset** and existing index were used. Baseline and final are real `deepseek-flash` Responses API first decisions, not scripted choices. [Final selection trace](evaluations/M6_4_1_final_selection.json) and [intermediate trace with retrieval rerun](evaluations/M6_4_1_results.json) preserve both observations. The intermediate 38/40 and final 36/40 show stochastic variation; report the final code's run as 36/40.

| Measure | M6.4 baseline | M6.4.1 final |
| --- | ---: | ---: |
| Exact first-decision tool set | 27/40 = **67.5%** | 36/40 = **90.0%** |
| Registry-valid argument sets | 40/40 = **100%** | 40/40 = **100%** |
| Category/period/mint intent alignment | 32/40 = **80.0%** | 38/40 = **95.0%** |
| Cases with unnecessary tool calls | 13/40 = **32.5%** | 4/40 = **10.0%** |
| Selection-only task proxy: exact set plus aligned args | 22/40 = **55.0%** | 34/40 = **85.0%** |
| BGE-M3/Chroma Hit Rate@5 | **96.3%** | **96.3%** |
| Indexed chunks | **79** | **79** |
| Provider tokens for first decisions | 62,145 | 85,771 |

The four final tool-set misses were `p04` (only wallet analysis, missed RAG), `m03` (extra profile), `d03` (only profile, missed RAG), and `w02` (extra RAG). Longer instructions increased token use by about 38%; this is a measured cost. Tool choice varies across model runs, so the single-run gain should be reconfirmed before claiming a stable production rate.

On the same [eight full-workflow cases](evaluations/M6_4_1_workflows.json), **8/8** completed the graph, all call IDs mapped, and the backend's structured RAG sources matched retrieved chunks. An explicit task-completion review gives **5/8 baseline versus 7/8 after**: baseline `w01`, `w04`, and `c01` lacked usable Analyzer output; after, `w04` returned unavailable metrics and `c01` correctly rejected the user's Don Quixote premise, while `w01` still failed. The Analyzer environment changed between these runs, so this difference is **not** attributable solely to instruction optimization. It is also not the 40-case task success rate; that suite only tested first decisions.

Manual [answer review](evaluations/M6_4_1_answer_review.json) found 22 of 24 selected material claims supported after (91.7%) versus 24 of 26 baseline (92.3%). The remaining unsupported claims identified the evaluation address as a system program without tool evidence and named Wrapped SOL from a price response that did not contain token identity. These small, manually selected denominators are not population groundedness estimates. Backend RAG source integrity remained **3/3**, while inline document/section attribution remained **0/3**; structured sources are exposed separately but the answer text does not name them.

## 6. Tests and limitations

New scripted regressions cover safe Analyzer failure logging, SSE parsing/redaction, and the two observed numeric evidence mix-ups. Final checks: **Python 92 passed, 3 skipped**; **frontend Node 186 passed**; `npx tsc --noEmit`, ESLint on changed TypeScript files, `git diff --check`, and production build passed. Live model and market calls remain opt-in. The Analyzer evaluation used a truncated 100-transaction window solely to exercise the HTTP workflow within existing timeouts; full 10,000-transaction analysis remains too slow for a single synchronous Agent request. This phase did not redesign that execution model.

Remaining work: diagnose the next categorized 502 from service logs if it recurs; make full-history analysis asynchronous or reuse a completed persisted profile before claiming full-wallet validation; improve inline citation behavior; and audit a larger sample of real wallet answer claims. None of these was silently marked complete here.
