import Decimal from "decimal.js";
import type { TradingEvent } from "./normalizeTradingEvents";
import { buildLedgerDiagnostics } from "./ledgerDiagnostics";

export type LedgerFailureReason =
  | "HISTORY_TRUNCATED" | "UNKNOWN_TRANSFER_IN" | "MISSING_BUY_EVENT"
  | "AMOUNT_MISMATCH" | "PRICE_UNAVAILABLE" | "UNCLASSIFIED_EVENT"
  | "UNKNOWN_OPENING_INVENTORY" | "TRANSFER_OUT_UNVERIFIED"
  | "INHERITED_INVENTORY_GAP" | "INVENTORY_PROVENANCE_UNRESOLVED";
export type LedgerDiagnostics = {
  totalSellLegs: number;
  verifiedSellLegs: number;
  unverifiedSellLegs: number;
  /** Exclusive primary reason: counts sum to unverifiedSellLegs. */
  failureReasons: Record<string, number>;
  /** Overlapping evidence flags: counts can sum above unverifiedSellLegs. */
  contributingReasons: Record<string, number>;
  affectedTokens: Array<{
    tokenAddress: string;
    sellCount: number;
    failureReason: LedgerFailureReason;
    earliestSellTimestamp: number;
  }>;
  openingInventory: { knownTokens: number; unknownTokens: number };
  sellFailures: Array<{
    signature: string;
    tokenAddress: string;
    timestamp: number;
    failureReason: LedgerFailureReason;
    contributingReasons: LedgerFailureReason[];
    unmatchedAmount: string | null;
  }>;
  processedEvents: number;
};

const ZERO = new Decimal(0);
type Lot = {
  lotId: string;
  mint: string;
  acquiredAt: number;
  originalAmount: string;
  remainingAmount: string;
  unitCostUsd: string | null;
  totalCostUsd: string | null;
  costSource: string;
  confidence: "KNOWN" | "UNKNOWN";
};
export type CostLot = Lot;
export type RealizedTrade = {
  signature: string;
  timestamp: number;
  mint: string;
  soldAmount: string;
  proceedsUsd: string | null;
  costBasisUsd: string | null;
  realizedPnlUsd: string | null;
  costMethod: "FIFO";
  confidence: "VERIFIED" | "UNVERIFIED";
  reason: string | null;
  failureReason: LedgerFailureReason | null;
  failureReasons: LedgerFailureReason[];
  consumedLots: Array<{ lotId: string; amount: string; costUsd: string | null }>;
};
export type CostDiagnostics = {
  totalLots: number;
  knownCostLots: number;
  unknownCostLots: number;
  totalSellLegs: number;
  verifiedSellLegs: number;
  unverifiedSellLegs: number;
  costCoverage: number | null;
  method: "FIFO";
};
export type FifoLedger = {
  lots: CostLot[];
  realizedTrades: RealizedTrade[];
  diagnostics: CostDiagnostics;
  ledgerDiagnostics: LedgerDiagnostics;
};

function decimal(value: string | null) {
  if (value === null) return null;
  try { const parsed = new Decimal(value); return parsed.isFinite() && parsed.gte(0) ? parsed : null; }
  catch { return null; }
}

/** Unknown opening inventory remains unverified until a complete history proves otherwise. */
export function reconstructFifoCostLedger(events: TradingEvent[], historyComplete: boolean): FifoLedger {
  const lots: CostLot[] = [];
  const realizedTrades: RealizedTrade[] = [];
  const active = new Map<string, CostLot[]>();
  const uncertain = new Set<string>();
  const seen = new Set<string>();
  for (const event of [...events].sort((a, b) => a.timestamp - b.timestamp
    || (a.slot ?? Infinity) - (b.slot ?? Infinity) || a.signature.localeCompare(b.signature))) {
    const eventId = `${event.signature}:${event.mint}:${event.action}`;
    if (seen.has(eventId)) continue;
    seen.add(eventId);
    const amount = decimal(event.amount);
    if (!amount || amount.lte(0)) continue;
    const queue = active.get(event.mint) ?? [];
    active.set(event.mint, queue);
    if (event.action === "BUY" || event.action === "TRANSFER_IN" || event.action === "UNKNOWN_FLOW" && event.raw.tokenChanges.some(
      change => change.mint === event.mint && change.direction === "IN")) {
      const cost = event.action === "BUY" ? decimal(event.usdValue) : null;
      const lot: CostLot = {
        lotId: eventId, mint: event.mint, acquiredAt: event.timestamp,
        originalAmount: amount.toString(), remainingAmount: amount.toString(),
        unitCostUsd: cost?.div(amount).toString() ?? null,
        totalCostUsd: cost?.toString() ?? null,
        costSource: cost ? event.priceSource ?? "EXECUTION" : event.action,
        confidence: cost ? "KNOWN" : "UNKNOWN",
      };
      lots.push(lot); queue.push(lot);
      if (event.action !== "BUY") uncertain.add(event.mint);
      continue;
    }
    if (event.action !== "SELL" && event.action !== "TRANSFER_OUT" && event.action !== "UNKNOWN_FLOW") continue;
    let remaining = amount;
    let basis = ZERO;
    let unknown = false;
    const consumedLots: RealizedTrade["consumedLots"] = [];
    while (remaining.gt(0) && queue.length) {
      const lot = queue[0];
      const available = new Decimal(lot.remainingAmount);
      const used = Decimal.min(available, remaining);
      const cost = lot.unitCostUsd === null ? null : used.times(lot.unitCostUsd);
      if (cost === null) unknown = true;
      else basis = basis.plus(cost);
      consumedLots.push({ lotId: lot.lotId, amount: used.toString(), costUsd: cost?.toString() ?? null });
      lot.remainingAmount = available.minus(used).toString();
      remaining = remaining.minus(used);
      if (new Decimal(lot.remainingAmount).isZero()) queue.shift();
    }
    if (remaining.gt(0)) { unknown = true; uncertain.add(event.mint); }
    if (event.action !== "SELL") {
      if (queue.length) uncertain.add(event.mint); // Which lot left the wallet cannot be proved.
      else if (historyComplete && remaining.isZero()) uncertain.delete(event.mint);
      continue;
    }
    const proceeds = decimal(event.usdValue);
    const reason = !historyComplete ? "历史未完整覆盖，期初库存和 FIFO 顺序无法验证。"
      : uncertain.has(event.mint) ? "代币存在无法解释的库存变化或转出批次不确定。"
        : unknown ? "卖出消耗了未知成本批次或未观察到的库存。"
          : proceeds === null ? "卖出缺少可靠的美元成交收入。" : null;
    const verified = reason === null;
    realizedTrades.push({
      signature: event.signature, timestamp: event.timestamp, mint: event.mint,
      soldAmount: amount.toString(), proceedsUsd: proceeds?.toString() ?? null,
      costBasisUsd: !unknown && historyComplete && !uncertain.has(event.mint) ? basis.toString() : null,
      realizedPnlUsd: verified ? proceeds!.minus(basis).toString() : null,
      costMethod: "FIFO", confidence: verified ? "VERIFIED" : "UNVERIFIED", reason, consumedLots,
      failureReason: null, failureReasons: [],
    });
    if (queue.length === 0 && historyComplete && remaining.isZero()) uncertain.delete(event.mint);
  }
  const verifiedSellLegs = realizedTrades.filter(trade => trade.confidence === "VERIFIED").length;
  const totalSellLegs = realizedTrades.length;
  const ledger: Omit<FifoLedger, "ledgerDiagnostics"> = {
    lots, realizedTrades,
    diagnostics: {
      totalLots: lots.length, knownCostLots: lots.filter(lot => lot.confidence === "KNOWN").length,
      unknownCostLots: lots.filter(lot => lot.confidence === "UNKNOWN").length,
      totalSellLegs, verifiedSellLegs, unverifiedSellLegs: totalSellLegs - verifiedSellLegs,
      costCoverage: totalSellLegs ? verifiedSellLegs / totalSellLegs : null, method: "FIFO",
    },
  };
  return { ...ledger, ledgerDiagnostics: buildLedgerDiagnostics(events, ledger, historyComplete) };
}
