# Onchain Persona

**Solana wallet analysis, trading behavior evidence, and AI conversations in a collectible card experience.**

Enter a public wallet address to inspect observed swaps, FIFO cost-basis coverage, trading metrics, and one of eight Persona classifications. The chat assistant can explain the report, retrieve project methodology, and request live token prices. Every unavailable metric stays unavailable when history, pricing, or cost evidence is missing.

| What you can see | How it works |
| --- | --- |
| Persona card and wallet report | Helius transaction history → TypeScript normalization, FIFO ledger, 13 trading metrics, and deterministic Persona scoring |
| Wallet-bound AI chat | FastAPI + LangGraph + Responses API function calls through a validated Tool Registry |
| Methodology answers | BGE-M3 embeddings + persistent Chroma retrieval with source metadata |
| Live token quotes | DEX Screener Solana token-pairs API; no mock market prices |
| Data quality | Available / partial / unavailable metric states, sample counts, reasons, and methods |

**Stack:** React, TypeScript, Vinext, Python 3.12+, FastAPI, LangGraph, SQLite, BGE-M3, Chroma, Helius, and DEX Screener. The application does not execute trades. There is no Spring Boot or PostgreSQL service in this repository.

<img src="docs/screenshots/m5_4/mobile-390-report.png" alt="Onchain Persona mobile wallet report and Persona card" width="310" />

*Browser QA capture of the mobile report. It illustrates the UI and partial-history notice; it is not proof of a complete wallet analysis or a live demo.*

## How the Agent works

```mermaid
flowchart LR
    User["Wallet owner / visitor"] --> UI["React + TypeScript UI"]
    UI --> PublicAPI["Vinext wallet analysis API"]
    PublicAPI --> Analyzer["Deterministic TypeScript Analyzer"]
    Analyzer --> Helius["Helius history"]
    Analyzer --> Ledger["Normalized events + FIFO ledger"]
    Ledger --> Metrics["Trading metrics + Persona"]
    UI --> ChatProxy["Same-origin chat proxy"]
    ChatProxy --> Agent["FastAPI + LangGraph"]
    Agent --> Model["Responses API model"]
    Agent --> Registry["Validated Tool Registry"]
    Registry --> PublicAPI
    Registry --> Dex["DEX Screener prices"]
    Registry --> Chroma["Chroma knowledge index"]
    Agent --> SQLite["SQLite sessions + analysis jobs"]
    Ingest["Markdown ingestion"] --> Embed["BGE-M3 via Ollama"]
    Embed --> Chroma
```

The model chooses tools, but backend validation checks arguments, wallet authorization, tool limits, and timeouts. Tool outputs are matched to `call_id` and returned to the model before it writes a final answer. Long wallet analyses use a persisted job and a later follow-up; the chat request does not wait for a several-minute Analyzer run. RAG documents explain concepts, while wallet numbers come from runtime Analyzer evidence.

## Quick start

**Requirements:** Node.js 22.13+, Python 3.12+, a Helius API key, an OpenAI or DeepSeek model key, and Ollama with BGE-M3 for knowledge search. The current local setup uses two terminals plus a running Ollama service.

```bash
npm ci
python3.12 -m venv agent-service/.venv
agent-service/.venv/bin/python -m pip install -e './agent-service[test]'
cp .env.example .env.local
cp agent-service/.env.example agent-service/.env
```

Configure the ignored files:

- Root `.env.local`: set `HELIUS_API_KEY`, `AGENT_API_BASE_URL=http://127.0.0.1:8000`, and a strong `ANALYZER_SERVICE_TOKEN`.
- `agent-service/.env`: set the **same** `ANALYZER_SERVICE_TOKEN`, `ANALYZER_BASE_URL=http://127.0.0.1:5173`, and `AI_PROVIDER` plus its matching model API key. The example selects DeepSeek; set `AI_PROVIDER=openai` to use OpenAI.
- Keep `CHAT_DB_PATH` on writable persistent storage if conversations and analysis jobs must survive a service restart.

For RAG, start Ollama (`ollama serve` in another terminal if needed), then pull and ingest the real documents. Ingestion is separate from chat and does not embed wallet transaction records.

```bash
ollama pull bge-m3
cd agent-service
.venv/bin/python -m app.knowledge ingest
.venv/bin/python -m app.knowledge stats
```

Start the app and Agent in separate terminals:

```bash
npm run dev
```

```bash
cd agent-service
.venv/bin/uvicorn app.main:app --host 127.0.0.1 --port 8000
```

Open `http://127.0.0.1:5173`. The Agent health endpoints are `/health` and `/ready`. No public hosted demo is claimed here. The full Agent setup, environment variables, and API contracts are in [agent-service/README.md](agent-service/README.md).

## Tests

```bash
npm run test:analyzer-routes
npx tsc --noEmit
npm run build
cd agent-service
.venv/bin/pytest -q
```

The [release-readiness report](docs/M5_4_RELEASE_READINESS.md) contains browser and mobile QA evidence. Detailed implementation notes cover [history and FIFO accounting](docs/M3_HISTORY_FIFO.md), [inventory provenance](docs/M4_2_INVENTORY_PROVENANCE.md), [chat architecture](docs/M5_2_UNIFIED_CHAT_REPORT.md), [RAG evaluation](docs/M6_4_RAG_EVALUATION_REPORT.md), and [long-running Agent reliability](docs/M6_4_2_AGENT_RELIABILITY.md).

## Project structure

| Path | Responsibility |
| --- | --- |
| `app/`, `components/` | Wallet experience, Persona cards, split report and chat UI |
| `lib/analysis/`, `lib/persona/` | Transaction interpretation, FIFO, metrics, deterministic scoring |
| `agent-service/app/` | FastAPI routes, LangGraph workflow, Tool Registry, jobs, RAG |
| `knowledge/` | Curated Markdown sources and explicit ingestion manifest |
| `docs/` | Architecture audits, validation reports, QA screenshots |
| `build/` | **Required Vinext/Vite source plugins**, not generated output |

The normal install uses npm and `package-lock.json`. An optional managed Linux helper still uses pinned pnpm, so its lockfile remains until that path is retired. The local pnpm store and TypeScript incremental cache are generated artifacts and are ignored by Git. Original Vinext runtime guidance is preserved in [platform notes](docs/PLATFORM_RUNTIME.md).

## Data boundaries

A 10,000-transaction history window can still be truncated. FIFO cost basis is never filled with zero for unknown inventory, and missing fees do not become fee-net profit. The report labels observation limits, pricing gaps, and unavailable metrics. Current-price quotes and historical execution prices are separate data sources. See the [metric field map](docs/TRADING_PROFILE_FIELD_MAP.md) for formulas and dependencies.
