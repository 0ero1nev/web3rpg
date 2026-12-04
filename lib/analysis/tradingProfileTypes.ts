export const TRADING_PERIODS = ["30D", "90D", "ALL"] as const;
export type TradingPeriod = typeof TRADING_PERIODS[number];

export const TRADING_METRIC_LABELS = {
  winRate: "Win rate",
  profitFactor: "Profit factor",
  averageWin: "Average win",
  averageLoss: "Average loss",
  riskRewardRatio: "Risk/reward ratio",
  maximumDrawdown: "Maximum drawdown",
  averageHoldingTime: "Average holding time",
  tradingFrequency: "Trading frequency",
  averageBuySize: "Average buy size",
  averagePositionSize: "Average position entry",
  tokenConcentration: "Token concentration",
  grossRealizedPnl: "Gross realized PnL",
  netRealizedPnl: "Fee-net realized PnL",
} as const;

export type TradingMetricId = keyof typeof TRADING_METRIC_LABELS;
export type TradingWindow = {
  id: TradingPeriod;
  startAt: string | null;
  endAt: string;
  observedFrom: string | null;
  covered: boolean;
};
export type TradingMetric = {
  value: number | null;
  unit: "fraction" | "multiple" | "USD" | "seconds" | "swaps/day";
  availability: "AVAILABLE" | "PARTIAL" | "UNAVAILABLE";
  status: "available" | "partial" | "unavailable";
  reason: string;
  methodology: string;
  sampleCount: number;
  sampleSize: number;
  period: TradingWindow;
  dataQuality: { eligibleSamples: number; measuredSamples: number };
  limitations: string[];
};
export type TradingEvidence = {
  id: string;
  label: string;
  value: number;
  unit: TradingMetric["unit"] | "count";
};
export type TradingFinding = { label: string; description: string; evidenceIds: string[] };
export type TradingProfile = {
  walletAddress: string;
  period: TradingWindow;
  tradingStyle: TradingFinding & { id: "HOLDING" | "ACTIVE" | "MIXED" | "INSUFFICIENT_DATA" };
  strengths: TradingFinding[];
  weaknesses: TradingFinding[];
  behaviorPatterns: TradingFinding[];
  metrics: Record<TradingMetricId, TradingMetric>;
  dataQuality: {
    historyComplete: boolean;
    missingDatedTransactions: number;
    historicalPricingStatus: "OK" | "PARTIAL" | "UNAVAILABLE";
    observedSwaps: number;
    swapPricingCoverage: number | null;
    feeTreatment: "GROSS_ONLY";
    costDiagnostics?: {
      totalLots: number;
      knownCostLots: number;
      unknownCostLots: number;
      totalSellLegs: number;
      verifiedSellLegs: number;
      unverifiedSellLegs: number;
      costCoverage: number | null;
      method: "FIFO";
    };
    historyDiagnostics?: {
      fetched: number;
      qualifyingSwap: number;
      valuedSwap: number;
      historyLimit: number;
      stopReason: string;
      oldestTransactionTimestamp: number | null;
      pagesFetched?: number;
      isTruncated?: boolean;
      hasGaps?: boolean | null;
      fetchStatus?: "complete" | "partial" | "cancelled";
    };
    limitations: string[];
  };
  evidence: TradingEvidence[];
  generatedAt: string;
};
export type TradingProfiles = Record<TradingPeriod, TradingProfile>;
