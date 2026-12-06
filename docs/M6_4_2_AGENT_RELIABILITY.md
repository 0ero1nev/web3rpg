# M6.4.2 — Agent reliability and long-running analysis

Run date: 2026-12-05 (Asia/Shanghai). This stage retains the Responses API, LangGraph, the existing Tool Registry contracts, BGE-M3, the Chroma index, and the versioned 40-question dataset. The prior [M6.4.1 report](M6_4_1_REAL_WALLET_VALIDATION.md) remains the baseline.

## 1. Execution audit and decision

The Chat path was `FastAPI request → LangGraph tools node → AnalyzerClient → synchronous Next internal route → buildWalletProfile`. The known 10,000-transaction run took about **588 seconds**; the Agent's Analyzer timeout was **120 seconds**, the tool limit **125 seconds**, and the Chat request limit **150 seconds**. A successful Helius fetch or a cached wallet does not make an uncached full run fit this path. The previous HTTP 502's exact upstream trigger remains unknown; M6.4.1 added categorized safe logging, but no contemporaneous log exists for that historical failure.

Before this change, SQLite persisted chat sessions and messages, and the Helius history layer could persist a pagination checkpoint. It did **not** persist the final `WalletProfile` as a job. Next kept successful analysis and in-flight coalescing in process memory. SSE already emitted real tool starts, finishes and errors, but a long synchronous tool prevented a timely `message.completed` event. Cancellation of a Chat request did not establish a durable Analyzer status.

The smallest safe change was a SQLite job table in the same configured Chat DB. All uncached wallet analyses enter this path because the Agent has no reliable, cheap preflight for transaction count or provider latency. A completed job returns its persisted result to the existing tool immediately. No Celery, Redis, new database, graph rewrite, or new model tool was added.

## 2. Job lifecycle and API

`analysis_jobs` stores one current job per wallet: `jobId`, wallet, status, attempts, timestamps, lease, result JSON, and a safe error code. The states are `pending → running → completed | failed | cancelled`. A failed or cancelled job is retried **only** on an explicit `retry: true` submission. A completed result is reused for 600 seconds by default, then a new submission refreshes it. Atomic SQLite claims serialize expensive Analyzer execution across worker processes sharing this DB; attempt numbers fence off late writes from an expired lease. A heartbeat renews the 30-second lease. On Agent restart, pending work resumes and an expired running lease can be reclaimed. The worker's full analysis limit is 900 seconds, independently of the 120-second legacy Analyzer client setting.

The existing `analyze_wallet` and `get_trading_profile` output schemas are unchanged on success. When analysis is pending, their actual tool call produces a `call_id`-matched status result and Chat returns promptly with `analysisJob: {jobId,status}`. The SSE `tool.completed` event means the **submission** completed; its summary says the analysis is still pending. The final Chat answer directs the user to check the job. A later message obtains the stored profile and can summarize it. The UI currently does not poll automatically or send that follow-up message.

| Route | Input and authorization | Result |
| --- | --- | --- |
| `POST /api/v1/analysis/jobs` | JSON `walletAddress`, `sessionId`, optional `retry`; existing `x-chat-owner` and wallet-bound session | Idempotent job status |
| `GET /api/v1/analysis/jobs/{jobId}` | Query `walletAddress`, `sessionId`; same owner/session | Current status, timestamps, attempts, safe error code |
| `DELETE /api/v1/analysis/jobs/{jobId}` | Same query and authorization | Cancelled status when pending/running |

The status API never returns the full profile. The persisted profile is read by the existing wallet tools after completion. A job is keyed by public wallet address and can be reused across authorized sessions for that address; session ownership is still checked for every status request. SQLite and the final result survive an Agent process restart only while `CHAT_DB_PATH` is on persistent writable storage.

The worker cancels its own HTTP task on a local cancel or shutdown. The Next internal Analyzer route does not yet propagate that cancellation through every provider step, so already-started upstream work may continue. A crash after lease expiry can also lead to repeated upstream computation; the attempt fence prevents an old result from overwriting the active attempt, but cannot guarantee exactly-once provider execution. Provider-side request limits and deployment timeouts must permit a roughly 588-second HTTP request before claiming full-history completion. No 10,000-transaction job was run in this stage.

## 3. Runtime evidence schema

`app/evidence/metrics.py` defines an internal evidence record with `origin=analyzer_runtime`, exact Analyzer field path, value or null, unit, sample count, status, reason, and methodology. RAG chunks remain separate `knowledgeSources`; they explain methods but never supply live wallet values. The registry's published `analyze_wallet` and `get_trading_profile` tool outputs remain unchanged. This mapping is used by deterministic answer checks and tests.

| Name | Actual source and meaning | Availability rule |
| --- | --- | --- |
| Buy Concentration | `personaRanking.dimensions.CONCENTRATION.value / 100`: HHI, the sum of squared shares of **priced buy USD** across tokens. This is a Persona behavior score. | Null if the dimension or priced sample is absent; history may make the observation partial. |
| Buy Valuation Coverage | `personaRanking.dimensions.CONCENTRATION.confidence / 100`: priced buy legs / all buy legs, as calculated by the existing behavior feature and score functions. | Null if the dimension or priced sample is absent. It is not `valuationSummary.valuedSwapCount / qualifyingSwapCount` and not `dataQuality.pricingCoverage`. |
| Gross Realized PnL | `tradingProfiles.ALL.metrics.grossRealizedPnl`: sum of verified sell USD proceeds less FIFO buy-lot costs, before fees. | Trust the metric's `availability`; null means no amount may be quoted. |
| Cost Basis Coverage | `tradingProfiles.ALL.dataQuality.costDiagnostics.costCoverage`: verified sell legs / observed sell legs. | Null if there are no sell legs or diagnostics; incomplete history remains partial. |
| Trading Frequency | `tradingProfiles.ALL.metrics.tradingFrequency`: dated qualifying swaps / actual observed days to the snapshot cutoff. | Trust `availability`, period, sample count and reason; incomplete history can yield a partial observed rate. |
| Token Concentration | `tradingProfiles.ALL.metrics.tokenConcentration`: largest priced non-quote token buy USD total / all priced non-quote token buy USD. | Trust the metric's `availability`; it is neither holdings concentration nor sell volume nor the Persona HHI. |

The behavior score's `confidence` field is specifically assigned from priced-buy coverage in `behaviorScores.ts`; it should not be generalized to other Persona dimensions. If a cached/older Analyzer response omits any path, the evidence mapper emits null rather than zero or a substitute ratio.

## 4. Grounded answer safeguards

The prompt now distinguishes the three buy concentration/coverage concepts and requires explicit Analyzer fields for wallet numbers. Backend checks provide a second boundary: a dollar realized-PnL claim is removed when the strict FIFO metric is unavailable or the amount differs from that metric; a buy-coverage percentage inferred from Swap coverage or concentration is removed; a passive session address is not called a system/program account without wallet evidence. Verified knowledge source IDs and `call_id` associations continue to come from the executed tools. These checks address observed failure shapes and are **not** a general claim-level verifier.

## 5. Evaluation

The original 40-case dataset and 79-chunk Chroma collection were retained. The [M6.4.1 final selection trace](evaluations/M6_4_1_final_selection.json) is the before result. The [M6.4.2 selection trace](evaluations/M6_4_2_selection_final.json) records the final real-model rerun; [an earlier M6.4.2 attempt](evaluations/M6_4_2_selection.json) is preserved because one model request failed while another evaluation was running. Tool selection is **first Responses decision only**; those 40 requests do not execute tools or establish task success. Results can vary between runs.

The [two live knowledge workflows](evaluations/M6_4_2_knowledge_workflows.json) executed real `search_knowledge` calls and model follow-ups for Sisyphus eligibility and Win Rate methodology. Both completed, with valid `call_id` links and retrieved source IDs. The output guard removed an unsupported claim that the passive evaluation address was a system address. These two workflows do not exercise the new long-running job. Scripted tests exercise job submission, 900-second-limit behavior using a short test timeout, completion, failure, duplicate submission, restart recovery, lease fencing, transient SQLite claim recovery, SSE `call_id` preservation, semantic metric separation, missing evidence, and partial history. No ordinary unit test calls a real model or regenerates embeddings.

| Measure | M6.4.1 before | M6.4.2 final |
| --- | ---: | ---: |
| Real-model exact tool set | 36/40 (90%) | 38/40 (95%) |
| Argument validity | 40/40 (100%) | 39/40 (97.5%) |
| Argument intent alignment | 38/40 (95%) | 37/40 (92.5%) |
| Retrieval Hit Rate@5 | 96.3% | 96.3% (rerun, unchanged index) |
| Full-wallet 10,000-transaction task success | Not established | Not tested |
| Real-wallet answer groundedness | Partial, sampled review | Not remeasured for a full-wallet answer |

The two exact-set misses were `p04` (a generic Caesar eligibility question also called `analyze_wallet`) and `d03` (a historical FIFO diagnosis also called `analyze_wallet`). These are unnecessary wallet calls, not evidence that an Analyzer result was used. `d02` sent the literal string `"null"` for a JSON-null category and failed argument validation. `s02` and `d03` also chose a category inconsistent with the dataset's expected source category. These observations remain visible in the final trace; no question-specific routing was hardcoded. The prior and new scores are stochastic single runs, so a five-point gain is an observation, not proof of a stable improvement. The earlier concurrent run completed 39/40 model requests and is not used as the final denominator.

## 6. Verification and limits

The regression suite completed **107 Python passed, 3 skipped** and **186 frontend passed**; `npx tsc --noEmit`, ESLint on the changed TypeScript files, `git diff --check`, and the production build passed. The job and semantic-evidence tests use explicit fixtures; they prove state transitions and answer guards, not provider throughput at 10,000 transactions. A production deployment still needs a persistent volume for `CHAT_DB_PATH`, enough memory for the existing Analyzer workload, and an upstream request lifetime long enough for its synchronous route. This stage does not persist individual normalization/ledger steps, automatically poll job status in the browser, or prove exactly-once upstream execution after a process crash. The earlier HTTP 502 trigger remains unknown.

Primary files: `agent-service/app/core/analysis_jobs.py`, `app/api/routes/analysis_jobs.py`, `app/evidence/metrics.py`, `app/graph/workflow.py`, `app/main.py`, `tests/test_analysis_jobs.py`, and `tests/test_metric_evidence.py`. Configuration and usage are in `agent-service/.env.example` and `agent-service/README.md`.
