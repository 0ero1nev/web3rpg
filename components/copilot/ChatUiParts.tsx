import type { PersonaResult } from "@/lib/persona/personaResult";
import type { TradingProfiles } from "@/lib/analysis/tradingProfileTypes";
import type { ToolEvent } from "@/lib/chat/sessionStore";

const labels: Record<string, string> = {
  analyze_wallet: "分析钱包", get_trading_profile: "读取交易画像",
  compare_wallets: "比较钱包", get_token_info: "查询代币资料", get_token_price: "查询代币价格",
  search_knowledge: "检索知识库",
};
const statuses: Record<ToolEvent["status"], string> = {
  pending: "等待中", running: "执行中", completed: "已完成", failed: "失败", skipped: "已跳过",
};

export function ToolActivity({ events }: { events: ToolEvent[] }) {
  const grouped = [...new Map(events.map(event => [event.callId, event])).values()];
  if (!grouped.length) return null;
  return <div className="cp-stream-events" aria-label="工具执行活动">{grouped.map(event =>
    <details key={event.callId} className={`cp-stream-event cp-status-${event.status}`}
      onToggle={change => { if (change.currentTarget.open) change.currentTarget.scrollIntoView({ block: "nearest" }); }}>
      <summary><span aria-hidden="true" className="cp-event-dot" /><strong>{labels[event.toolName] ?? event.toolName}</strong>
        <span>{statuses[event.status]}</span></summary>
      <div><p>调用 ID：<code>{event.callId}</code></p><p>{event.summary}</p>
        {event.error && <p>错误：{event.error}</p>}
        {event.details && Object.keys(event.details).length > 0 && <div aria-label="工具返回的证据">
          <p>工具返回的证据</p>
          <dl>{Object.entries(event.details).map(([label, value]) => <div key={label}>
            <dt>{label}</dt><dd>{value}</dd>
          </div>)}</dl>
        </div>}</div>
    </details>)}</div>;
}

export function suggestedQuestions(persona: PersonaResult, profiles?: TradingProfiles) {
  const items = [{ label: "为什么是这个人格？", question: "为什么我的钱包被归为这个人格？" }];
  const profile = profiles?.["30D"];
  if (profile?.dataQuality.observedSwaps) {
    items.push({ label: "我最常交易哪些代币？", question: "根据钱包数据，我最常交易哪些代币？" });
    items.push({ label: "分析我的交易行为", question: "请分析我的交易行为，并说明证据和限制。" });
    if (profile.metrics.grossRealizedPnl?.availability !== "UNAVAILABLE") {
      items.push({ label: "亏损主要来自哪里？", question: "请根据可核实的数据分析我的已实现亏损来源。" });
    }
  }
  if (persona.kind === "INCONCLUSIVE") return [
    { label: "钱包数据有哪些限制？", question: "请说明这个钱包已观察到的数据和分析限制。" },
  ];
  return items;
}
