import Decimal from "decimal.js";
import type { FifoLedger, LedgerDiagnostics, LedgerFailureReason } from "./fifoCostLedger";
import type { TradingEvent } from "./normalizeTradingEvents";

type TokenContext = {
  firstAction: TradingEvent["action"];
  inventory: Decimal;
  buySeen: boolean;
  transferIn: boolean;
  transferOut: boolean;
  unclassified: boolean;
  overdraw: boolean;
};

const priority: LedgerFailureReason[] = [
  "AMOUNT_MISMATCH", "INHERITED_INVENTORY_GAP", "UNKNOWN_TRANSFER_IN", "UNCLASSIFIED_EVENT",
  "TRANSFER_OUT_UNVERIFIED", "PRICE_UNAVAILABLE", "MISSING_BUY_EVENT",
  "UNKNOWN_OPENING_INVENTORY", "HISTORY_TRUNCATED", "INVENTORY_PROVENANCE_UNRESOLVED",
];

function signedDirection(event: TradingEvent) {
  const amount = event.raw.tokenChanges.filter(change => change.mint === event.mint)
    .reduce((total, change) => total.plus(new Decimal(change.amount).times(change.direction === "IN" ? 1 : -1)), new Decimal(0));
  return amount.isPositive() ? 1 : -1;
}

/** Adds provenance-only reasons after FIFO amounts and PnL have been finalized. */
export function buildLedgerDiagnostics(
  events: TradingEvent[], ledger: Pick<FifoLedger, "lots" | "realizedTrades" | "diagnostics">, historyComplete: boolean,
): LedgerDiagnostics {
  const contexts = new Map<string, TokenContext>();
  const lotById = new Map(ledger.lots.map(lot => [lot.lotId, lot]));
  const tradeById = new Map(ledger.realizedTrades.map(trade => [`${trade.signature}:${trade.mint}:SELL`, trade]));
  const seen = new Set<string>();
  const primaryCounts: Record<string, number> = {};
  const contributingCounts: Record<string, number> = {};
  const affected = new Map<string, { tokenAddress: string; sellCount: number; earliestSellTimestamp: number; reasons: Record<string, number> }>();
  const sellFailures: LedgerDiagnostics["sellFailures"] = [];
  let processedEvents = 0;

  for (const event of [...events].sort((a, b) => a.timestamp - b.timestamp
    || (a.slot ?? Infinity) - (b.slot ?? Infinity) || a.signature.localeCompare(b.signature))) {
    const id = `${event.signature}:${event.mint}:${event.action}`;
    if (seen.has(id)) continue;
    seen.add(id);
    let amount: Decimal;
    try { amount = new Decimal(event.amount); } catch { continue; }
    if (!amount.isFinite() || amount.lte(0)) continue;
    processedEvents++;
    const context = contexts.get(event.mint) ?? {
      firstAction: event.action, inventory: new Decimal(0), buySeen: false,
      transferIn: false, transferOut: false, unclassified: false, overdraw: false,
    };
    contexts.set(event.mint, context);
    if (event.action === "BUY") {
      context.buySeen = true;
      context.inventory = context.inventory.plus(amount);
      continue;
    }
    if (event.action === "TRANSFER_IN") {
      context.transferIn = true;
      context.inventory = context.inventory.plus(amount);
      continue;
    }
    if (event.action === "UNKNOWN_FLOW") {
      context.unclassified = true;
      context.inventory = Decimal.max(0, context.inventory.plus(amount.times(signedDirection(event))));
      continue;
    }
    if (event.action === "TRANSFER_OUT") {
      context.inventory = Decimal.max(0, context.inventory.minus(amount));
      if (context.inventory.gt(0)) context.transferOut = true;
      else if (historyComplete) {
        context.transferIn = false;
        context.transferOut = false;
        context.unclassified = false;
        context.overdraw = false;
      }
      continue;
    }

    const trade = tradeById.get(id);
    if (!trade) continue;
    const consumed = trade.consumedLots.reduce((total, lot) => total.plus(lot.amount), new Decimal(0));
    const shortage = consumed.lt(amount);
    if (shortage) context.overdraw = true;
    const flags = new Set<LedgerFailureReason>();
    if (!historyComplete) flags.add("HISTORY_TRUNCATED");
    if (context.firstAction === "SELL" || shortage) flags.add("UNKNOWN_OPENING_INVENTORY");
    if (!context.buySeen) flags.add("MISSING_BUY_EVENT");
    if (shortage) flags.add("AMOUNT_MISMATCH");
    else if (context.overdraw) flags.add("INHERITED_INVENTORY_GAP");
    if (context.transferIn) flags.add("UNKNOWN_TRANSFER_IN");
    if (context.transferOut) flags.add("TRANSFER_OUT_UNVERIFIED");
    if (context.unclassified) flags.add("UNCLASSIFIED_EVENT");
    if (trade.proceedsUsd === null || trade.consumedLots.some(lot => lot.costUsd === null
      && lotById.get(lot.lotId)?.costSource === "BUY")) flags.add("PRICE_UNAVAILABLE");
    if (trade.confidence === "UNVERIFIED" && flags.size === 0) flags.add("INVENTORY_PROVENANCE_UNRESOLVED");
    const reasons = trade.confidence === "VERIFIED" ? [] : priority.filter(reason => flags.has(reason));
    const primary = reasons[0] ?? null;
    trade.failureReason = primary;
    trade.failureReasons = reasons;
    if (primary) {
      primaryCounts[primary] = (primaryCounts[primary] ?? 0) + 1;
      for (const reason of reasons) contributingCounts[reason] = (contributingCounts[reason] ?? 0) + 1;
      sellFailures.push({ signature: trade.signature, tokenAddress: trade.mint,
        timestamp: trade.timestamp, failureReason: primary, contributingReasons: reasons,
        unmatchedAmount: shortage ? amount.minus(consumed).toString() : null });
      const token = affected.get(trade.mint) ?? {
        tokenAddress: trade.mint, sellCount: 0, earliestSellTimestamp: trade.timestamp, reasons: {},
      };
      token.sellCount++;
      token.earliestSellTimestamp = Math.min(token.earliestSellTimestamp, trade.timestamp);
      token.reasons[primary] = (token.reasons[primary] ?? 0) + 1;
      affected.set(trade.mint, token);
    }
    context.inventory = Decimal.max(0, context.inventory.minus(amount));
    if (historyComplete && context.inventory.isZero() && !shortage) {
      context.transferIn = false;
      context.transferOut = false;
      context.unclassified = false;
      context.overdraw = false;
    }
  }

  const affectedTokens = [...affected.values()].map(token => ({
    tokenAddress: token.tokenAddress, sellCount: token.sellCount,
    failureReason: priority.find(reason => token.reasons[reason] === Math.max(...Object.values(token.reasons)))
      ?? "INVENTORY_PROVENANCE_UNRESOLVED",
    earliestSellTimestamp: token.earliestSellTimestamp,
  })).sort((a, b) => b.sellCount - a.sellCount || a.tokenAddress.localeCompare(b.tokenAddress));
  const unknownTokens = [...contexts.values()].filter(context => !historyComplete
    || context.firstAction === "SELL" || context.overdraw).length;
  return {
    totalSellLegs: ledger.realizedTrades.length,
    verifiedSellLegs: ledger.realizedTrades.filter(trade => trade.confidence === "VERIFIED").length,
    unverifiedSellLegs: sellFailures.length,
    failureReasons: primaryCounts,
    contributingReasons: contributingCounts,
    affectedTokens,
    openingInventory: { knownTokens: contexts.size - unknownTokens, unknownTokens },
    sellFailures,
    processedEvents,
  };
}
