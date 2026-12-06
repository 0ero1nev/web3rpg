# Onchain Persona Agent Service

The wallet report + persistent streaming chat integration is documented in
[Wallet AI Chat v1](../docs/AI_CHAT_V1.md).

## Knowledge base ingestion (M6.1)

The independent RAG ingestion CLI uses the allowlisted Markdown manifest at
`../knowledge/sources.json`, Ollama BGE-M3 embeddings by default, and a local
Chroma collection under `agent-service/knowledge_index`. Ingestion does not modify
the Agent Responses loop; chat integration is described below. Configure
`KNOWLEDGE_DB_PATH`, `EMBEDDING_PROVIDER`, `EMBEDDING_MODEL`, and
`EMBEDDING_DIMENSION` in `.env`. For the default model, run `ollama pull bge-m3`.

```sh
cd agent-service
.venv/bin/python -m app.knowledge ingest
.venv/bin/python -m app.knowledge ingest --category persona
.venv/bin/python -m app.knowledge reindex --category project
.venv/bin/python -m app.knowledge stats
.venv/bin/python -m app.knowledge stats --category blockchain
.venv/bin/python -m app.knowledge prune          # dry run
.venv/bin/python -m app.knowledge prune --apply  # delete safe stale chunks
```

`ingest` skips unchanged documents and replaces changed documents after all new
embeddings are ready. `reindex` regenerates selected documents. `prune` only
deletes an old version of a still-allowlisted document if its current version
has already been indexed. If a document is removed from the manifest, `--apply`
deletes its orphaned chunks. Use a separate `KNOWLEDGE_DB_PATH` when changing
the embedding model or dimension. See [M6.1 architecture](../docs/M6_1_RAG_KNOWLEDGE_BASE.md).

## Read-only knowledge retrieval (M6.2)

`app.rag.retrieve.retrieve_knowledge(query, category=None, top_k=5,
min_score=None)` embeds only the query and searches the existing BGE-M3/Chroma
collection. The development CLI prints the full source, section, score, and
content for each hit:

```sh
cd agent-service
.venv/bin/python -m app.rag.retrieve \
  --query "Why is my realized PnL unavailable?" \
  --category trading-methodology --top-k 5
```

The score is `1 / (1 + squared_l2_distance)`: higher is closer, but it is not
a correctness probability. `min_score` can exclude weak hits; with no threshold,
the CLI shows nearest neighbors for inspection. The retriever validates the
stored model, dimension, and digest and never creates a missing collection.
M6.2 validated retrieval independently before Agent integration. See the
[M6.2 retrieval report](../docs/M6_2_RAG_RETRIEVAL_REPORT.md).

## Agent knowledge search (M6.3)

The existing Responses API agent now exposes `search_knowledge(query, category,
top_k)` through the central Tool Registry. In strict schemas the optional
`category` and `top_k` are represented by nullable required fields; `null`
means search all categories or use five hits. The backend validates the query,
category, and 1–20 result limit before execution. This tool embeds only the
question with the existing BGE-M3 model and reads the existing Chroma collection.
It never re-indexes documents in a chat request.

The Agent uses knowledge search for project rules and concepts, Analyzer tools
for observed wallet data, and price tools for live quotes. It can combine them
in one Responses turn or sequentially. Tool output carries chunk content,
source, section, category, document ID, chunk ID, and proximity score. Both
chat APIs expose server-verified `knowledgeSources`; streaming chat also saves
them with its SQLite conversation turn and displays them separately from the
model's answer. RAG failures produce safe tool errors and real `tool.failed`
SSE events. Scores are vector proximity, not factual confidence. See the
[M6.3 integration report](../docs/M6_3_RAG_AGENT_INTEGRATION.md).

Independent Python 3.12+ service that lets an LLM call the existing,
deterministic TypeScript wallet analyzer and live Solana market data tools. It does not
reimplement scoring or execute model-selected URLs. Java and PostgreSQL services
are not part of this repository.

## Architecture

```text
POST /api/v1/agent/chat
  -> FastAPI validation
  -> LangGraph validate_input
  -> OpenAI Responses model
  -> central tool registry (argument and session validation)
  -> wallet analyzer or fixed DEX Screener token-pairs endpoint
  -> one function_call_output per call
  -> Responses model again, as needed
  -> model explains actual evidence and limitations
```

The existing graph remains `START -> validate_input -> agent -> tools -> agent ->
generate_response -> END`; the tools branch is conditional. A Responses output may
contain multiple function calls, and the graph can loop for dependent calls.
Definitions are in `app/tools/definitions.py`, validation and dispatch are in
`app/tools/registry.py`, and implementations are in `wallet_tools.py` and
`market_data.py`. `AGENT_MAX_TOOL_CALLS`, `AGENT_MAX_GRAPH_STEPS`,
`TOOL_EXECUTION_TIMEOUT`, and `AGENT_REQUEST_TIMEOUT` bound work.

## Internal analyzer contract

```http
POST /api/internal/v1/analyze-wallet
Authorization: Bearer <ANALYZER_SERVICE_TOKEN>
Content-Type: application/json

{"walletAddress":"<Solana public key>","contractVersion":"v1"}
```

Success returns:

```json
{"contractVersion":"v1","profile":{"...":"existing WalletProfile"}}
```

Failure returns:

```json
{"contractVersion":"v1","error":{"code":"MACHINE_CODE","message":"Safe message"}}
```

The endpoint emits ordinary JSON, not browser NDJSON. It has no CORS-based
trust, sets `Cache-Control: no-store`, fails closed when its token is missing,
compares SHA-256 token digests with `timingSafeEqual`, and never logs credentials.
The profile is the real existing `WalletProfile`; fields that do not exist are
not invented.

## Agent chat contract

```http
POST /api/v1/agent/chat
Content-Type: application/json

{"walletAddress":"<Solana public key>","message":"Why was this wallet classified as Don Quixote?"}
```

Response fields are `requestId`, `sessionId`, `walletAddress`, `answer`, `analysisUsed`,
`toolCalls`, `toolsUsed`, optional `personaResult`, optional `dataQuality`, `limitations`,
and `metadata`. Partial history and incomplete historical/current price
coverage are surfaced in `limitations` and supplied to the model.

For this compatibility `/api/v1/agent/chat` route, omit `sessionId` on the
first turn and send the returned ID with the same `walletAddress` on follow-ups.
Its legacy in-process session store keeps the latest six successful exchanges
per session, with a 30-minute idle timeout and a 500-session cap. Restarts clear
these legacy sessions. The unified UI instead uses the separate SQLite-backed
`/api/v1/chat/sessions/*` endpoints; their sessions and messages survive Agent
restarts when `CHAT_DB_PATH` remains on persistent storage. The two session ID
types cannot be interchanged. Keep session IDs private.

Wallet analysis in Chat now submits a SQLite-backed job and returns a pending
`analysisJob` object when no completed result is cached. The chat request does
not wait for the long Analyzer HTTP call. Submit or explicitly retry a failed
job with `POST /api/v1/analysis/jobs` (`walletAddress`, `sessionId`, optional
`retry`); read its status with `GET /api/v1/analysis/jobs/{jobId}` and cancel
with `DELETE` using `walletAddress` and `sessionId` query parameters. These
routes require the same `x-chat-owner` token and wallet-bound session as Chat.
Once status is `completed`, a follow-up message can call the unchanged
`analyze_wallet` or `get_trading_profile` tool and receive the persisted profile.
The current UI does not poll the job endpoint automatically; users can ask
again after completion. `ANALYSIS_JOB_TIMEOUT`, `ANALYSIS_JOB_LEASE_SECONDS`,
and `ANALYSIS_JOB_RESULT_TTL` control execution, restart recovery, and refresh.
The default DB is `agent-service/data/chat.sqlite3`; production needs a
persistent volume and an upstream Analyzer route that permits the long HTTP
request. A returned job ID does not imply full wallet history or successful
analysis.

Trading-style and trading-performance questions can invoke `get_trading_profile`
with the bound wallet and period `30D`, `90D` or `ALL`. The response adds
`tradingProfile` when that Tool succeeds. The TypeScript analyzer computes
the metrics, evidence and data-quality notes on the same WalletProfile snapshot
used for Persona analysis. See the [trading field map](../docs/TRADING_PROFILE_FIELD_MAP.md).

## Tools and examples

All tools have strict JSON Schemas. `analyze_wallet` and `get_trading_profile`
keep their existing contracts and can only use the session wallet.
`analyze_wallet` also exposes up to 50 observed Solana token mint addresses in
`tokenAddresses`, derived from the returned wallet snapshot. This lets the model
select a token for a later price lookup without guessing an address.
`compare_wallets(wallet_address_a, wallet_address_b)` uses the analyzer for both
wallets; A must be the session wallet and B must appear explicitly in the current
user message. `get_token_info(token_address)` and
`get_token_price(token_address)` use the fixed [DEX Screener Solana token-pairs API](https://docs.dexscreener.com/api/reference).
The token must appear in the user message or the analyzed wallet's holdings.
The pair with the most reported USD liquidity is selected. Price is returned
only for a matching base token with a positive USD price; otherwise the tool
reports unavailable. The provider may not list every mint, and its price is a
current pair quote, not a historical execution price.

| User message | Expected tool selection |
| --- | --- |
| “Why is my wallet Caesar?” | `analyze_wallet` |
| “Compare my wallet with `<second wallet>`.” | `compare_wallets` |
| “What is `<token mint>`?” | `get_token_info` |
| “What is `<token mint>` worth now?” | `get_token_price` |
| “Identify `<token mint>` and give its current price.” | `get_token_info` + `get_token_price` in one model response, or sequentially |
| “Analyze my wallet, then price a token it holds.” | `analyze_wallet` followed by `get_token_price` |

For the last example, the model first receives the wallet analysis tool output,
chooses an address from its `tokenAddresses`, then sends a new
`get_token_price` function call. The backend returns the quote with that call's
`call_id`, after which the model writes the combined answer. A multi-call model
response instead receives one output for each distinct `call_id` before the
next model step.

Each call has a matching output in session history. `toolsUsed` records calls
in execution order; failed market lookups return safe errors without fabricated
prices. Sessions remain bound to one wallet and expire as described above.

## Explicit wallet research workflow (M3)

`POST /api/v1/agent/research` accepts the same `walletAddress`, `message`, and
optional `sessionId` fields as chat. It uses the existing wallet-bound session
store. This route runs a dedicated LangGraph workflow for a predictable research
task; `/chat` continues to use the Responses API tool-selection loop.

```mermaid
flowchart LR
  START --> validate_input --> analyze_wallet
  analyze_wallet -->|success| extract_tokens
  analyze_wallet -->|failure| aggregate_results
  extract_tokens -->|addresses found| query_prices
  extract_tokens -->|empty| aggregate_results
  query_prices --> aggregate_results --> generate_response --> END
```

The `WalletResearchState` in `app/graph/state.py` carries `session_id`,
`wallet_address`, `user_query`, `wallet_analysis`, `token_addresses`,
`token_prices`, `execution_status`, `errors`, and `final_answer`, plus call and
step counters and the validated analyzer snapshot. Nodes in
`app/graph/wallet_research.py` invoke `analyze_wallet` and `get_token_price`
through the M2 registry. The extraction node selects at most three mint
addresses actually observed in the wallet snapshot. Price lookups run in
sequence; a failed lookup produces a partial result without discarding the
wallet analysis. If analysis fails, the graph skips prices and explains the
failure. Empty token lists skip the price node. The route enforces the existing
request timeout, graph step limit, tool call limit, per-tool timeout, and wallet
session isolation.

Example request:

```http
POST /api/v1/agent/research
Content-Type: application/json

{"walletAddress":"<Solana wallet>","message":"Analyze this wallet and check its token prices."}
```

Example response shape (values come from live tools; unavailable prices have no
`priceUsd`):

```json
{
  "sessionId": "<server-issued UUID>",
  "walletAddress": "<Solana wallet>",
  "userQuery": "Analyze this wallet and check its token prices.",
  "walletAnalysis": {"walletAddress": "<Solana wallet>", "tokenAddresses": ["<mint>"]},
  "tokenAddresses": ["<mint>"],
  "tokenPrices": {"<mint>": {"available": false, "reason": "NO_LIVE_USD_PRICE"}},
  "executionStatus": "PARTIAL",
  "errors": [{"code": "NO_LIVE_USD_PRICE", "tokenAddress": "<mint>"}],
  "finalAnswer": "<generated summary>",
  "toolCalls": 2,
  "toolsUsed": ["analyze_wallet", "get_token_price"]
}
```

## Local setup

```bash
cd agent-service
python3.12 -m venv .venv
.venv/bin/python -m pip install -e '.[test]'
cp .env.example .env
```

Generate a strong random secret and configure the same value as
`ANALYZER_SERVICE_TOKEN` in the TypeScript service and this service. Configure
the existing analyzer provider keys, plus the key for the selected model provider here. Never commit
`.env` files.

Start the existing application normally, then:

```bash
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Choose the model with `AI_PROVIDER`. For DeepSeek, set `AI_PROVIDER=deepseek`
and configure `DEEPSEEK_API_KEY`, `DEEPSEEK_BASE_URL`, and `DEEPSEEK_MODEL`
in the Agent's ignored `.env`. To switch back, set `AI_PROVIDER=openai` and
configure `OPENAI_API_KEY` and `OPENAI_MODEL`.

Health endpoints are `GET /health` and `GET /ready`.

## Tests

Python tests mock the analyzer transport and model and need no blockchain call:

```bash
.venv/bin/pytest
```

From the TypeScript project root:

```bash
npm run test:analyzer-routes
npm run build
```

## Deployment and authentication

Set `ANALYZER_SERVICE_TOKEN` through the Sites hosted runtime secret mechanism,
not source, `.openai/hosting.json`, logs, or client code. A private hosted Site
may additionally require its platform service-access credential in
`OAI-Sites-Authorization`; set it only as `ANALYZER_SITES_AUTH_TOKEN` in the
Agent. Platform access does not replace the dedicated analyzer Bearer token.

Use HTTPS and network restrictions where available. The analyzer host and path
are configuration constants; neither the user nor model can select an URL.
The service explains analysis, never performs trades, and never emits trading
signals or guaranteed-return claims.
