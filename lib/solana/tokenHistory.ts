import "server-only";

import { fetchTransactionHistory, type HeliusHistoryTransaction } from "./helius";

export type TokenHistoryTrace = {
  tokenAddress: string;
  transactions: HeliusHistoryTransaction[];
  walletTransactionsScanned: number;
  nextCursor: string | null;
  termination: "source_exhausted" | "truncated" | "window_start" | "cancelled" | "error";
  oldestTokenTimestamp: number | null;
  newestTokenTimestamp: number | null;
};

/** The wallet-history endpoint has no mint filter; scan its continuous cursor stream, then select a mint. */
export async function traceTokenHistory(
  walletAddress: string, tokenAddress: string,
  options: { maxWalletTransactions?: number; signal?: AbortSignal } = {},
): Promise<TokenHistoryTrace> {
  if (!tokenAddress.trim()) throw new RangeError("Token address is required.");
  const history = await fetchTransactionHistory(walletAddress, options.maxWalletTransactions, { signal: options.signal });
  const matching = history.transactions.filter(transaction => transaction.balanceChanges?.some(change =>
    change.mint === tokenAddress || tokenAddress === "SOL" && change.mint === "So11111111111111111111111111111111111111111"));
  const dated = matching.flatMap(transaction => typeof transaction.timestamp === "number" && Number.isFinite(transaction.timestamp)
    ? [transaction.timestamp] : []);
  const stop = history.historyPagination.paginationStopReason;
  const termination: TokenHistoryTrace["termination"] = stop === "PROVIDER_EXHAUSTED" ? "source_exhausted"
    : stop === "WINDOW_START_REACHED" ? "window_start"
      : stop === "MAX_TRANSACTIONS" || stop === "MAX_PAGES" ? "truncated"
        : stop === "CANCELLED" ? "cancelled" : "error";
  return {
    tokenAddress, transactions: matching, walletTransactionsScanned: history.transactions.length,
    nextCursor: history.historyPagination.nextCursor ?? null, termination,
    oldestTokenTimestamp: dated.length ? Math.min(...dated) : null,
    newestTokenTimestamp: dated.length ? Math.max(...dated) : null,
  };
}
