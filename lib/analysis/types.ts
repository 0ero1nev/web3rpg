import type { PositionPerformanceSummary } from "./positionPerformance";
import type { TradingProfiles } from "./tradingProfileTypes";
import type { TradeSequenceAnalysis } from "./tradeSequences";
import type { PriceCoverageValidation } from "./priceCoverageValidation";
import type { SwapValuation, SwapValuationSummary } from "./valuationTypes";
import type { HistoricalPricingStatus } from "./valuationTypes";
import type {
  AssetInteractionStats,
  EpisodeTerminalStateCounts,
  PositionActionCounts,
} from "./behaviorTypes";
import type { PersonaOutcome, PersonaRanking } from "../persona/personaTypes";
import type { PersonaResult } from "../persona/personaResult";
import type { SolWsolNormalization } from "../solana/solWsolFlows";
import type { HistoryPaginationDiagnostics } from "../solana/historyPagination";
import type { LedgerDiagnostics } from "./fifoCostLedger";
import type { HeliusParsedInstruction, HeliusTokenBalanceEvidence } from "../solana/helius";
import type { SolWsolTokenTransfer } from "../solana/solWsolFlows";
import type { InventoryProvenance, OpeningInventory, TransferEvent } from "./inventoryProvenance";

export type AnalysisDataFlow = {
  fetchedTransactions: number;
  deduplicatedTransactions: number;
  normalizedTransactions: number;
  normalizedEvents: number;
  swapEvents: number;
  analyzedEvents: number;
  ledgerEvents: number;
  buyEvents: number;
  sellEvents: number;
  transferEvents: number;
  unclassifiedEvents: number;
  qualifyingSwapEvents: number;
  filtered: {
    invalidOrUndatedTransactions: number;
    nonSwapTransactions: number;
    swapsWithoutNonQuoteEvents: number;
  };
  ordering: {
    sameTimestampDifferentSlotPairs: number;
    slotSignatureInversions: number;
  };
};

export type NormalizedTransactionType = "SWAP" | "TRANSFER" | "OTHER";

export type TokenDirection = "IN" | "OUT";

export type NormalizedTokenChange = {
  mint: string;
  symbol?: string;
  amount: number;
  direction: TokenDirection;
  usdValue?: number;
};

export type NormalizedTransaction = {
  signature: string;
  timestamp: number;
  type: NormalizedTransactionType;
  feeUsd?: number;
  networkFeeSol?: number;
  /** Provider-agnostic venue label, when the upstream parser can identify it. */
  source?: string;
  /** Top-level Solana programs invoked by the transaction. */
  programIds?: string[];
  tokenChanges: NormalizedTokenChange[];
  valuation?: SwapValuation;
  solWsolNormalization?: SolWsolNormalization;
  slot?: number;
  ambiguousTokenMints?: string[];
  tokenTransfers?: SolWsolTokenTransfer[];
  transferInstructions?: HeliusParsedInstruction[];
  preTokenBalances?: HeliusTokenBalanceEvidence[];
  postTokenBalances?: HeliusTokenBalanceEvidence[];
};

export type TokenHolding = {
  mint: string;
  symbol?: string;
  amount: number;
  usdValue?: number;
};

export type WalletProfile = {
  address: string;
  transfer_events?: TransferEvent[];
  inventory_provenance?: InventoryProvenance[];
  opening_inventory?: OpeningInventory[];
  ledger_diagnostics?: LedgerDiagnostics;
  history_diagnostics?: {
    total_transactions: number;
    pages_fetched: number;
    earliest_timestamp: number | null;
    latest_timestamp: number | null;
    is_complete: boolean;
    is_truncated: boolean;
    has_gaps: boolean | null;
    fetch_status: "complete" | "partial" | "cancelled";
    termination?: "source_exhausted" | "truncated" | "window_start" | "cancelled" | "error";
  };
  analysis_diagnostics?: HistoryPaginationDiagnostics & {
    dataFlow?: AnalysisDataFlow;
    historyLimit: number;
    historyComplete: boolean;
    stages: {
      fetched: number;
      normalized: number;
      classifiedSwap: number;
      qualifyingSwap: number;
      valuedSwap: number;
    };
    failureReasons: Record<string, number>;
  };
  tradingProfiles?: TradingProfiles;
  walletValueUsd?: number;
  transactionCount: number;
  analyzedTransactionCount: number;
  firstActivityAt?: number;
  lastActivityAt?: number;
  holdings: TokenHolding[];
  transactions: NormalizedTransaction[];
  valuationSummary?: SwapValuationSummary;
  positionPerformance?: PositionPerformanceSummary;
  tradeSequences?: TradeSequenceAnalysis;
  personaRanking?: PersonaRanking;
  personaOutcome?: PersonaOutcome;
  /** Product-facing card/result model (normal persona, special persona, or inconclusive). */
  personaResult?: PersonaResult;
  priceValidation?: PriceCoverageValidation;
  /** Position-action telemetry from the reconstruction state machine. */
  positionTelemetry?: {
    actions: PositionActionCounts;
    assetInteraction: AssetInteractionStats;
    episodes: EpisodeTerminalStateCounts;
  };
  dataQuality: {
    historyComplete: boolean;
    pricingCoverage: number;
    confidence: "LOW" | "MEDIUM" | "HIGH";
    historicalPricingStatus: HistoricalPricingStatus;
    degradedReasons: Array<"HISTORICAL_PRICING_UNAVAILABLE">;
  };
};

export type WalletAnalysisErrorCode =
  | "INVALID_ADDRESS"
  | "NO_HISTORY"
  | "RATE_LIMITED"
  | "UPSTREAM_RATE_LIMITED"
  | "SERVER_BUSY"
  | "PROVIDER_ERROR"
  | "PARTIAL_HISTORY";

export type WalletAnalysisErrorResponse = {
  code: WalletAnalysisErrorCode;
  message: string;
  profile?: WalletProfile;
};
