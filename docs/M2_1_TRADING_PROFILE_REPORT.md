# M2.1 Trading Profile development report

The TypeScript analyzer now derives Trading Profile from the reconstruction and pricing it already performs. The result page and post-reveal screen render the same snapshot. Python can retrieve a selected period through `get_trading_profile` and return the structured profile alongside an evidence-based summary. The data is available as `WalletProfile.tradingProfiles` through the existing public JSON, progress stream and protected v1 response.

## Metric coverage

The [field map](TRADING_PROFILE_FIELD_MAP.md) documents the formulas, data sources, sample rules and style thresholds. Each metric carries its own period, availability, sample size, eligible and measured counts and limitations.

- Implemented on eligible observations: win rate, profit factor, average win, average loss, realized payoff ratio, mean completed-position holding time, trading frequency, average opening-episode acquisition outlay, buy-side token concentration and gross realized PnL.
- Fee-net realized PnL remains unavailable. The normalized analyzer provides network fees in SOL without sufficient wallet payer attribution and historical USD amounts for netting. Gross figures therefore carry partial status and may already reflect costs embedded in execution amounts.
- Portfolio maximum drawdown remains unavailable. The analyzer's per-position peaks lack a cash-flow-adjusted portfolio equity series.
- Trading periods are 30D, 90D and all observed. The current provider history cap is 1,000 transactions. The window end is the analysis snapshot timestamp and the client switches periods locally. The quality record distinguishes missing dated transactions, capped wallet history and swap pricing coverage.
- Capped history can support a rolling-window activity measure when it starts before the cutoff. Realized financial outcomes and position lifecycle measures require complete dated wallet history and a trusted mint ledger. Open marks remain outside realized results.
- A measured zero and a missing value have distinct representations. A wallet with transfers and zero qualifying swaps can have zero measured frequency. A wallet with no provider history still follows the existing analyzer's `NO_HISTORY` path.

## Agent and UI

The agent registers both native OpenAI functions. The workflow validates the exact wallet, allowed period and absence of extra arguments before accessing the analyzer. It reuses one snapshot for both tools within a turn. Tool output and the API's structured profile preserve the deterministic evidence and quality notes. The trading answer is assembled from those fields, so invented values in model prose cannot enter the response. Persona-only answers retain the existing model path.

The responsive UI displays trading style, performance metrics, trading behavior, strengths, weaknesses and quality under the Persona result. Both page entries reuse the analysis response or its browser cache. Older cached cards still render and show a trading-profile empty state.

## Verification and remaining work

- All 123 TypeScript and 20 Python tests passed. The suites cover gross PnL, break-even and zero-loss cases, missing prices, incomplete and zero trading history, period selection, rule evidence, schema rejection, Tool round-trip and wallet isolation.
- An offline replay of the repository's October 5 parser audit swap captures produced 12 TypeScript period profiles across four capped wallet samples. Python accepted all 12 payloads. These captures contain selected swap records rather than a complete history and historical USD valuations, so they verify the data contract and missing-data handling.
- Chrome rendered the hydrated production component at 360 px and 1,280 px without horizontal overflow. Selecting 90D changed the visible range. The preview used a deterministic local fixture.
- The production build and TypeScript type check passed. Live provider and OpenAI runs were outside this verification. The restored workspace lacks a local Helius credential and the last known OpenAI integration run was blocked by depleted credit.
- The checkout was restored from GitHub commit `f9dcb52`. Phase 2 work that remained in the older local worktree is absent from that revision. This feature integrates with the Agent present in the restored checkout.
- Strategy Diagnosis, Strategy Optimization, Backtesting, Market Research and Multi-Agent work remain outside this milestone.
