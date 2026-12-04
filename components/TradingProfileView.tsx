"use client";

import { useId, useState } from "react";
import { personaText } from "@/lib/persona/zhDisplay";
import {
  TRADING_METRIC_LABELS,
  TRADING_PERIODS,
  type TradingEvidence,
  type TradingFinding,
  type TradingMetricId,
  type TradingPeriod,
  type TradingProfiles,
} from "@/lib/analysis/tradingProfileTypes";

const periodLabels = { "30D": "最近 30 天", "90D": "最近 90 天", ALL: "全部已观察历史" };
const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const currency = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "USD" });
const date = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeZone: "UTC" });
const statusLabels = { available: "可用", partial: "部分覆盖", unavailable: "不可用" } as const;

function displayValue(value: number, unit: TradingEvidence["unit"]) {
  switch (unit) {
    case "USD": return currency.format(value);
    case "fraction": return `${decimal.format(value * 100)}%`;
    case "multiple": return `${decimal.format(value)}×`;
    case "seconds": return value >= 86_400
      ? `${decimal.format(value / 86_400)} 天`
      : value >= 3600 ? `${decimal.format(value / 3600)} 小时` : `${decimal.format(value / 60)} 分钟`;
    case "swaps/day": return `${decimal.format(value)} 笔/天`;
    default: return decimal.format(value);
  }
}

function Findings({ items, empty, evidence }: {
  items: TradingFinding[]; empty?: string; evidence: Map<string, TradingEvidence>;
}) {
  if (!items.length) return <p>{empty}</p>;
  return <ul className="trading-findings">{items.map((item) => <li key={item.label}>
    <strong>{personaText(item.label)}</strong>
    <p>{personaText(item.description)}</p>
    <ul className="trading-evidence">{item.evidenceIds.map((id) => {
      const item = evidence.get(id);
      return item && <li key={id}>{personaText(item.label)} · {displayValue(item.value, item.unit)}</li>;
    })}</ul>
  </li>)}</ul>;
}

export function TradingProfileView({ profiles }: { profiles?: TradingProfiles }) {
  const [selected, setSelected] = useState<TradingPeriod>("30D");
  const title = useId();
  const profile = profiles?.[selected];
  if (!profile) return <section className="trading-profile" aria-labelledby={title}>
    <h2 id={title}>交易画像</h2>
    <p>这份缓存结果暂无交易画像，请重新分析钱包以获取最新结果。</p>
  </section>;
  const evidence = new Map(profile.evidence.map((item) => [item.id, item]));
  const quality = profile.dataQuality;
  const history = quality.historyDiagnostics;
  const sellQuality = profile.metrics.winRate.dataQuality;
  const cost = quality.costDiagnostics;
  return <section className="trading-profile" aria-labelledby={title}>
    <header className="trading-header">
      <div>
        <p className="trading-kicker">钱包交易数据</p>
        <h2 id={title}>交易画像</h2>
      </div>
      <label>周期 <select value={selected} onChange={(event) => setSelected(event.target.value as TradingPeriod)}>
        {TRADING_PERIODS.map((period) => <option key={period} value={period}>{periodLabels[period]}</option>)}
      </select></label>
    </header>
    <p className="trading-window">{profile.period.startAt ? `${date.format(new Date(profile.period.startAt))} – ` : ""}
      {date.format(new Date(profile.period.endAt))}（UTC）· {profile.period.covered ? "已覆盖所选周期" : "周期数据不完整"}</p>
    {(!profile.period.covered || sellQuality.eligibleSamples > sellQuality.measuredSamples) &&
      <aside className="trading-coverage" aria-label="指标缺失原因">
        <strong>为什么部分指标没有数值？</strong>
        {history && <p>本次读取 {history.fetched} 笔交易，识别 {history.qualifyingSwap} 笔 Swap，其中 {history.valuedSwap} 笔有成交价格。
          {history.pagesFetched !== undefined ? `共读取 ${history.pagesFetched} 页。` : ""}
          {history.stopReason === "MAX_TRANSACTIONS" ? `交易历史达到 ${history.historyLimit} 笔读取上限。` : ""}
          {history.hasGaps === true ? "分页或交易数据存在未解决缺口。" : ""}</p>}
        {!history && quality.observedSwaps > 0 && <p>所选周期已识别 {quality.observedSwaps} 笔 Swap。
          {quality.swapPricingCoverage !== null ? `成交价格覆盖率为 ${decimal.format(quality.swapPricingCoverage * 100)}%。` : ""}
        </p>}
        {!profile.period.covered && <p>所选周期未完整覆盖{profile.period.observedFrom
          ? `；最早已读取记录为 ${date.format(new Date(profile.period.observedFrom))}（UTC）` : ""}。
          {profile.metrics.tradingFrequency.value === null
            ? "缺少有效观测时长时，交易频率保持不可用。"
            : "交易频率按实际已观察区间计算，并标为部分覆盖。"}</p>}
        {sellQuality.eligibleSamples > sellQuality.measuredSamples && <p>
          {`已识别 ${sellQuality.eligibleSamples} 笔卖出，其中 ${sellQuality.measuredSamples} 笔具备可确认的持仓成本。`}
          成交价格不等于买入成本；历史截断或代币转入转出会使盈亏、胜率和平均盈利无法可靠计算。</p>}
        {cost && <p>成本方法：{cost.method}。已核实 {cost.verifiedSellLegs} / {cost.totalSellLegs} 笔卖出；
          {cost.unverifiedSellLegs} 笔因历史或成本证据不足未计入盈亏。已建立 {cost.totalLots} 个批次，
          其中 {cost.unknownCostLots} 个成本未知。</p>}
        <p>扣费后盈亏需要可归属手续费；最大回撤需要完整的钱包权益曲线。</p>
      </aside>}
    <div className="trading-style">
      <h3>交易风格</h3>
      <Findings items={[profile.tradingStyle]} evidence={evidence} />
    </div>
    <h3>表现指标</h3>
    <p>基于钱包数据计算。已实现盈亏按毛额统计，不包括未平仓仓位的浮动盈亏。</p>
    <dl className="trading-metrics">{(Object.keys(TRADING_METRIC_LABELS) as TradingMetricId[]).map((id) => {
      const metric = profile.metrics[id];
      const status = metric.status ?? metric.availability.toLowerCase() as keyof typeof statusLabels;
      return <div key={id} className="trading-metric">
        <dt>{personaText(TRADING_METRIC_LABELS[id])}</dt>
        <dd>{metric.value === null ? "暂无数据" : displayValue(metric.value, metric.unit)}</dd>
        <dd className="trading-sample"><span className={`trading-status trading-status-${status}`}>{statusLabels[status]}</span>
          {metric.sampleCount ?? metric.sampleSize} 个样本</dd>
        <dd><details><summary>计算口径与状态原因</summary>
          <p>计算口径：{metric.methodology ?? "旧版缓存未保存计算口径，请重新分析查看。"}</p>
          <p>状态原因：{personaText(metric.reason ?? metric.limitations[0] ?? "已分析的样本符合计算条件。")}</p>
          {metric.limitations.length > 0 && <ul>{metric.limitations.map((note) => <li key={note}>{personaText(note)}</li>)}</ul>}
        </details></dd>
      </div>;
    })}</dl>
    <h3>交易行为</h3>
    <Findings items={profile.behaviorPatterns} evidence={evidence} />
    <div className="trading-insights">
      <div><h3>优势</h3><Findings items={profile.strengths} empty="该周期没有达到证据门槛的优势。" evidence={evidence} /></div>
      <div><h3>弱点</h3><Findings items={profile.weaknesses} empty="该周期没有达到证据门槛的弱点。" evidence={evidence} /></div>
    </div>
    <h3>数据质量</h3>
    <p>兑换估值覆盖率 · {quality.swapPricingCoverage === null ? "暂无数据" : displayValue(quality.swapPricingCoverage, "fraction")}.
      钱包历史 · {quality.historyComplete && quality.missingDatedTransactions === 0 ? "完整" : "部分"}.</p>
    {cost && <p>持仓成本方法：{cost.method}；已核实卖出 {cost.verifiedSellLegs} / {cost.totalSellLegs} 笔；
      成本未知批次 {cost.unknownCostLots} / {cost.totalLots} 个。</p>}
    <ul>{quality.limitations.map((note) => <li key={note}>{personaText(note)}</li>)}</ul>
  </section>;
}
