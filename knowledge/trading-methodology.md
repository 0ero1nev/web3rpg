# Onchain Persona trading metric methodology

Source of truth: `lib/analysis/tradingProfile.ts` (`METHODS` and implementation), `lib/analysis/fifoCostLedger.ts`, `docs/TRADING_PROFILE_FIELD_MAP.md`. Metrics use explicit `available`, `partial`, or `unavailable` status, evidence counts, reasons, and methodology. Partial history must not be presented as complete-wallet performance.

## Win Rate, Profit Factor, Average Win, Average Loss, Risk/Reward

Win Rate = verified FIFO sell legs with gross realized PnL above zero / verified FIFO sell legs; breakeven legs remain in the denominator. Profit Factor = gross positive realized PnL sum / absolute gross negative realized PnL sum. Average Win = gross positive PnL sum / count of winning verified sell legs. Average Loss = absolute gross negative PnL sum / count of losing verified sell legs. Risk/Reward = Average Win / Average Loss; this is an observed realized-PnL ratio, not a planned trade risk ratio. These require verified sell proceeds and cost basis; undefined denominators remain unavailable.

## Maximum Drawdown

Maximum Drawdown requires a historical wallet equity curve adjusted for cash flows. It is the largest peak-to-subsequent-trough decline in that curve. Swap count, FIFO PnL, or a few token prices cannot substitute for that curve. The metric remains unavailable when the curve cannot be built.

## Average Holding Time and Average Position Entry

Average Holding Time averages exit minus opening time for fully exited reconstructed positions whose starting inventory is trustworthy in the selected period. Average Position Entry (implementation ID `averagePositionSize`) averages USD opening and later additions for positions opened during the period with verifiable lifecycles. Both rely on position reconstruction and trusted history, unlike buy-leg statistics.

## Trading Frequency and Average Buy Size

Trading Frequency = valid qualifying Swap count / actual observed days. If coverage is incomplete, observation starts at the earliest read valid transaction timestamp within the period; no guessed start is used. Average Buy Size (implementation ID `averageBuySize`) = total positive USD execution notional of non-quote buy legs / count of those legs, including additions. These can be partial without verified FIFO cost basis.

## Token Concentration

Token Concentration = largest single non-quote token's valued buy USD sum / valued buy USD sum of all non-quote tokens. It measures observed priced buy allocation. It excludes sells and current holdings. Unpriced buy legs reduce coverage, so a value can be partial.

## Gross and fee-net realized PnL

Gross Realized PnL = sum over cost-verified sell legs of USD sell proceeds minus FIFO buy-lot cost. Fee-net Realized PnL subtracts attributable USD fees from gross PnL. Unattributed fees, unknown sell proceeds, or unknown buy cost cannot be filled with zero. Both are unavailable when required evidence is absent.

## FIFO Cost Basis

`normalizeTradingEvents.ts` produces non-quote BUY, SELL, TRANSFER_IN, TRANSFER_OUT, or UNKNOWN_FLOW events. `fifoCostLedger.ts` keeps acquisition lots per token and consumes oldest lots on sells. USD-valued buys create priced lots; transfers in and unpriced buys create unknown-cost lots. Transfers out reduce inventory without realizing PnL. A sell is verified only when history, opening inventory, lot order, lot costs, and sell proceeds are known. Incomplete history leaves opening FIFO order unknown. See `docs/M3_HISTORY_FIFO.md` and `docs/M4_2_INVENTORY_PROVENANCE.md`.
