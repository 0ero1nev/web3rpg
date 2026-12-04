import assert from "node:assert/strict";
import test from "node:test";
import { buildInventoryProvenance, buildOpeningInventory, normalizeTransferEvents } from "./inventoryProvenance";
import { normalizeTradingEvents } from "./normalizeTradingEvents";
import { reconstructFifoCostLedger } from "./fifoCostLedger";
import { normalizeTransactions } from "./normalizeTransactions";
import type { NormalizedTransaction } from "./types";

const wallet = "WalletOwner11111111111111111111111111111111";
const mint = "TokenMint111111111111111111111111111111111";
const transfer = (signature: string, fromOwner: string | null, toOwner: string | null, amount = 5): NormalizedTransaction => ({
  signature, timestamp: 100, slot: 10, type: "TRANSFER",
  tokenChanges: [{ mint, amount, direction: "IN" }],
  tokenTransfers: [{ mint, tokenAmount: amount, fromTokenAccount: "SourceATA",
    toTokenAccount: "DestinationATA", fromUserAccount: fromOwner, toUserAccount: toOwner }],
  transferInstructions: [{ programId: "TokenProgram", innerInstructions: [{ programId: "InnerTokenProgram" }] }],
});

test("external incoming transfer retains actual owner/account and never invents acquisition cost", () => {
  const transaction = transfer("incoming", "SourceOwner", wallet);
  const [physical] = normalizeTransferEvents([transaction], wallet);
  assert.equal(physical.transferType, "external_in");
  assert.equal(physical.confidence, "high");
  assert.equal(physical.sourceOwner, "SourceOwner");
  assert.equal(physical.sourceTokenAccount, "SourceATA");
  assert.equal(physical.destinationOwner, wallet);
  assert.equal(physical.innerInstructionCount, 1);
  assert.equal(physical.balanceChangeMatched, true);
  const trading = normalizeTradingEvents([transaction]);
  assert.equal(trading[0].action, "TRANSFER_IN");
  const [provenance] = buildInventoryProvenance(trading, [physical]);
  assert.deepEqual([provenance.sourceType, provenance.sourceWallet, provenance.costBasisUsd, provenance.costStatus],
    ["external_transfer", "SourceOwner", null, "unknown"]);
  assert.equal(reconstructFifoCostLedger(trading, true).lots[0].confidence, "UNKNOWN");
});

test("internal owner movement is not a buy and carries no wallet net amount", () => {
  const transaction = transfer("internal", wallet, wallet);
  transaction.tokenChanges = [];
  const [physical] = normalizeTransferEvents([transaction], wallet);
  assert.equal(physical.transferType, "internal");
  assert.deepEqual(normalizeTradingEvents([transaction]), []);
  assert.equal(reconstructFifoCostLedger([], true).lots.length, 0);
});

test("a separately verified controlled owner is internal, but its cost remains unknown", () => {
  const transaction = transfer("verified-owner", "OtherVerifiedOwner", wallet);
  const [physical] = normalizeTransferEvents([transaction], wallet, new Set(["OtherVerifiedOwner"]));
  assert.equal(physical.transferType, "internal");
  const [provenance] = buildInventoryProvenance(normalizeTradingEvents([transaction]), [physical]);
  assert.deepEqual([provenance.sourceType, provenance.sourceWallet, provenance.costBasisUsd],
    ["internal_transfer", "OtherVerifiedOwner", null]);
  assert.equal(normalizeTransferEvents([transaction], wallet)[0].transferType, "external_in");
});

test("outbound transfer is not a sell and missing token-account evidence remains unknown", () => {
  const outbound = transfer("outbound", wallet, "OtherOwner");
  outbound.tokenChanges[0].direction = "OUT";
  assert.equal(normalizeTransferEvents([outbound], wallet)[0].transferType, "external_out");
  assert.equal(normalizeTradingEvents([outbound])[0].action, "TRANSFER_OUT");
  outbound.tokenTransfers![0].fromTokenAccount = null;
  assert.equal(normalizeTransferEvents([outbound], wallet)[0].transferType, "unknown");
});

test("missing owner or mismatched wallet balance remains unknown", () => {
  const noOwner = transfer("missing-owner", null, wallet);
  const mismatch = transfer("mismatch", "SourceOwner", wallet);
  mismatch.tokenChanges[0].amount = 4;
  assert.equal(normalizeTransferEvents([noOwner], wallet)[0].transferType, "unknown");
  const [physical] = normalizeTransferEvents([mismatch], wallet);
  assert.equal(physical.transferType, "unknown");
  assert.equal(physical.balanceChangeMatched, false);
  assert.equal(buildInventoryProvenance(normalizeTradingEvents([mismatch]), [physical])[0].sourceType, "unknown");
});

test("opening inventory is unknown while history is truncated, even after a visible buy", () => {
  const buy: NormalizedTransaction = { signature: "buy", timestamp: 100, type: "SWAP", tokenChanges: [
    { mint: "SOL", amount: 1, direction: "OUT" }, { mint, amount: 5, direction: "IN", usdValue: 10 },
  ] };
  const events = normalizeTradingEvents([buy]);
  assert.deepEqual(buildOpeningInventory(events, false).map(item => [item.amount, item.status]), [[null, "unknown"]]);
  assert.deepEqual(buildOpeningInventory(events, true).map(item => [item.amount, item.status]), [["0", "verified_zero"]]);
  assert.equal(buildInventoryProvenance(events, [])[0].costBasisUsd, "10");
  assert.equal(buildInventoryProvenance(events, [])[0].costStatus, "verified");
});

test("slot order overrides signature order for same-second FIFO, without altering the formula", () => {
  const buy: NormalizedTransaction = { signature: "z-buy", timestamp: 100, slot: 1, type: "SWAP", tokenChanges: [
    { mint: "SOL", amount: 1, direction: "OUT" }, { mint, amount: 5, direction: "IN", usdValue: 10 },
  ] };
  const sell: NormalizedTransaction = { signature: "a-sell", timestamp: 100, slot: 2, type: "SWAP", tokenChanges: [
    { mint: "SOL", amount: 1, direction: "IN" }, { mint, amount: 5, direction: "OUT", usdValue: 20 },
  ] };
  const events = normalizeTradingEvents([sell, buy]);
  assert.deepEqual(events.map(item => item.signature), ["z-buy", "a-sell"]);
  assert.equal(reconstructFifoCostLedger(events, true).realizedTrades[0].realizedPnlUsd, "10");
});

test("opposing movements in the same transaction stay unclassified without instruction ordering", () => {
  const [transaction] = normalizeTransactions([{ signature: "mixed", timestamp: 100, type: "SWAP", balanceChanges: [
    { mint, amount: 10 }, { mint, amount: -5 }, { mint: "SOL", amount: -1 },
  ] }], []);
  assert.deepEqual(transaction.ambiguousTokenMints, [mint]);
  assert.equal(normalizeTradingEvents([transaction])[0].action, "UNKNOWN_FLOW");
  assert.equal(reconstructFifoCostLedger(normalizeTradingEvents([transaction]), true).realizedTrades.length, 0);
});
