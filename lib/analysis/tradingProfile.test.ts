import assert from "node:assert/strict";
import test from "node:test";
import { buildWalletBehaviorProfile } from "./behaviorFeatures";
import { buildPositionPerformance } from "./positionPerformance";
import { buildTradingProfiles } from "./tradingProfile";
import { resolveWalletProfileWithCache } from "./buildWalletProfile";
import type { NormalizedTransaction, WalletProfile } from "./types";

const DAY = 86_400;
const NOW = 1_800_000_000;

function swap(
  signature: string, daysAgo: number, mint: string, side: "BUY" | "SELL", usd?: number, amount = 10,
): NormalizedTransaction {
  return {
    signature, timestamp: NOW - daysAgo * DAY, type: "SWAP", networkFeeSol: 0.001,
    tokenChanges: [
      { mint: "SOL", amount: 1, direction: side === "BUY" ? "OUT" : "IN" },
      { mint, amount, direction: side === "BUY" ? "IN" : "OUT", usdValue: usd },
    ],
    valuation: {
      signature, timestamp: NOW - daysAgo * DAY, usdValue: usd ?? null,
      inputPriceUsd: null, outputPriceUsd: null,
      source: usd === undefined ? "UNKNOWN" : "SOL_HISTORICAL_PRICE", confidence: "LOW",
    },
  };
}

async function report(transactions: NormalizedTransaction[], historyComplete = true, dropped = 0) {
  const behavior = buildWalletBehaviorProfile(transactions, { historyComplete });
  const positionPerformance = await buildPositionPerformance(behavior, [], {
    asOfTimestamp: NOW, historyComplete, maxPositions: 0,
  });
  const wallet: WalletProfile = {
    address: "11111111111111111111111111111111",
    transactions, transactionCount: transactions.length + dropped, analyzedTransactionCount: transactions.length,
    holdings: [], positionPerformance,
    dataQuality: { historyComplete, historicalPricingStatus: "OK", pricingCoverage: 0, confidence: "LOW", degradedReasons: [] },
  };
  return buildTradingProfiles(wallet, behavior.reconstruction, NOW);
}

test("computes FIFO gross sell-leg metrics while keeping fee-net and drawdown unavailable", async () => {
  const profiles = await report([
    swap("a-buy", 40, "A", "BUY", 100),
    swap("a-add", 30, "A", "BUY", 140),
    swap("a-partial", 25, "A", "SELL", 160),
    swap("a-exit", 20, "A", "SELL", 100),
    swap("b-buy", 19, "B", "BUY", 60),
    swap("b-exit", 18, "B", "SELL", 60),
    swap("c-open", 10, "C", "BUY", 100),
  ]);
  const metrics = profiles.ALL.metrics;
  assert.equal(metrics.grossRealizedPnl.value, 20);
  assert.equal(metrics.winRate.value, 1 / 3);
  assert.equal(metrics.averageWin.value, 60);
  assert.equal(metrics.averageLoss.value, 40);
  assert.equal(metrics.profitFactor.value, 1.5);
  assert.equal(metrics.riskRewardRatio.value, 1.5);
  assert.equal(metrics.averageHoldingTime.value, 10.5 * DAY);
  assert.equal(metrics.averageBuySize.value, 100);
  assert.equal(metrics.averagePositionSize.value, 400 / 3);
  assert.equal(metrics.tokenConcentration.value, 0.6);
  assert.equal(metrics.netRealizedPnl.value, null);
  assert.equal(metrics.maximumDrawdown.value, null);
  assert.equal(metrics.winRate.availability, "AVAILABLE");
  assert.equal(metrics.winRate.status, "available");
  assert.equal(profiles["30D"].metrics.grossRealizedPnl.value, 20);
  assert.equal(profiles["30D"].metrics.averagePositionSize.value, 80);
  assert.equal(profiles["30D"].metrics.tradingFrequency.value, 6 / 30);
  assert.equal(profiles["90D"].metrics.tradingFrequency.value, 7 / 90);
});

test("distinguishes a valid zero profit factor from a zero denominator", async () => {
  const onlyLoss = await report([swap("buy", 10, "A", "BUY", 100), swap("sell", 5, "A", "SELL", 90)]);
  assert.equal(onlyLoss.ALL.metrics.profitFactor.value, 0);
  assert.equal(onlyLoss.ALL.metrics.winRate.value, 0);
  assert.equal(onlyLoss.ALL.metrics.averageWin.value, null);
  const onlyWin = await report([swap("buy", 10, "A", "BUY", 100), swap("sell", 5, "A", "SELL", 110)]);
  assert.equal(onlyWin.ALL.metrics.profitFactor.value, null);
  assert.equal(onlyWin.ALL.metrics.riskRewardRatio.value, null);
});

test("zero trading exposes true zero frequency only on a measured period", async () => {
  const profiles = await report([]);
  assert.equal(profiles.ALL.tradingStyle.id, "INSUFFICIENT_DATA");
  assert.equal(profiles.ALL.metrics.tradingFrequency.value, null);
  assert.equal(profiles["30D"].metrics.tradingFrequency.value, 0);
  assert.equal(profiles.ALL.metrics.winRate.availability, "UNAVAILABLE");
  assert.equal(profiles.ALL.dataQuality.swapPricingCoverage, null);
  assert.deepEqual(profiles.ALL.strengths, []);
});

test("missing execution prices preserve sample coverage without assuming no profit or loss", async () => {
  const profiles = await report([
    swap("a-buy", 25, "A", "BUY", 100), swap("a-sell", 20, "A", "SELL", 110),
    swap("b-buy", 15, "B", "BUY"), swap("b-sell", 10, "B", "SELL", 80),
  ]);
  const { winRate, averagePositionSize, tokenConcentration } = profiles.ALL.metrics;
  assert.deepEqual(winRate.dataQuality, { eligibleSamples: 2, measuredSamples: 1 });
  assert.equal(averagePositionSize.value, 100);
  assert.equal(tokenConcentration.availability, "PARTIAL");
  assert.equal(profiles.ALL.dataQuality.swapPricingCoverage, 0.75);
});

test("capped history can cover 30D while exposing a partial observed 90D rate", async () => {
  const profiles = await report([swap("buy", 50, "A", "BUY", 100), swap("sell", 5, "A", "SELL", 120)], false);
  assert.equal(profiles["30D"].period.covered, true);
  assert.equal(profiles["30D"].metrics.tradingFrequency.value, 1 / 30);
  assert.equal(profiles["30D"].metrics.winRate.value, null);
  assert.equal(profiles["90D"].period.covered, false);
  assert.equal(profiles["90D"].metrics.tradingFrequency.value, 2 / 50);
  assert.equal(profiles["90D"].metrics.tradingFrequency.status, "partial");
  assert.match(profiles["90D"].metrics.tradingFrequency.methodology, /50\.0000 天/);
});

test("partial history computes observed frequency and priced buy size without cost basis", async () => {
  const profiles = await report([
    swap("a-buy", 20, "A", "BUY", 100),
    swap("a-add", 15, "A", "BUY", 200),
    swap("b-buy", 10, "B", "BUY", 100),
    swap("b-unpriced", 8, "B", "BUY"),
    swap("a-sell", 2, "A", "SELL", 500),
  ], false);
  const metrics = profiles["30D"].metrics;
  assert.equal(metrics.tradingFrequency.value, 5 / 20);
  assert.equal(metrics.tradingFrequency.sampleSize, 5);
  assert.equal(metrics.tradingFrequency.status, "partial");
  assert.equal(metrics.averageBuySize.value, 400 / 3);
  assert.equal(metrics.averageBuySize.sampleSize, 3);
  assert.deepEqual(metrics.averageBuySize.dataQuality, { eligibleSamples: 4, measuredSamples: 3 });
  assert.equal(metrics.averageBuySize.status, "partial");
  assert.equal(metrics.averagePositionSize.value, null);
  assert.equal(metrics.tokenConcentration.value, 0.75);
  assert.equal(metrics.tokenConcentration.sampleSize, 3);
  assert.deepEqual(metrics.tokenConcentration.dataQuality, { eligibleSamples: 4, measuredSamples: 3 });
  assert.equal(metrics.winRate.value, null);
  assert.equal(metrics.grossRealizedPnl.value, null);
  assert.equal(metrics.netRealizedPnl.value, null);
  assert.equal(metrics.maximumDrawdown.value, null);
  for (const metric of Object.values(metrics)) {
    assert.ok(metric.reason.length > 0);
    assert.ok(metric.methodology.length > 0);
    assert.equal(metric.sampleCount, metric.sampleSize);
    assert.equal(metric.status, metric.availability.toLowerCase());
  }
});

test("invalid observation timestamps do not create a guessed frequency", async () => {
  const bad = swap("bad", 2, "A", "BUY", 100);
  bad.timestamp = Number.NaN;
  const profiles = await report([bad], false);
  assert.equal(profiles["30D"].metrics.tradingFrequency.value, null);
  assert.equal(profiles["30D"].metrics.tradingFrequency.status, "unavailable");
  assert.match(profiles["30D"].metrics.tradingFrequency.reason, /有效交易时间戳/);
  assert.equal(profiles["30D"].dataQuality.missingDatedTransactions, 1);
  assert.throws(() => buildTradingProfiles({
    address: "11111111111111111111111111111111", transactions: [], transactionCount: 0,
    analyzedTransactionCount: 0, holdings: [], dataQuality: { historyComplete: false,
      historicalPricingStatus: "OK", pricingCoverage: 0, confidence: "LOW", degradedReasons: [] },
  }, buildWalletBehaviorProfile([], { historyComplete: false }).reconstruction, Number.NaN), /valid Unix timestamp/);
});

test("an old cached analysis refreshes derived metrics without fetching wallet history again", async () => {
  const address = `metric-cache-${Date.now()}-${Math.random()}`;
  const transactions = [swap("buy", 20, "A", "BUY", 100), swap("sell", 5, "A", "SELL", 110)];
  const behavior = buildWalletBehaviorProfile(transactions, { historyComplete: false });
  const old: WalletProfile = {
    address, transactions, transactionCount: 2, analyzedTransactionCount: 2, holdings: [],
    dataQuality: { historyComplete: false, historicalPricingStatus: "OK", pricingCoverage: 0,
      confidence: "LOW", degradedReasons: [] },
  };
  old.tradingProfiles = buildTradingProfiles(old, behavior.reconstruction, NOW);
  for (const period of Object.values(old.tradingProfiles)) {
    delete (period.metrics as Partial<typeof period.metrics>).averageBuySize;
    for (const metric of Object.values(period.metrics)) {
      delete (metric as Partial<typeof metric>).status;
      delete (metric as Partial<typeof metric>).sampleCount;
    }
  }
  let builds = 0;
  const build = async () => { builds++; return old; };
  await resolveWalletProfileWithCache(address, build);
  const restored = await resolveWalletProfileWithCache(address, build);
  assert.equal(builds, 1);
  assert.equal(restored.tradingProfiles?.["30D"].metrics.averageBuySize.value, 100);
  assert.equal(restored.tradingProfiles?.["30D"].metrics.tradingFrequency.status, "partial");
  assert.equal(restored.tradingProfiles?.["30D"].metrics.tradingFrequency.sampleCount, 2);
});

test("holding time uses trusted ledger timestamps without a position-price report", () => {
  const transactions = [swap("buy", 10, "A", "BUY", 100), swap("sell", 3, "A", "SELL", 120)];
  const reconstruction = buildWalletBehaviorProfile(transactions, { historyComplete: true }).reconstruction;
  const profile: WalletProfile = {
    address: "11111111111111111111111111111111", transactions,
    transactionCount: 2, analyzedTransactionCount: 2, holdings: [],
    dataQuality: { historyComplete: true, historicalPricingStatus: "OK", pricingCoverage: 0,
      confidence: "LOW", degradedReasons: [] },
  };
  const metrics = buildTradingProfiles(profile, reconstruction, NOW)["30D"].metrics;
  assert.equal(metrics.averageHoldingTime.value, 7 * DAY);
  assert.equal(metrics.averageHoldingTime.status, "available");
  assert.equal(metrics.averagePositionSize.value, null);
});

test("drops uncertain cost basis after non-swap asset flows and detects omitted records", async () => {
  const trades = [swap("buy", 20, "A", "BUY", 100), swap("sell", 5, "A", "SELL", 120)];
  const profiles = await report([
    ...trades,
    { signature: "transfer", timestamp: NOW - 10 * DAY, type: "TRANSFER", tokenChanges: [{ mint: "A", amount: 1, direction: "IN" }] },
  ]);
  assert.equal(profiles.ALL.metrics.grossRealizedPnl.value, null);
  const dropped = await report(trades, true, 1);
  assert.equal(dropped.ALL.dataQuality.missingDatedTransactions, 1);
  assert.equal(dropped.ALL.period.covered, false);
});

test("unknown transfer cost in one token leaves another token's FIFO PnL measurable", async () => {
  const profiles = await report([
    { signature: "external-a", timestamp: NOW - 20 * DAY, type: "TRANSFER",
      tokenChanges: [{ mint: "A", amount: 10, direction: "IN" }] },
    swap("buy-b", 15, "B", "BUY", 100),
    swap("sell-a", 10, "A", "SELL", 120),
    swap("sell-b", 5, "B", "SELL", 130),
  ]);
  const gross = profiles.ALL.metrics.grossRealizedPnl;
  assert.equal(gross.value, 30);
  assert.equal(gross.status, "partial");
  assert.deepEqual(gross.dataQuality, { eligibleSamples: 2, measuredSamples: 1 });
  assert.equal(profiles.ALL.dataQuality.costDiagnostics?.verifiedSellLegs, 1);
  assert.equal(profiles.ALL.dataQuality.costDiagnostics?.unverifiedSellLegs, 1);
});

test("holding style and weakness cite evidence from the same measured period", async () => {
  const trades = Array.from({ length: 5 }, (_, index) => [
    swap(`buy-${index}`, 70 - index * 13, "A", "BUY", 100),
    swap(`sell-${index}`, 63 - index * 13, "A", "SELL", 120),
  ]).flat();
  const { ALL } = await report(trades);
  assert.equal(ALL.tradingStyle.id, "HOLDING");
  assert.equal(ALL.weaknesses[0].label, "Concentrated buying");
  for (const id of [...ALL.tradingStyle.evidenceIds, ...ALL.weaknesses[0].evidenceIds]) {
    assert.ok(ALL.evidence.some((evidence) => evidence.id === id));
  }
});
