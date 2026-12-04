import assert from "node:assert/strict";
import test from "node:test";
import { buildAnalysisDataFlow } from "./analysisDiagnostics";
import { normalizeTransactions } from "./normalizeTransactions";
import { normalizeTradingEvents } from "./normalizeTradingEvents";
import { reconstructFifoCostLedger } from "./fifoCostLedger";
import type { HeliusHistoryTransaction } from "../solana/helius";
import type { HistoryPaginationDiagnostics } from "../solana/historyPagination";

test("data flow counts distinct stages and detects same-second slot ordering risk", () => {
  const raw: HeliusHistoryTransaction[] = [
    { signature: "z", timestamp: 100, slot: 1, type: "SWAP", balanceChanges: [
      { mint: "SOL", amount: -1 }, { mint: "TOKEN", amount: 10 },
    ] },
    { signature: "a", timestamp: 100, slot: 2, type: "SWAP", balanceChanges: [
      { mint: "SOL", amount: -1 }, { mint: "TOKEN", amount: 10 },
    ] },
  ];
  const normalized = normalizeTransactions(raw, []);
  const events = normalizeTradingEvents(normalized);
  const ledger = reconstructFifoCostLedger(events, false);
  const pagination: HistoryPaginationDiagnostics = {
    totalSignaturesAvailable: null, totalTransactionsFetched: 3, totalPagesFetched: 1,
    paginationComplete: false, paginationStopReason: "MAX_TRANSACTIONS",
    oldestTransactionTimestamp: 100, newestTransactionTimestamp: 100,
    duplicateTransactions: 1, failedTransactionFetches: 0,
    historyWindowStart: null, historyWindowEnd: null, missingTransactionData: 0,
  };
  const flow = buildAnalysisDataFlow(raw, normalized, normalized, events, ledger, pagination, 2);
  assert.deepEqual([flow.fetchedTransactions, flow.deduplicatedTransactions, flow.normalizedTransactions,
    flow.normalizedEvents, flow.swapEvents, flow.analyzedEvents, flow.ledgerEvents], [3, 2, 2, 2, 2, 2, 2]);
  assert.equal(flow.buyEvents, 2);
  assert.equal(flow.sellEvents, 0);
  assert.equal(flow.ordering.sameTimestampDifferentSlotPairs, 1);
  assert.equal(flow.ordering.slotSignatureInversions, 1);
});
