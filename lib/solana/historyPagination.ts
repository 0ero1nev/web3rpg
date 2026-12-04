export type HistoryStopReason =
  | "PROVIDER_EXHAUSTED" | "WINDOW_START_REACHED" | "MAX_TRANSACTIONS" | "MAX_PAGES"
  | "EMPTY_PAGE" | "INVALID_PAGINATION" | "CURSOR_STALLED" | "MISSING_TRANSACTION_DATA"
  | "PROVIDER_RATE_LIMITED" | "PROVIDER_ERROR" | "CANCELLED";

export type HistoryPaginationDiagnostics = {
  totalSignaturesAvailable: number | null;
  totalTransactionsFetched: number;
  totalPagesFetched: number;
  paginationComplete: boolean;
  paginationStopReason: HistoryStopReason;
  oldestTransactionTimestamp: number | null;
  newestTransactionTimestamp: number | null;
  duplicateTransactions: number;
  failedTransactionFetches: number;
  historyWindowStart: number | null;
  historyWindowEnd: number | null;
  missingTransactionData: number;
  nextCursor?: string | null;
  isTruncated?: boolean;
  hasGaps?: boolean | null;
  fetchStatus?: "complete" | "partial" | "cancelled";
};
