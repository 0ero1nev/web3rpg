import Decimal from "decimal.js";
import { QUOTE_ASSET_MINTS } from "./reconstructPositions";
import type { NormalizedTransaction } from "./types";

export type TradingEvent = {
  signature: string;
  timestamp: number;
  slot: number | null;
  mint: string;
  action: "BUY" | "SELL" | "TRANSFER_IN" | "TRANSFER_OUT" | "UNKNOWN_FLOW";
  amount: string;
  quoteMint: string | null;
  quoteAmount: string | null;
  usdValue: string | null;
  tokenPriceUsd: string | null;
  feeNative: string | null;
  feeUsd: string | null;
  source: string | null;
  priceSource: string | null;
  valuationTimestamp: number | null;
  confidence: "HIGH" | "MEDIUM" | "LOW";
  raw: NormalizedTransaction;
};

function positive(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** One net asset movement per mint/signature. Transfers never become trades. */
export function normalizeTradingEvents(transactions: NormalizedTransaction[]): TradingEvent[] {
  const signatures = new Set<string>();
  const events: TradingEvent[] = [];
  for (const transaction of [...transactions].sort((a, b) => a.timestamp - b.timestamp
    || (a.slot ?? Infinity) - (b.slot ?? Infinity) || a.signature.localeCompare(b.signature))) {
    if (!transaction.signature || !Number.isFinite(transaction.timestamp) || transaction.timestamp <= 0
      || signatures.has(transaction.signature)) continue;
    signatures.add(transaction.signature);
    const inbound = transaction.tokenChanges.some(change => change.direction === "IN" && positive(change.amount));
    const outbound = transaction.tokenChanges.some(change => change.direction === "OUT" && positive(change.amount));
    const trade = transaction.type === "SWAP" && inbound && outbound;
    const net = new Map<string, Decimal>();
    for (const change of transaction.tokenChanges) {
      if (!change.mint || !positive(change.amount)) continue;
      net.set(change.mint, (net.get(change.mint) ?? new Decimal(0)).plus(
        new Decimal(change.amount).times(change.direction === "IN" ? 1 : -1)));
    }
    for (const [mint, signed] of net) {
      if (signed.isZero() || QUOTE_ASSET_MINTS.has(mint)) continue;
      const direction = signed.isPositive() ? "IN" : "OUT";
      const sameDirection = transaction.tokenChanges.filter(change => change.mint === mint && change.direction === direction);
      const legValue = sameDirection.length === 1
        && transaction.tokenChanges.filter(change => change.mint === mint).length === 1
        && positive(sameDirection[0].usdValue)
        ? new Decimal(sameDirection[0].usdValue).toString() : null;
      const action: TradingEvent["action"] = transaction.ambiguousTokenMints?.includes(mint) ? "UNKNOWN_FLOW"
        : trade ? direction === "IN" ? "BUY" : "SELL"
        : transaction.type === "TRANSFER" ? direction === "IN" ? "TRANSFER_IN" : "TRANSFER_OUT"
          : "UNKNOWN_FLOW";
      const amount = signed.abs().toString();
      const usdValue = trade ? legValue : null;
      const opposite = transaction.tokenChanges.filter(change => QUOTE_ASSET_MINTS.has(change.mint)
        && change.direction !== direction && positive(change.amount));
      const sameSideTokens = [...net].filter(([otherMint, otherAmount]) =>
        !QUOTE_ASSET_MINTS.has(otherMint) && (otherAmount.isPositive() ? "IN" : "OUT") === direction);
      const quote = trade && opposite.length === 1 && sameSideTokens.length === 1 ? opposite[0] : null;
      events.push({
        signature: transaction.signature, timestamp: transaction.timestamp, slot: transaction.slot ?? null,
        mint, action, amount,
        quoteMint: quote?.mint ?? null, quoteAmount: quote ? new Decimal(quote.amount).toString() : null, usdValue,
        tokenPriceUsd: usdValue ? new Decimal(usdValue).div(amount).toString() : null,
        feeNative: typeof transaction.networkFeeSol === "number" && Number.isFinite(transaction.networkFeeSol)
          && transaction.networkFeeSol >= 0 ? new Decimal(transaction.networkFeeSol).toString() : null,
        feeUsd: typeof transaction.feeUsd === "number" && Number.isFinite(transaction.feeUsd)
          && transaction.feeUsd >= 0 ? new Decimal(transaction.feeUsd).toString() : null,
        source: transaction.source ?? null,
        priceSource: usdValue ? transaction.valuation?.source ?? null : null,
        valuationTimestamp: usdValue ? transaction.valuation?.timestamp ?? null : null,
        confidence: transaction.valuation?.confidence ?? "LOW",
        raw: transaction,
      });
    }
  }
  return events;
}
