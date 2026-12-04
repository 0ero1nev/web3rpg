"use client";
import { useEffect, useRef, useState } from "react";
import { BookOpen, MessageSquare, Plus, Trash2 } from "lucide-react";
import type { TradingProfiles } from "@/lib/analysis/tradingProfileTypes";
import type { PersonaResult } from "@/lib/persona/personaResult";
import { personaText } from "@/lib/persona/zhDisplay";
import { useChatStore, type KnowledgeSource } from "@/lib/chat/sessionStore";
import { ChatHeader, ChatInput } from "./ChatParts";
import { WalletReportPanel } from "./WalletReportPanel";
import { suggestedQuestions, ToolActivity } from "./ChatUiParts";

export function KnowledgeSources({ sources }: { sources?: KnowledgeSource[] }) {
  if (!sources?.length) return null;
  return <details className="cp-knowledge-sources"><summary>检索到的知识来源（{sources.length}）</summary>
    <ul>{sources.map(item =>
      <li key={item.chunk_id}><strong>{item.section}</strong><small>{item.source}</small></li>)}</ul>
  </details>;
}

export function PersistentWalletChat({ wallet, persona, tradingProfiles, embedded = false, partialHistory = false }: {
  wallet: string; persona: PersonaResult; tradingProfiles?: TradingProfiles;
  embedded?: boolean; partialHistory?: boolean;
}) {
  const { initialize, stop, newSession, selectSession, deleteSession, send,
    sessions, sessionId, messages, sending, activeEvents, error } = useChatStore();
  const [draft, setDraft] = useState("");
  const [pane, setPane] = useState<"report" | "chat">("chat");
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => { void initialize(wallet); return () => stop(); }, [wallet, initialize, stop]);
  useEffect(() => { if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight; }, [messages, activeEvents]);
  const selectedQuestions = suggestedQuestions(persona, tradingProfiles);
  const chatPanel = <section className="cp-main" aria-label="人格 AI 对话">
        <div className="cp-bar"><MessageSquare size={17} /><h2>人格 AI · 钱包问答</h2>
          <span>{wallet.slice(0, 5)}…{wallet.slice(-4)}</span>
          <details className="cp-history-drawer"><summary>历史对话</summary>
            <div className="cp-sidebar"><h3 className="cp-eyebrow">对话记录</h3>
              <ul className="cp-conversations">{sessions.map(item => <li key={item.sessionId}>
                <button type="button" aria-current={item.sessionId === sessionId ? "true" : undefined}
                  onClick={() => { void selectSession(item.sessionId); setDraft(""); }}>
                  <MessageSquare size={15} /><span>{item.title}</span></button>
                <button type="button" className="cp-history-delete" aria-label={`删除对话 ${item.title}`}
                  disabled={sending} onClick={() => void deleteSession(item.sessionId)}><Trash2 size={14} /></button>
              </li>)}</ul>
            </div>
          </details>
          <button className="cp-new-chat" type="button" disabled={sending} onClick={() => { void newSession(); setDraft(""); }}><Plus size={14} /> 新对话</button>
        </div>
        <div className="cp-log" ref={log} onScroll={event => {
          const target = event.currentTarget; follow.current = target.scrollHeight - target.scrollTop - target.clientHeight < 80;
        }}>
          {!sessionId && !error && <p role="status">正在恢复对话…</p>}
          {sessionId && messages.length === 0 && <div className="cp-starters">
            <div className="cp-hero"><span className="cp-hero-mark" aria-hidden="true">✦</span>
              <p className="cp-eyebrow">PERSONA AI</p><h1>和你的钱包聊聊</h1>
              <p>从已分析的钱包数据出发，了解人格与交易行为。</p></div>
            <div className="cp-suggestions">{selectedQuestions.map(item => <button className="cp-suggestion" type="button"
              key={item.label} disabled={sending} onClick={() => void send(item.question)}><strong>{item.label}</strong></button>)}</div>
          </div>}
          <div role="log" aria-label="对话消息" aria-live="polite">{messages.map((message, index) =>
            <article key={`${index}-${message.role}`} className={message.role === "user" ? "cp-question" : "cp-response"}>
              {message.role === "assistant" && <div className="cp-response-name">✦ 人格 AI</div>}
              <div className="cp-answer">{personaText(message.content).split(/\n{2,}/).map((part, i) => <p key={i}>{part}</p>)}</div>
              {message.role === "assistant" && <KnowledgeSources sources={message.knowledgeSources} />}
              {message.role === "assistant" && <ToolActivity events={message.toolEvents ?? []} />}
            </article>)}</div>
          {sending && <div className="cp-response"><div className="cp-response-name">✦ 人格 AI</div>
            <ToolActivity events={activeEvents} /><p role="status">正在整理回复…</p></div>}
          {!sending && error && activeEvents.length > 0 && <div className="cp-response" aria-label="本轮工具活动">
            <ToolActivity events={activeEvents} /></div>}
          {error && <div className="cp-error" role="alert">{error}</div>}
        </div>
        <ChatInput draft={draft} onChange={setDraft} disabled={sending || !sessionId}
          onSend={() => { const question = draft.trim(); if (question) { setDraft(""); void send(question); } }} />
      </section>;
  if (embedded) return <section className="cp-shell cp-page cp-inline cp-inline-unified" aria-label="AI 交易助手">
    {chatPanel}
  </section>;
  return <main className="cp-shell cp-page">
    <ChatHeader wallet={wallet} persona={persona} />
    <div className="cp-layout cp-page-layout" data-mobile-pane={pane === "report" ? "evidence" : "chat"}>
      <div className="cp-mobile-panes" aria-label="钱包视图">
        <button type="button" aria-pressed={pane === "report"} onClick={() => setPane("report")}><BookOpen size={15} /> 分析报告</button>
        <button type="button" aria-pressed={pane === "chat"} onClick={() => setPane("chat")}><MessageSquare size={15} /> AI 对话</button>
      </div>
      <WalletReportPanel wallet={wallet} persona={persona} tradingProfiles={tradingProfiles}
        partialHistory={partialHistory} />
      {chatPanel}
    </div>
  </main>;
}
