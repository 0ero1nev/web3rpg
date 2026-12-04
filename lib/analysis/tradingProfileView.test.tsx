import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TradingProfileView } from "@/components/TradingProfileView";
import { reconstructPositions } from "./reconstructPositions";
import { buildTradingProfiles } from "./tradingProfile";
import type { NormalizedTransaction } from "./types";

test("renders all six sections, readable unavailable metrics, and genuine zero activity", () => {
  const profiles = buildTradingProfiles({
    address: "11111111111111111111111111111111",
    transactionCount: 0, analyzedTransactionCount: 0, holdings: [], transactions: [],
    dataQuality: { historyComplete: true, pricingCoverage: 0, confidence: "LOW", historicalPricingStatus: "OK", degradedReasons: [] },
  }, reconstructPositions([], { historyComplete: true }), 1_800_000_000);
  const html = renderToStaticMarkup(<TradingProfileView profiles={profiles} />);
  for (const heading of ["交易风格", "表现指标", "交易行为", "优势", "弱点", "数据质量"]) {
    assert.match(html, new RegExp(`<h3>${heading}</h3>`));
  }
  assert.match(html, /<dt>胜率<\/dt><dd>暂无数据<\/dd>/);
  assert.match(html, /<dt>最大回撤<\/dt><dd>暂无数据<\/dd>/);
  assert.match(html, /<dt>交易频率<\/dt><dd>0 笔\/天<\/dd>/);
  assert.match(html, /<dt>平均买入金额<\/dt>/);
  assert.match(html, /<dt>平均持仓投入<\/dt>/);
  assert.match(html, /计算口径与状态原因/);
  assert.match(html, /<option value="90D">最近 90 天<\/option>/);
  assert.match(html, /数据不足/);
});

test("a v1 cached Persona without trading data can still display a helpful empty state", () => {
  assert.match(renderToStaticMarkup(<TradingProfileView />), /这份缓存结果暂无交易画像/);
});

test("explains why priced swaps do not provide reliable realized PnL after history is capped", () => {
  const now = 1_800_000_000;
  const transactions: NormalizedTransaction[] = [
    { signature: "buy", timestamp: now - 10 * 86_400, type: "SWAP", tokenChanges: [
      { mint: "SOL", direction: "OUT", amount: 1 }, { mint: "token", direction: "IN", amount: 10, usdValue: 100 },
    ], valuation: { signature: "buy", timestamp: now - 10 * 86_400, usdValue: 100,
      inputPriceUsd: null, outputPriceUsd: null, source: "SOL_HISTORICAL_PRICE", confidence: "LOW" } },
    { signature: "sell", timestamp: now - 5 * 86_400, type: "SWAP", tokenChanges: [
      { mint: "SOL", direction: "IN", amount: 1 }, { mint: "token", direction: "OUT", amount: 10, usdValue: 110 },
    ], valuation: { signature: "sell", timestamp: now - 5 * 86_400, usdValue: 110,
      inputPriceUsd: null, outputPriceUsd: null, source: "SOL_HISTORICAL_PRICE", confidence: "LOW" } },
  ];
  const profiles = buildTradingProfiles({
    address: "11111111111111111111111111111111", transactionCount: 2, analyzedTransactionCount: 2,
    transactions, holdings: [],
    dataQuality: { historyComplete: false, pricingCoverage: 0, confidence: "LOW", historicalPricingStatus: "OK", degradedReasons: [] },
    analysis_diagnostics: {
      totalSignaturesAvailable: null, totalTransactionsFetched: 2, totalPagesFetched: 1,
      paginationComplete: false, paginationStopReason: "MAX_TRANSACTIONS", oldestTransactionTimestamp: transactions[0].timestamp,
      newestTransactionTimestamp: transactions[1].timestamp, duplicateTransactions: 0, failedTransactionFetches: 0,
      historyWindowStart: null, historyWindowEnd: null, missingTransactionData: 0,
      historyLimit: 2, historyComplete: false,
      stages: { fetched: 2, normalized: 2, classifiedSwap: 2, qualifyingSwap: 2, valuedSwap: 2 },
      failureReasons: { history_window_capped_or_incomplete: 1 },
    },
  }, reconstructPositions(transactions, { historyComplete: false }), now);
  const html = renderToStaticMarkup(<TradingProfileView profiles={profiles} />);
  assert.match(html, /读取 2 笔交易，识别 2 笔 Swap，其中 2 笔有成交价格/);
  assert.match(html, /达到 2 笔读取上限/);
  assert.match(html, /已识别 1 笔卖出，其中 0 笔具备可确认的持仓成本/);
  assert.match(html, /交易频率按实际已观察区间计算，并标为部分覆盖/);
  assert.match(html, /trading-status-partial/);
});
