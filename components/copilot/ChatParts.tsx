import Link from "next/link";
import type { FormEvent } from "react";
import { Activity, ArrowLeft, ArrowUp, BookOpen, ChevronDown, Clock3, Fingerprint, Layers3, MessageSquare, Plus, Sparkles } from "lucide-react";
import type { PersonaResult } from "@/lib/persona/personaResult";
import { personaText, tradingAnswerText } from "@/lib/persona/zhDisplay";
import { CHAT_MAX_LENGTH, type ChatResponse } from "@/services/agentApi";

export type Turn = { id: number; question: string; response?: ChatResponse; failed?: boolean };
export type Conversation = { id: number; title: string; sessionId?: string; turns: Turn[] };

export function ChatHeader({ wallet, persona }: { wallet: string; persona: PersonaResult }) {
  return <header className="cp-header">
    <div className="cp-brand"><span className="cp-logo" aria-hidden="true"><Sparkles size={20} /></span>
      <div><span className="cp-brand-label">链上人格</span><strong>交易助手</strong></div>
    </div>
    <div className="cp-header-links">
      <Link href={`/result/${encodeURIComponent(wallet)}`}><ArrowLeft size={15} /> <span>人格结果</span></Link>
      <Link href="/">更换钱包</Link>
    </div>
    <span className="cp-network"><i aria-hidden="true" /> Solana <span className="cp-network-divider">/</span> {persona.kind === "INCONCLUSIVE" ? "未分类" : personaText(persona.name)}</span>
  </header>;
}

export function ConversationSidebar({ conversations, selected, onSelect, onNew, locked }: {
  conversations: Conversation[]; selected: number; onSelect: (id: number) => void; onNew: () => void; locked: boolean;
}) {
  return <aside className="cp-sidebar" aria-label="历史对话">
    <button className="cp-new" type="button" onClick={onNew} disabled={locked}><Plus size={17} /> 新建对话</button>
    <details className="cp-conversations-mobile">
      <summary><MessageSquare size={15} /> 历史对话 <ChevronDown size={14} /></summary>
      <ConversationList conversations={conversations} selected={selected} onSelect={onSelect} locked={locked} />
    </details>
    <div className="cp-conversations-desktop">
      <h2 className="cp-eyebrow">历史对话</h2>
      <ConversationList conversations={conversations} selected={selected} onSelect={onSelect} locked={locked} />
    </div>
    <p className="cp-sidebar-note"><Clock3 size={15} /> 对话仅保留在本次访问中。</p>
  </aside>;
}

function ConversationList({ conversations, selected, onSelect, locked }: {
  conversations: Conversation[]; selected: number; onSelect: (id: number) => void; locked: boolean;
}) {
  return <ul className="cp-conversations">{conversations.map(({ id, title }) =>
    <li key={id}><button type="button" aria-current={id === selected ? "true" : undefined}
      onClick={() => onSelect(id)} disabled={locked}><MessageSquare size={15} /><span>{title}</span></button></li>)}</ul>;
}

const questions = [
  { title: "为什么是这个人格？", detail: "查看人格判定依据。", prompt: "为什么我的钱包被归为这个人格？", icon: Fingerprint, accent: "violet" },
  { title: "我的交易弱点", detail: "了解钱包活动中的行为模式。", prompt: "我的交易弱点是什么？", icon: Activity, accent: "mint" },
  { title: "回顾近期亏损", detail: "查看最近 30 天可核实的亏损。", prompt: "请分析最近 30 天的已实现亏损，如果缺少数据请说明。", icon: Layers3, accent: "amber" },
  { title: "查看买入集中度", detail: "了解近期买入是否集中于少数代币。", prompt: "我的交易画像显示，买入是否集中于少数代币？", icon: BookOpen, accent: "blue" },
] as const;

export function SuggestedQuestions({ onChoose, compact = false }: { onChoose: (prompt: string) => void; compact?: boolean }) {
  if (compact) return <div className="cp-inline-prompts" aria-label="推荐问题">
    {questions.map(({ title, prompt }) => <button key={title} type="button" onClick={() => onChoose(prompt)}>{title}</button>)}
  </div>;
  return <section className="cp-starters" aria-label="推荐问题">
    <div className="cp-hero">
      <span className="cp-hero-mark" aria-hidden="true"><Sparkles size={36} strokeWidth={1.45} /></span>
      <p className="cp-eyebrow">了解你的钱包</p>
      <h1>AI 交易助手</h1>
      <p>根据钱包数据了解你的人格类型和交易习惯。</p>
    </div>
    <div className="cp-suggestions">{questions.map(({ title, detail, prompt, icon: Icon, accent }) =>
      <button key={title} type="button" onClick={() => onChoose(prompt)} className={`cp-suggestion cp-${accent}`}>
        <Icon size={19} aria-hidden="true" /><span><strong>{title}</strong><small>{detail}</small></span>
      </button>)}
    </div>
  </section>;
}

export function ChatInput({ draft, onChange, onSend, disabled }: {
  draft: string; onChange: (value: string) => void; onSend: () => void; disabled: boolean;
}) {
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!disabled && draft.trim()) onSend();
  }
  return <form className="cp-form" onSubmit={submit}>
    <div className="cp-input-shell">
      <textarea aria-label="消息" placeholder="问一个关于你钱包的问题…" rows={2} maxLength={CHAT_MAX_LENGTH}
        value={draft} onChange={event => onChange(event.target.value)} onKeyDown={event => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (!disabled && draft.trim()) onSend();
          }
        }} />
      <button type="submit" aria-label="发送消息" disabled={disabled || !draft.trim()}><ArrowUp size={20} /></button>
    </div>
    <p>分析基于已观察到的钱包活动和可用价格。</p>
  </form>;
}

function inline(text: string) {
  return text.split(/(\*\*[^*\n]+\*\*)/).map((part, index) => part.startsWith("**") && part.endsWith("**")
    ? <strong key={index}>{part.slice(2, -2)}</strong> : part);
}

function Answer({ text }: { text: string }) {
  return <div className="cp-answer">{text.split(/\n{2,}/).map((paragraph, index) => {
    const lines = paragraph.split("\n");
    return lines.every(line => line.startsWith("- "))
      ? <ul key={index}>{lines.map((line, i) => <li key={i}>{inline(line.slice(2))}</li>)}</ul>
      : <p key={index}>{inline(paragraph)}</p>;
  })}</div>;
}

export function ChatMessage({ turn }: { turn: Turn }) {
  return <>
    <article className="cp-question"><span className="cp-sr">你</span>{turn.question}
      {turn.failed && <small className="cp-turn-failed">未收到回复</small>}</article>
    {turn.response && <article className="cp-response">
      <div className="cp-response-name"><span className="cp-logo cp-logo-small"><Sparkles size={15} /></span>
        {turn.response.tradingProfile ? "钱包分析摘要" : "交易助手 · AI 解读"}</div>
      <Answer text={turn.response.tradingProfile ? tradingAnswerText(turn.response.answer) : personaText(turn.response.answer)} />
      <ToolActivity response={turn.response} />
    </article>}
  </>;
}

export function ToolActivity({ response }: { response?: ChatResponse }) {
  if (!response) return <div className="cp-thinking" role="status"><span /> 正在等待助手回复…</div>;
  if (!response.toolCalls) return null;
  const tools = [...new Set(response.toolsUsed)].flatMap(name => {
    if (name === "analyze_wallet") return ["钱包分析"];
    if (name === "get_trading_profile") return ["交易画像"];
    return [];
  });
  return <div className="cp-tools"><Activity size={15} />
    {response.toolCalls} 次工具调用已完成{tools.length ? ` · ${tools.join(" · ")}` : ""}
  </div>;
}

const numbers = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const percentages = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
const currency = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "USD" });
const pricing = { OK: "可用", PARTIAL: "部分", UNAVAILABLE: "暂无数据" };
const periods = { "30D": "最近 30 天", "90D": "最近 90 天", ALL: "全部已观察历史" };

function formatEvidence(value: number, unit: string) {
  if (unit === "fraction") return percentages.format(value);
  if (unit === "USD") return currency.format(value);
  if (unit === "seconds") return value >= 86400 ? `${numbers.format(value / 86400)} 天` : `${numbers.format(value / 3600)} 小时`;
  if (unit === "multiple") return `${numbers.format(value)}×`;
  return unit === "swaps/day" ? `${numbers.format(value)} 次/天` : numbers.format(value);
}

export function EvidencePanel({ wallet, persona, response }: {
  wallet: string; persona: PersonaResult; response?: ChatResponse;
}) {
  const trading = response?.tradingProfile;
  const quality = trading?.dataQuality ?? response?.dataQuality;
  const historyComplete = quality?.historyComplete && (!trading || trading.dataQuality.missingDatedTransactions === 0);
  const swapCoverage = trading?.dataQuality.swapPricingCoverage;
  const returnedPersona = response?.personaResult;
  const cards = !trading && returnedPersona?.kind === "NORMAL_PERSONA" ? returnedPersona.evidence : [];
  const notes = [...new Set([...(response?.limitations ?? []), ...(trading?.dataQuality.limitations ?? [])])];
  return <aside className="cp-evidence" aria-label="钱包信息与分析依据">
    <div className="cp-evidence-heading"><Layers3 size={18} /><h2>钱包信息</h2></div>
    <div className="cp-wallet-card">
      {persona.kind !== "INCONCLUSIVE" && /^\/personas\/[\w.-]+$/.test(persona.artwork)
        ? <img src={persona.artwork} alt="" /> : <span className="cp-wallet-icon"><Fingerprint size={24} /></span>}
      <div><span>当前人格</span><strong>{persona.kind === "INCONCLUSIVE" ? "未分类" : personaText(persona.name)}</strong></div>
    </div>
    <div className="cp-address"><span>Solana 钱包</span><code>{wallet}</code></div>
    <details className="cp-evidence-content" open>
      <summary><BookOpen size={17} /><strong>分析依据</strong><ChevronDown size={15} /></summary>
      <p className="cp-evidence-source">{response?.analysisUsed ? "来自钱包分析的数据" : "助手使用的分析依据将在这里显示。"}</p>
      {trading && <p className="cp-period">{periods[trading.period.id]} · {personaText(trading.tradingStyle.label)}</p>}
      <dl className="cp-facts">
        {trading?.evidence.filter(item => !trading.metrics[item.id] || trading.metrics[item.id].value !== null).map(({ id, label, value, unit }) =>
          <div key={id}><dt>{personaText(label)}{trading.metrics[id]?.availability === "PARTIAL" && <small>部分</small>}</dt>
            <dd>{formatEvidence(value, unit)}</dd></div>)}
        {cards.map(({ label, value }, index) => <div key={index}><dt>{personaText(label)}</dt><dd>{personaText(value)}</dd></div>)}
        {quality && <div><dt>钱包历史</dt><dd>{historyComplete ? "完整" : "部分"}</dd></div>}
        {quality && <div><dt>历史价格</dt><dd>{pricing[quality.historicalPricingStatus]}</dd></div>}
        {swapCoverage != null && <div><dt>兑换估值覆盖率</dt><dd>{percentages.format(swapCoverage)}</dd></div>}
        {response?.dataQuality && !trading && <div><dt>持仓价格覆盖率</dt><dd>{percentages.format(response.dataQuality.pricingCoverage)}</dd></div>}
      </dl>
      {notes.length > 0 && <ul className="cp-data-notes">{notes.map(note => <li key={note}>{personaText(note)}</li>)}</ul>}
    </details>
  </aside>;
}
