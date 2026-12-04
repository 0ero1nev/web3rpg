/** Read-only replay of private Helius caches. No API key or wallet address is stored here. */
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import type { HeliusHistoryTransaction } from "../lib/solana/helius";
import { normalizeTransactions } from "../lib/analysis/normalizeTransactions";
import { normalizeTradingEvents } from "../lib/analysis/normalizeTradingEvents";
import { normalizeTransferEvents, buildInventoryProvenance, buildOpeningInventory } from "../lib/analysis/inventoryProvenance";
import { reconstructFifoCostLedger } from "../lib/analysis/fifoCostLedger";

const cachePath = process.env.M4_2_HISTORY_CACHE;
const parsedPath = process.env.M4_2_PARSED_CACHE;
const cutoff = Number(process.env.M4_2_AS_OF);
const size = Number(process.env.M4_2_SAMPLE ?? 3000);
if (!cachePath || !parsedPath || !Number.isSafeInteger(cutoff) || cutoff <= 0
  || !Number.isSafeInteger(size) || size <= 0) throw new Error("Set M4_2_HISTORY_CACHE, M4_2_PARSED_CACHE, M4_2_AS_OF and optional M4_2_SAMPLE.");

const started = performance.now();
type ParsedTransferAudit = Pick<HeliusHistoryTransaction, "signature" | "type" | "tokenTransfers"> & {
  instructions?: HeliusHistoryTransaction["transferInstructions"];
};
const cache = JSON.parse(await readFile(cachePath, "utf8")) as {
  address: string; transactions: HeliusHistoryTransaction[]; totalTransactionsFetched: number;
  totalPagesFetched: number; duplicateTransactions: number; nextCursor: string | null;
};
const parsed = JSON.parse(await readFile(parsedPath, "utf8")) as ParsedTransferAudit[];
const bySignature = new Map(parsed.map(item => [item.signature, item]));
const eligible = cache.transactions.filter(item => item.timestamp !== null && item.timestamp !== undefined && item.timestamp <= cutoff)
  .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0)
    || (a.slot ?? 0) - (b.slot ?? 0) || a.signature.localeCompare(b.signature));
const selected = eligible.slice(-size).map(item => {
  const detail = bySignature.get(item.signature);
  return detail ? { ...item, type: detail.type, tokenTransfers: detail.tokenTransfers,
    transferInstructions: detail.instructions } : item;
});
const normalized = normalizeTransactions(selected, []);
const events = normalizeTradingEvents(normalized);
const transfers = normalizeTransferEvents(normalized, cache.address);
const provenance = buildInventoryProvenance(events, transfers);
const opening = buildOpeningInventory(events, false);
const ledger = reconstructFifoCostLedger(events, false);
const transferSummary = Object.fromEntries(["internal", "external_in", "external_out", "unknown"].map(type =>
  [type, transfers.filter(event => event.transferType === type).length]));
const externalInbound = transfers.filter(event => event.transferType === "external_in");
const inboundByMint = new Map<string, typeof externalInbound>();
for (const item of externalInbound) inboundByMint.set(item.tokenAddress, [...(inboundByMint.get(item.tokenAddress) ?? []), item]);
const affected = ledger.ledgerDiagnostics.sellFailures.filter(item => item.failureReason === "UNKNOWN_TRANSFER_IN");
const affectedWithPriorSource = affected.filter(item => inboundByMint.get(item.tokenAddress)?.some(source =>
  source.timestamp <= item.timestamp));
const incomingOwners = new Map<string, number>();
for (const item of externalInbound) incomingOwners.set(item.sourceOwner!, (incomingOwners.get(item.sourceOwner!) ?? 0) + 1);
console.log(JSON.stringify({
  snapshot: { fetched: cache.totalTransactionsFetched, deduplicated: cache.transactions.length,
    duplicateTransactions: cache.duplicateTransactions, pages: cache.totalPagesFetched,
    selected: selected.length, cutoff, termination: cache.nextCursor ? "truncated" : "source_exhausted" },
  flow: { normalizedTransactions: normalized.length, swapEvents: normalized.filter(item => item.type === "SWAP").length,
    analyzedEvents: events.length, ledgerEvents: ledger.ledgerDiagnostics.processedEvents,
    buyEvents: events.filter(item => item.action === "BUY").length,
    sellEvents: events.filter(item => item.action === "SELL").length,
    transferLegs: events.filter(item => item.action === "TRANSFER_IN" || item.action === "TRANSFER_OUT").length,
    physicalWalletTransferEvents: transfers.length },
  transfers: { classes: transferSummary, matchedBalance: transfers.filter(item => item.balanceChangeMatched).length,
    distinctInboundSourceOwners: incomingOwners.size,
    inboundSourceOwnerCounts: [...incomingOwners].sort((a,b) => b[1]-a[1]),
    parsedTransferTransactions: selected.filter(item => item.tokenTransfers?.length).length },
  provenance: { swapBuy: provenance.filter(item => item.sourceType === "swap_buy").length,
    externalTransfer: provenance.filter(item => item.sourceType === "external_transfer").length,
    internalTransfer: provenance.filter(item => item.sourceType === "internal_transfer").length,
    verifiedTransferCost: provenance.filter(item => item.sourceType.endsWith("transfer") && item.costStatus === "verified").length,
    unknownOpeningTokens: opening.filter(item => item.status === "unknown").length },
  ledger: { totalSell: ledger.ledgerDiagnostics.totalSellLegs, verifiedSell: ledger.ledgerDiagnostics.verifiedSellLegs,
    valuationApplied: false,
    unknownTransferInSellLegs: affected.length,
    unknownTransferInWithPriorParsedSource: affectedWithPriorSource.length },
  process: { elapsedSeconds: (performance.now() - started) / 1000,
    rssMiB: process.memoryUsage().rss / 1048576 },
}, null, 2));
