import type { PositionReconstruction } from "./behaviorTypes";
import Decimal from "decimal.js";
import type { WalletProfile } from "./types";
import { normalizeTradingEvents } from "./normalizeTradingEvents";
import { reconstructFifoCostLedger, type FifoLedger } from "./fifoCostLedger";
import {
  TRADING_METRIC_LABELS,
  type TradingEvidence,
  type TradingFinding,
  type TradingMetric,
  type TradingMetricId,
  type TradingProfiles,
  type TradingWindow,
} from "./tradingProfileTypes";

const DAY = 86_400;
const GROSS = "Uses gross execution values. Wallet-attributable USD fees are unavailable, so fee-net results cannot be calculated.";
const INCOMPLETE = "The requested period is not fully covered by dated transactions.";
const BASIS = "Reliable cost basis and position lifecycles require complete dated wallet history.";
const TRACKING = "Unpriced or uncertain samples, including assets with movements outside reconstructed swaps, are excluded.";

const finite = (value: number | null | undefined): value is number =>
  typeof value === "number" && Number.isFinite(value);
const validTimestamp = (value: number) => Number.isFinite(value) && value > 0;
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const average = (values: number[]) => values.length ? sum(values) / values.length : null;
const decimalSum = (values: Decimal[]) => values.reduce((total, value) => total.plus(value), new Decimal(0));
const decimalAverage = (values: Decimal[]) => values.length ? decimalSum(values).div(values.length) : null;
const numeric = (value: Decimal | null) => value?.isFinite() && Number.isFinite(value.toNumber()) ? value.toNumber() : null;
const iso = (timestamp: number) => new Date(timestamp * 1000).toISOString();
const METHODS: Record<TradingMetricId, string> = {
  winRate: "毛已实现盈亏大于零的卖出腿数 ÷ 可确认成本的卖出腿数；持平卖出计入分母。",
  profitFactor: "盈利卖出腿的毛盈利总额 ÷ 亏损卖出腿的毛亏损绝对值总额。",
  averageWin: "盈利卖出腿的毛盈利总额 ÷ 盈利卖出腿数。",
  averageLoss: "亏损卖出腿的毛亏损绝对值总额 ÷ 亏损卖出腿数。",
  riskRewardRatio: "平均毛盈利 ÷ 平均毛亏损；这是已实现盈亏比，不是计划交易的风险收益比。",
  maximumDrawdown: "需要按资金流调整后的钱包权益曲线，计算历史峰值到其后谷值的最大跌幅。",
  averageHoldingTime: "在所选周期内完整退出、且起点可确认的持仓，逐笔计算退出时间减开仓时间后取平均。",
  tradingFrequency: "有效 Swap 笔数 ÷ 实际观测天数；不完整周期从最早已读取的有效交易时间开始计时。",
  averageBuySize: "所选周期内有正数美元成交额的非报价资产买入腿总额 ÷ 这些买入腿数；加仓也计入。",
  averagePositionSize: "在所选周期内开立、且生命周期可确认的持仓，其开仓及后续加仓美元投入取平均。",
  tokenConcentration: "单一非报价代币的最大已估值买入美元总额 ÷ 所有已估值非报价代币买入美元总额；不含卖出和当前持仓。",
  grossRealizedPnl: "可确认成本的卖出腿，逐笔以美元卖出收入减 FIFO 买入批次成本，再求和；未扣费用。",
  netRealizedPnl: "毛已实现盈亏减去可归属到卖出和成本基础的美元手续费。",
};

export function buildTradingProfiles(
  profile: WalletProfile,
  reconstruction: PositionReconstruction,
  asOf: number,
  preparedLedger?: FifoLedger,
): TradingProfiles {
  if (!validTimestamp(asOf)) throw new RangeError("Trading profile cutoff must be a valid Unix timestamp.");
  const transactions = profile.transactions.filter(({ timestamp }) => validTimestamp(timestamp) && timestamp <= asOf);
  const observedStart = transactions.length
    ? Math.min(...transactions.map(({ timestamp }) => timestamp))
    : null;
  const missingDatedTransactions = Math.max(0, profile.transactionCount - transactions.length);
  const complete = profile.dataQuality.historyComplete && missingDatedTransactions === 0;
  const fifo = preparedLedger ?? reconstructFifoCostLedger(normalizeTradingEvents(transactions), complete);
  const qualifying = new Set(reconstruction.qualifyingSwaps.map(({ signature }) => signature));
  const externalMints = new Set(transactions
    .filter(({ signature }) => !qualifying.has(signature))
    .flatMap(({ tokenChanges }) => tokenChanges.map(({ mint }) => mint)));
  const trustedMints = new Set(reconstruction.ledgers
    .filter((ledger) => complete && !ledger.trackingStateUnknown && !ledger.openingStateUnknown && !externalMints.has(ledger.mint))
    .map(({ mint }) => mint));
  const buys = reconstruction.ledgers.flatMap((ledger) => ledger.buys);
  const sells = reconstruction.ledgers.flatMap((ledger) => ledger.sells);
  const positions = profile.positionPerformance?.positions;

  function build(id: TradingWindow["id"]) {
    const start = id === "ALL" ? observedStart : asOf - (id === "30D" ? 30 : 90) * DAY;
    const covered = complete || (id !== "ALL" && missingDatedTransactions === 0
      && (!profile.analysis_diagnostics || ((profile.analysis_diagnostics.historyWindowEnd === null
        || profile.analysis_diagnostics.historyWindowEnd >= asOf) && profile.analysis_diagnostics.missingTransactionData === 0
        && (profile.analysis_diagnostics.paginationComplete
          || ["MAX_TRANSACTIONS", "MAX_PAGES"].includes(profile.analysis_diagnostics.paginationStopReason))))
      && observedStart !== null && start !== null && observedStart < start);
    const period: TradingWindow = {
      id, startAt: start === null ? null : iso(start), endAt: iso(asOf),
      observedFrom: observedStart === null ? null : iso(observedStart), covered,
    };
    const inPeriod = (timestamp: number) => validTimestamp(timestamp) && start !== null && timestamp >= start && timestamp <= asOf;
    const observationStart = covered ? start : observedStart === null ? null
      : start === null ? observedStart : Math.max(start, observedStart);
    const durationDays = observationStart === null ? 0 : (asOf - observationStart) / DAY;
    const swaps = reconstruction.qualifyingSwaps.filter(({ timestamp }) => inPeriod(timestamp));
    const periodBuys = buys.filter(({ timestamp }) => inPeriod(timestamp));
    const periodSells = sells.filter(({ timestamp }) => inPeriod(timestamp));
    const periodTrades = fifo.realizedTrades.filter(trade => inPeriod(trade.timestamp));
    const pnl = periodTrades.flatMap(trade => trade.realizedPnlUsd === null ? [] : [new Decimal(trade.realizedPnlUsd)]);
    const pnlUnavailable = periodTrades.length === 0 ? "所选周期没有可分析的卖出腿。"
      : !complete ? "钱包历史未完整覆盖，无法验证卖出腿的期初库存和买入成本。"
        : "卖出腿缺少可验证的 FIFO 买入批次成本或美元成交额，或代币存在兑换以外的资产变动。";
    const wins = pnl.filter((value) => value.gt(0));
    const losses = pnl.filter((value) => value.lt(0)).map((value) => value.neg());
    const averageWin = decimalAverage(wins);
    const averageLoss = decimalAverage(losses);
    const closed = reconstruction.ledgers.flatMap((ledger) => ledger.holdingPeriods.flatMap((holding) =>
      holding.closedAt !== undefined && inPeriod(holding.closedAt)
        ? [{ mint: ledger.mint, holding }] : []));
    const holdingTimes = closed.flatMap(({ mint, holding }) =>
      trustedMints.has(mint) && !holding.openingStateUnknown && finite(holding.durationSeconds)
        ? [holding.durationSeconds] : []);
    const opened = positions?.filter(({ openedAt }) => inPeriod(openedAt)) ?? [];
    const entrySizes = opened.flatMap(({ mint, entryValueUsd }) =>
      trustedMints.has(mint) && finite(entryValueUsd) && entryValueUsd > 0 ? [new Decimal(entryValueUsd)] : []);
    const buysByMint = new Map<string, Decimal>();
    let pricedBuys = 0;
    let pricedBuyNotional = new Decimal(0);
    for (const buy of periodBuys) {
      if (!finite(buy.usdValue) || buy.usdValue <= 0) continue;
      const value = new Decimal(buy.usdValue);
      buysByMint.set(buy.mint, (buysByMint.get(buy.mint) ?? new Decimal(0)).plus(value));
      pricedBuys++;
      pricedBuyNotional = pricedBuyNotional.plus(value);
    }
    const buyTotals = [...buysByMint.values()];
    const totalBuyNotional = decimalSum(buyTotals);

    function metric(
      id: TradingMetricId,
      value: number | null, unit: TradingMetric["unit"], measured: number, eligible: number,
      unavailableReason: string, limitations: string[] = [], sampleSize = measured,
    ): TradingMetric {
      const measuredValue = finite(value) ? value : null;
      const status: TradingMetric["status"] = measuredValue === null ? "unavailable"
        : !covered || measured < eligible ? "partial" : "available";
      return {
        value: measuredValue, unit, sampleCount: sampleSize, sampleSize, period,
        status, availability: status.toUpperCase() as TradingMetric["availability"],
        reason: status === "unavailable" ? unavailableReason : status === "partial"
          ? [!covered ? "所选周期未完整覆盖，仅能描述已观察区间。" : "",
            measured < eligible ? `${eligible} 个应计样本中仅 ${measured} 个可计算。` : ""].filter(Boolean).join(" ")
          : "所选周期和应计样本均已完整覆盖。",
        methodology: METHODS[id],
        dataQuality: { eligibleSamples: eligible, measuredSamples: measured },
        limitations: [
          ...(!covered ? [INCOMPLETE] : []),
          ...limitations,
          ...(measured < eligible ? [TRACKING] : []),
        ],
      };
    }
    const pnlMetric = (id: TradingMetricId, value: number | null, unit: TradingMetric["unit"], absent: string, sampleSize = pnl.length) =>
      metric(id, value, unit, pnl.length, periodTrades.length, absent, [
        GROSS, ...(!complete ? [BASIS] : []), ...(value === null ? [absent] : []),
      ], sampleSize);
    const frequency = durationDays > 0 ? swaps.length / durationDays : null;
    const frequencyReason = observationStart === null ? "没有可确定观测起点的有效交易时间戳。"
      : durationDays <= 0 ? "观测起点与截止时间相同，实际观测时长为零。" : "";
    const metrics: TradingProfiles["ALL"]["metrics"] = {
      winRate: pnlMetric("winRate", pnl.length ? wins.length / pnl.length : null, "fraction", pnlUnavailable),
      profitFactor: pnlMetric("profitFactor", losses.length ? numeric(decimalSum(wins).div(decimalSum(losses))) : null, "multiple",
        pnl.length ? "可确认的卖出腿没有毛亏损，分母为零。" : pnlUnavailable),
      averageWin: pnlMetric("averageWin", numeric(averageWin), "USD", pnl.length ? "可确认的卖出腿没有毛盈利。" : pnlUnavailable, wins.length),
      averageLoss: pnlMetric("averageLoss", numeric(averageLoss), "USD", pnl.length ? "可确认的卖出腿没有毛亏损。" : pnlUnavailable, losses.length),
      riskRewardRatio: pnlMetric("riskRewardRatio", averageWin !== null && averageLoss !== null ? numeric(averageWin.div(averageLoss)) : null,
        "multiple", pnl.length ? "需要同时有毛盈利与毛亏损卖出腿。" : pnlUnavailable),
      maximumDrawdown: metric("maximumDrawdown", null, "fraction", 0, 0, "A cash-flow-adjusted wallet equity curve is unavailable.", ["A cash-flow-adjusted wallet equity curve is unavailable."]),
      averageHoldingTime: metric("averageHoldingTime", average(holdingTimes), "seconds", holdingTimes.length, closed.length,
        closed.length === 0 ? "所选周期没有已完整退出的持仓。" : "已退出持仓的开仓时间或资产流水无法验证。", [
        ...(!complete ? [BASIS] : []), ...(!holdingTimes.length ? ["No reliable completed position lifecycles."] : []),
      ]),
      tradingFrequency: metric("tradingFrequency", frequency, "swaps/day", swaps.length, swaps.length,
        frequencyReason, durationDays <= 0 ? [frequencyReason] : []),
      averageBuySize: metric("averageBuySize", pricedBuys ? numeric(pricedBuyNotional.div(pricedBuys)) : null,
        "USD", pricedBuys, periodBuys.length,
        periodBuys.length ? "已观察买入腿缺少有效的正数美元成交额。" : "所选周期没有非报价资产买入腿。",
        pricedBuys ? [] : ["No valued non-quote buy legs."]),
      averagePositionSize: metric("averagePositionSize", numeric(decimalAverage(entrySizes)), "USD", entrySizes.length, opened.length,
        opened.length === 0 ? "所选周期没有可重建的开仓持仓。" : "开仓及后续加仓的美元投入或持仓起点无法验证。", [
        GROSS, ...(!complete ? [BASIS] : []), ...(!entrySizes.length ? ["No reliable valued position entries."] : []),
      ], entrySizes.length),
      tokenConcentration: metric("tokenConcentration", totalBuyNotional.gt(0) ? numeric(Decimal.max(...buyTotals).div(totalBuyNotional)) : null,
        "fraction", pricedBuys, periodBuys.length,
        periodBuys.length ? "买入腿没有可用的正数美元成交额。" : "所选周期没有非报价资产买入腿。",
        pricedBuys ? [] : ["No valued non-quote acquisitions."]),
      grossRealizedPnl: pnlMetric("grossRealizedPnl", pnl.length ? numeric(decimalSum(pnl)) : null, "USD", pnlUnavailable),
      netRealizedPnl: metric("netRealizedPnl", null, "USD", 0, periodTrades.length,
        "缺少可归属到钱包的美元手续费，无法可靠计算扣费后盈亏。", [GROSS]),
    };
    if (observationStart !== null && durationDays > 0) {
      metrics.tradingFrequency.methodology += ` 实际区间：${iso(observationStart)} 至 ${iso(asOf)}，${durationDays.toFixed(4)} 天。`;
    }

    const evidence: TradingEvidence[] = (Object.keys(metrics) as TradingMetricId[]).flatMap((key) => {
      const measured = metrics[key];
      return measured.value === null ? [] : [{
        id: key, label: TRADING_METRIC_LABELS[key], value: measured.value, unit: measured.unit,
      }];
    });
    function count(id: string, label: string, value: number): string {
      evidence.push({ id, label, value, unit: "count" });
      return id;
    }
    const events = [...periodBuys, ...periodSells];
    const behaviorPatterns: TradingFinding[] = [{
      label: "Observed swap activity", description: "Qualifying swaps and distinct non-quote assets in the observed sample.",
      evidenceIds: [count("swaps", "Observed swaps", swaps.length), count("tokens", "Distinct traded tokens", new Set(events.map(({ mint }) => mint)).size)],
    }, {
      label: "Position actions", description: "Adds, partial sells and re-entries recognized by the position ledger.",
      evidenceIds: (["ADD", "PARTIAL_SELL", "RE_ENTRY"] as const).map((type, index) =>
        count(type, ["Adds", "Partial sells", "Re-entries"][index], events.filter(({ eventType }) => eventType === type).length)),
    }];
    const frequencyForStyle = covered ? metrics.tradingFrequency.value : null;
    const hold = metrics.averageHoldingTime.value;
    let tradingStyle: TradingProfiles["ALL"]["tradingStyle"];
    if (!covered || durationDays < 1 || frequencyForStyle === null || swaps.length < 5) {
      tradingStyle = { id: "INSUFFICIENT_DATA", label: "Insufficient data",
        description: "Style requires a covered window of at least one day and five observed swaps.", evidenceIds: ["swaps"] };
    } else if (metrics.averageHoldingTime.availability === "AVAILABLE" && holdingTimes.length >= 3 && hold !== null && hold >= 7 * DAY) {
      tradingStyle = { id: "HOLDING", label: "Holding-oriented",
        description: "At least three measured positions closed after an average holding time of seven days or more.", evidenceIds: ["averageHoldingTime"] };
    } else if (frequencyForStyle >= 2) {
      tradingStyle = { id: "ACTIVE", label: "Active trader",
        description: "The period averages at least two qualifying swaps per day.", evidenceIds: ["tradingFrequency"] };
    } else {
      tradingStyle = { id: "MIXED", label: "Mixed activity",
        description: "Observed activity does not meet the frequency or measured holding-time thresholds.", evidenceIds: ["swaps", "tradingFrequency"] };
    }

    const strengths: TradingFinding[] = [];
    const weaknesses: TradingFinding[] = [];
    const concentration = metrics.tokenConcentration;
    if (concentration.availability === "AVAILABLE" && concentration.sampleSize >= 5 && concentration.value !== null) {
      if (concentration.value <= 0.4) strengths.push({
        label: "Spread-out buying", description: "The largest token accounts for at most 40% of valued acquisition notional.",
        evidenceIds: ["tokenConcentration"],
      });
      if (concentration.value >= 0.7) weaknesses.push({
        label: "Concentrated buying", description: "One token accounts for at least 70% of valued acquisition notional.",
        evidenceIds: ["tokenConcentration"],
      });
    }
    const payoff = metrics.riskRewardRatio.value;
    if (covered && pnl.length === periodSells.length && wins.length >= 3 && losses.length >= 3 && payoff !== null) {
      if (payoff >= 1.5) strengths.push({
        label: "Larger gross wins", description: "Measured gross wins average at least 1.5 times the size of gross losses.",
        evidenceIds: ["riskRewardRatio", "averageWin", "averageLoss"],
      });
      if (payoff <= 0.67) weaknesses.push({
        label: "Larger gross losses", description: "Measured gross wins average at most 0.67 times the size of gross losses.",
        evidenceIds: ["riskRewardRatio", "averageWin", "averageLoss"],
      });
    }
    return {
      walletAddress: profile.address, period, tradingStyle, strengths, weaknesses, behaviorPatterns, metrics,
      dataQuality: {
        historyComplete: profile.dataQuality.historyComplete, missingDatedTransactions,
        historicalPricingStatus: profile.dataQuality.historicalPricingStatus, observedSwaps: swaps.length,
        swapPricingCoverage: swaps.length ? swaps.filter(({ valuation }) => finite(valuation?.usdValue)).length / swaps.length : null,
        feeTreatment: "GROSS_ONLY" as const,
        costDiagnostics: {
          ...fifo.diagnostics,
          totalSellLegs: periodTrades.length,
          verifiedSellLegs: pnl.length,
          unverifiedSellLegs: periodTrades.length - pnl.length,
          costCoverage: periodTrades.length ? pnl.length / periodTrades.length : null,
        },
        ...(profile.analysis_diagnostics ? { historyDiagnostics: {
          fetched: profile.analysis_diagnostics.stages.fetched,
          qualifyingSwap: profile.analysis_diagnostics.stages.qualifyingSwap,
          valuedSwap: profile.analysis_diagnostics.stages.valuedSwap,
          historyLimit: profile.analysis_diagnostics.historyLimit,
          stopReason: profile.analysis_diagnostics.paginationStopReason,
          oldestTransactionTimestamp: profile.analysis_diagnostics.oldestTransactionTimestamp,
          pagesFetched: profile.analysis_diagnostics.totalPagesFetched,
          isTruncated: profile.analysis_diagnostics.isTruncated,
          hasGaps: profile.analysis_diagnostics.hasGaps,
          fetchStatus: profile.analysis_diagnostics.fetchStatus,
        } } : {}),
        limitations: [
          ...(!covered ? [INCOMPLETE] : []),
          ...(!complete ? [BASIS, "Position action labels may change with missing opening inventory."] : []),
          ...(profile.dataQuality.historicalPricingStatus !== "OK" ? ["Some historical execution prices could not be resolved."] : []),
          GROSS,
        ],
      },
      evidence, generatedAt: iso(asOf),
    };
  }

  return { "30D": build("30D"), "90D": build("90D"), ALL: build("ALL") };
}
