import assert from "node:assert/strict";
import test from "node:test";
import { normalizeTradingEvents } from "./normalizeTradingEvents";
import { reconstructFifoCostLedger } from "./fifoCostLedger";
import type { NormalizedTransaction } from "./types";

let clock = 1000;
function trade(signature: string, mint: string, action: "BUY" | "SELL", amount: number, usdValue?: number): NormalizedTransaction {
  return { signature, timestamp: ++clock, type: "SWAP", tokenChanges: [
    { mint, amount, direction: action === "BUY" ? "IN" : "OUT", ...(usdValue === undefined ? {} : { usdValue }) },
    { mint: "SOL", amount: 1, direction: action === "BUY" ? "OUT" : "IN" },
  ] };
}
function transfer(signature: string, mint: string, direction: "IN" | "OUT", amount: number): NormalizedTransaction {
  return { signature, timestamp: ++clock, type: "TRANSFER", tokenChanges: [{ mint, amount, direction }] };
}
function ledger(txs: NormalizedTransaction[], complete = true) {
  return reconstructFifoCostLedger(normalizeTradingEvents(txs), complete);
}

test("one acquisition and full exit use exact FIFO cost", () => {
  const result = ledger([trade("buy", "A", "BUY", 100, 100), trade("sell", "A", "SELL", 100, 300)]);
  assert.deepEqual(result.realizedTrades.map(t => [t.costBasisUsd, t.proceedsUsd, t.realizedPnlUsd]), [["100", "300", "200"]]);
  assert.equal(result.lots[0].remainingAmount, "0");
  assert.equal(result.diagnostics.verifiedSellLegs, 1);
});

test("multiple buys and partial sale consume the oldest lots", () => {
  const result = ledger([
    trade("first", "A", "BUY", 100, 100), trade("second", "A", "BUY", 100, 200),
    trade("sell", "A", "SELL", 150, 450),
  ]);
  assert.equal(result.realizedTrades[0].costBasisUsd, "200");
  assert.equal(result.realizedTrades[0].realizedPnlUsd, "250");
  assert.deepEqual(result.realizedTrades[0].consumedLots.map(lot => lot.amount), ["100", "50"]);
  assert.deepEqual(result.lots.map(lot => lot.remainingAmount), ["0", "50"]);
});

test("partial sale, add, exit and re-entry retain independent FIFO lots", () => {
  const result = ledger([
    trade("a", "A", "BUY", 10, 10), trade("b", "A", "SELL", 5, 10),
    trade("c", "A", "BUY", 5, 15), trade("d", "A", "SELL", 10, 40),
    trade("e", "A", "BUY", 2, 20), trade("f", "A", "SELL", 2, 30),
  ]);
  assert.deepEqual(result.realizedTrades.map(t => t.costBasisUsd), ["5", "20", "20"]);
  assert.deepEqual(result.realizedTrades.map(t => t.realizedPnlUsd), ["5", "20", "10"]);
  assert.equal(result.diagnostics.verifiedSellLegs, 3);
});

test("external transfer in and unknown price propagate unknown cost", () => {
  const moved = ledger([transfer("in", "A", "IN", 10), trade("sell", "A", "SELL", 10, 50)]);
  assert.equal(moved.realizedTrades[0].costBasisUsd, null);
  assert.equal(moved.realizedTrades[0].realizedPnlUsd, null);
  assert.equal(moved.diagnostics.unknownCostLots, 1);
  const unpriced = ledger([trade("buy", "A", "BUY", 10), trade("sell", "A", "SELL", 10, 50)]);
  assert.equal(unpriced.realizedTrades[0].costBasisUsd, null);
  assert.equal(unpriced.realizedTrades[0].confidence, "UNVERIFIED");
});

test("missing buy history and truncated coverage never invent opening cost", () => {
  const missing = ledger([trade("sell", "A", "SELL", 10, 50)]);
  assert.equal(missing.realizedTrades[0].realizedPnlUsd, null);
  const partial = ledger([trade("buy", "A", "BUY", 10, 10), trade("sell", "A", "SELL", 10, 50)], false);
  assert.equal(partial.realizedTrades[0].realizedPnlUsd, null);
  assert.match(partial.realizedTrades[0].reason ?? "", /历史未完整/);
});

test("one token's unknown cost does not poison another token", () => {
  const result = ledger([
    transfer("in-a", "A", "IN", 10), trade("buy-b", "B", "BUY", 10, 20),
    trade("sell-a", "A", "SELL", 10, 100), trade("sell-b", "B", "SELL", 10, 30),
  ]);
  assert.deepEqual(result.realizedTrades.map(t => t.realizedPnlUsd), [null, "10"]);
  assert.equal(result.diagnostics.costCoverage, 0.5);
});

test("transfer out changes inventory without creating a realized sale", () => {
  const result = ledger([
    trade("buy", "A", "BUY", 10, 100), transfer("out", "A", "OUT", 5),
    trade("sell", "A", "SELL", 5, 100),
  ]);
  assert.equal(result.realizedTrades.length, 1);
  assert.equal(result.realizedTrades[0].realizedPnlUsd, null);
});

test("duplicate signatures cannot double-count a transaction", () => {
  const buy = trade("buy", "A", "BUY", 10, 100);
  const sell = trade("sell", "A", "SELL", 10, 110);
  const result = ledger([buy, buy, sell, sell]);
  assert.equal(result.lots.length, 1);
  assert.equal(result.realizedTrades.length, 1);
  assert.equal(result.realizedTrades[0].realizedPnlUsd, "10");
});

test("SOL/WSOL wrapping and stablecoin exchange are excluded from token cost lots", () => {
  const wrapped: NormalizedTransaction = { signature: "wrap", timestamp: ++clock, type: "SWAP", tokenChanges: [
    { mint: "SOL", amount: 1, direction: "OUT" },
    { mint: "So11111111111111111111111111111111111111112", amount: 1, direction: "IN" },
  ] };
  const stable: NormalizedTransaction = { signature: "stable", timestamp: ++clock, type: "SWAP", tokenChanges: [
    { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", amount: 1, direction: "OUT" },
    { mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", amount: 1, direction: "IN" },
  ] };
  assert.deepEqual(normalizeTradingEvents([wrapped, stable]), []);
});

test("multi-token swap yields distinct legs without invented per-leg USD values", () => {
  const multi: NormalizedTransaction = { signature: "multi", timestamp: ++clock, type: "SWAP", tokenChanges: [
    { mint: "SOL", amount: 1, direction: "OUT", usdValue: 100 },
    { mint: "A", amount: 10, direction: "IN" },
    { mint: "B", amount: 20, direction: "IN" },
  ] };
  const events = normalizeTradingEvents([multi]);
  assert.deepEqual(events.map(e => [e.mint, e.action, e.usdValue]), [["A", "BUY", null], ["B", "BUY", null]]);
  assert.deepEqual(events.map(e => e.quoteAmount), [null, null]);
  assert.equal(ledger([multi]).diagnostics.unknownCostLots, 2);
});

test("diagnostics separate truncated history from observed cost failures", () => {
  const truncated = ledger([trade("buy", "A", "BUY", 10, 100), trade("sell", "A", "SELL", 10, 120)], false);
  assert.equal(truncated.realizedTrades[0].failureReason, "HISTORY_TRUNCATED");
  assert.deepEqual(truncated.ledgerDiagnostics.failureReasons, { HISTORY_TRUNCATED: 1 });
  assert.deepEqual(truncated.ledgerDiagnostics.openingInventory, { knownTokens: 0, unknownTokens: 1 });
  const missing = ledger([trade("no-buy", "A", "SELL", 10, 120)]);
  assert.equal(missing.realizedTrades[0].failureReason, "AMOUNT_MISMATCH");
  assert.ok(missing.realizedTrades[0].failureReasons.includes("MISSING_BUY_EVENT"));
  assert.ok(missing.realizedTrades[0].failureReasons.includes("UNKNOWN_OPENING_INVENTORY"));
});

test("diagnostics distinguish transfer, missing price, unclassified flow and transfer out", () => {
  const inbound = ledger([transfer("in", "A", "IN", 10), trade("sell", "A", "SELL", 10, 120)]);
  assert.equal(inbound.realizedTrades[0].failureReason, "UNKNOWN_TRANSFER_IN");
  const price = ledger([trade("buy", "A", "BUY", 10), trade("sell-price", "A", "SELL", 10, 120)]);
  assert.equal(price.realizedTrades[0].failureReason, "PRICE_UNAVAILABLE");
  const unknown: NormalizedTransaction = {
    signature: "unknown", timestamp: ++clock, type: "OTHER",
    tokenChanges: [{ mint: "A", amount: 1, direction: "IN" }],
  };
  const unclassified = ledger([trade("known-buy", "A", "BUY", 10, 100), unknown,
    trade("sell-unknown", "A", "SELL", 10, 120)]);
  assert.equal(unclassified.realizedTrades[0].failureReason, "UNCLASSIFIED_EVENT");
  const outbound = ledger([trade("out-buy", "A", "BUY", 10, 100), transfer("out", "A", "OUT", 5),
    trade("out-sell", "A", "SELL", 5, 120)]);
  assert.equal(outbound.realizedTrades[0].failureReason, "TRANSFER_OUT_UNVERIFIED");
});

test("failure reason counts reconcile with unverified sells", () => {
  const result = ledger([
    trade("a-buy", "A", "BUY", 10, 100), trade("a-sell", "A", "SELL", 10, 120),
    transfer("b-in", "B", "IN", 5), trade("b-sell", "B", "SELL", 5, 50),
  ]);
  assert.equal(result.ledgerDiagnostics.totalSellLegs, 2);
  assert.equal(result.ledgerDiagnostics.verifiedSellLegs, 1);
  assert.equal(result.ledgerDiagnostics.unverifiedSellLegs, 1);
  assert.equal(Object.values(result.ledgerDiagnostics.failureReasons).reduce((a, b) => a + b, 0), 1);
  assert.equal(result.ledgerDiagnostics.sellFailures.length, 1);
  assert.equal(result.ledgerDiagnostics.affectedTokens[0].tokenAddress, "B");
});

test("a later sale inherits an earlier inventory gap without a new amount mismatch", () => {
  const result = ledger([
    trade("first-sell", "A", "SELL", 10, 100),
    trade("new-buy", "A", "BUY", 5, 50),
    trade("later-sell", "A", "SELL", 5, 60),
  ]);
  assert.equal(result.realizedTrades[0].failureReason, "AMOUNT_MISMATCH");
  assert.equal(result.realizedTrades[1].failureReason, "INHERITED_INVENTORY_GAP");
  assert.equal(result.realizedTrades[1].consumedLots.reduce((total, lot) => total + Number(lot.amount), 0), 5);
});
