import type { HeliusHistoryTransaction } from "@/lib/solana/helius";
import type { NormalizedTransaction, WalletProfile } from "./types";
import { QUOTE_ASSET_MINTS } from "./reconstructPositions";
import type { HistoryPaginationDiagnostics } from "../solana/historyPagination";
import type { AnalysisDataFlow } from "./types";
import type { TradingEvent } from "./normalizeTradingEvents";
import type { FifoLedger } from "./fifoCostLedger";

export function buildAnalysisDataFlow(
  raw: HeliusHistoryTransaction[], normalized: NormalizedTransaction[], analyzed: NormalizedTransaction[],
  events: TradingEvent[], ledger: FifoLedger, pagination: HistoryPaginationDiagnostics,
  qualifyingSwapEvents: number,
): AnalysisDataFlow {
  const swapSignatures = new Set(events.filter(event => event.action === "BUY" || event.action === "SELL")
    .map(event => event.signature));
  let sameTimestampDifferentSlotPairs = 0;
  let slotSignatureInversions = 0;
  for (let index = 1; index < raw.length; index++) {
    const previous = raw[index - 1];
    const current = raw[index];
    if (previous.timestamp === current.timestamp && Number.isFinite(previous.slot)
      && Number.isFinite(current.slot) && previous.slot !== current.slot) {
      sameTimestampDifferentSlotPairs++;
      if ((previous.slot! < current.slot! && previous.signature > current.signature)
        || (previous.slot! > current.slot! && previous.signature < current.signature)) slotSignatureInversions++;
    }
  }
  const swapEvents = normalized.filter(transaction => transaction.type === "SWAP");
  return {
    fetchedTransactions: pagination.totalTransactionsFetched,
    deduplicatedTransactions: raw.length,
    normalizedTransactions: normalized.length,
    normalizedEvents: events.length,
    swapEvents: swapEvents.length,
    analyzedEvents: analyzed.length,
    ledgerEvents: ledger.ledgerDiagnostics.processedEvents,
    buyEvents: events.filter(event => event.action === "BUY").length,
    sellEvents: events.filter(event => event.action === "SELL").length,
    transferEvents: events.filter(event => event.action === "TRANSFER_IN" || event.action === "TRANSFER_OUT").length,
    unclassifiedEvents: events.filter(event => event.action === "UNKNOWN_FLOW").length,
    qualifyingSwapEvents,
    filtered: {
      invalidOrUndatedTransactions: raw.length - normalized.length,
      nonSwapTransactions: normalized.length - swapEvents.length,
      swapsWithoutNonQuoteEvents: swapEvents.filter(transaction => !swapSignatures.has(transaction.signature)).length,
    },
    ordering: { sameTimestampDifferentSlotPairs, slotSignatureInversions },
  };
}

/** Counts are from the same fetched window used to produce the profile. */
export function buildAnalysisDiagnostics(
  raw: HeliusHistoryTransaction[],
  normalized: NormalizedTransaction[],
  qualifyingSwap: number,
  valuedSwap: number,
  historyComplete: boolean,
  historyLimit: number,
  pagination: HistoryPaginationDiagnostics,
): NonNullable<WalletProfile["analysis_diagnostics"]> {
  const failureReasons: Record<string, number> = {};
  const count = (reason: string) => { failureReasons[reason] = (failureReasons[reason] ?? 0) + 1; };

  for (const transaction of raw) {
    if (!transaction.signature || !Number.isFinite(transaction.timestamp)) {
      count("missing_signature_or_timestamp");
    }
    if (transaction.type == null) count("provider_type_missing");
    if (!transaction.balanceChanges?.length) count("balance_changes_missing");
  }
  for (const transaction of normalized) {
    if (transaction.type !== "SWAP") {
      count(transaction.type === "TRANSFER" ? "classified_transfer" : "classified_other");
      continue;
    }
    const inbound = transaction.tokenChanges.filter(change => change.direction === "IN" && change.amount > 0);
    const outbound = transaction.tokenChanges.filter(change => change.direction === "OUT" && change.amount > 0);
    if (!inbound.length || !outbound.length) count("swap_missing_inbound_or_outbound_leg");
    else if (![...inbound, ...outbound].some(change => !QUOTE_ASSET_MINTS.has(change.mint))) {
      count("swap_quote_assets_only");
    }
  }
  const classifiedSwap = normalized.filter(transaction => transaction.type === "SWAP").length;
  if (!historyComplete) count("history_window_capped_or_incomplete");
  if (pagination.missingTransactionData) failureReasons.incomplete_history_rows = pagination.missingTransactionData;
  if (qualifyingSwap > valuedSwap) failureReasons.qualifying_swap_unvalued = qualifyingSwap - valuedSwap;
  return {
    ...pagination,
    historyLimit,
    historyComplete,
    stages: {
      fetched: raw.length,
      normalized: normalized.length,
      classifiedSwap,
      qualifyingSwap,
      valuedSwap,
    },
    failureReasons,
  };
}
