/** Read-only diagnostic runner. Set HELIUS_API_KEY via the normal server environment. */
import { writeFile } from "node:fs/promises";
import { normalizeHoldings, normalizeTransactions } from "../lib/analysis/normalizeTransactions";
import { normalizeTradingEvents } from "../lib/analysis/normalizeTradingEvents";
import { reconstructFifoCostLedger } from "../lib/analysis/fifoCostLedger";
import { valueSwaps } from "../lib/analysis/valueSwaps";
import { fetchHeliusWalletData } from "../lib/solana/helius";

const wallet = process.env.M4_AUDIT_WALLET;
if (!wallet) throw new Error("M4_AUDIT_WALLET is required.");
const maximum = Number(process.env.M4_AUDIT_MAX ?? 3_000);
const sample = Number(process.env.M4_AUDIT_SAMPLE ?? maximum);
const cutoff = process.env.M4_AUDIT_AS_OF ? Number(process.env.M4_AUDIT_AS_OF) : null;
if (!Number.isSafeInteger(maximum) || maximum <= 0 || !Number.isSafeInteger(sample) || sample <= 0
  || cutoff !== null && (!Number.isSafeInteger(cutoff) || cutoff <= 0)) throw new Error("Invalid M4 audit limits.");

const start = performance.now();
const heapStartMB = process.memoryUsage().heapUsed / 1_048_576;
const raw = await fetchHeliusWalletData(wallet, maximum);
const eligible = raw.transactions.filter(transaction => cutoff === null
  || typeof transaction.timestamp === "number" && transaction.timestamp <= cutoff);
const snapshot = eligible.slice(-sample);
const normalized = normalizeTransactions(snapshot, normalizeHoldings(raw.balances));
const valued = await valueSwaps(normalized);
const events = normalizeTradingEvents(valued.transactions);
const ledger = reconstructFifoCostLedger(events, raw.historyComplete && snapshot.length === raw.transactions.length);
const diagnostics = ledger.ledgerDiagnostics;
const report = {
  requestedMaximum: maximum, requestedSample: sample, cutoff,
  elapsedSeconds: (performance.now() - start) / 1000,
  heapStartMB, heapEndMB: process.memoryUsage().heapUsed / 1_048_576,
  fetch: {
    fetchedRows: raw.historyPagination.totalTransactionsFetched,
    retainedTransactions: raw.transactions.length,
    pages: raw.historyPagination.totalPagesFetched,
    duplicates: raw.historyPagination.duplicateTransactions,
    stopReason: raw.historyPagination.paginationStopReason,
    complete: raw.historyComplete,
    sourceOldest: raw.historyPagination.oldestTransactionTimestamp,
    sourceNewest: raw.historyPagination.newestTransactionTimestamp,
  },
  selection: {
    eligibleBeforeCutoff: eligible.length, selectedTransactions: snapshot.length,
    oldest: snapshot[0]?.timestamp ?? null, newest: snapshot.at(-1)?.timestamp ?? null,
  },
  flow: {
    normalizedTransactions: normalized.length,
    classifiedSwaps: valued.transactions.filter(transaction => transaction.type === "SWAP").length,
    normalizedEvents: events.length,
    ledgerEvents: diagnostics.processedEvents,
    buyEvents: events.filter(event => event.action === "BUY").length,
    sellEvents: events.filter(event => event.action === "SELL").length,
    transferEvents: events.filter(event => event.action === "TRANSFER_IN" || event.action === "TRANSFER_OUT").length,
    unclassifiedEvents: events.filter(event => event.action === "UNKNOWN_FLOW").length,
  },
  ledger: {
    totalSellLegs: diagnostics.totalSellLegs,
    verifiedSellLegs: diagnostics.verifiedSellLegs,
    unverifiedSellLegs: diagnostics.unverifiedSellLegs,
    failureReasons: diagnostics.failureReasons,
    contributingReasons: diagnostics.contributingReasons,
    openingInventory: diagnostics.openingInventory,
    affectedTokens: diagnostics.affectedTokens.slice(0, 20),
  },
};
const output = process.env.M4_AUDIT_OUT;
if (output) await writeFile(output, JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(JSON.stringify(report));
