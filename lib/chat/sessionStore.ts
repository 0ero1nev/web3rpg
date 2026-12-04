"use client";
import { create } from "zustand";

export type ToolEvent = { callId: string; toolName: string; status: "pending" | "running" | "completed" | "failed" | "skipped"; summary: string; error?: string; details?: Record<string, string> };
export type KnowledgeSource = { content: string; source: string; section: string; category: string; document_id: string; chunk_id: string; score: number };
export type StoredMessage = { role: "user" | "assistant"; content: string; toolEvents: ToolEvent[]; knowledgeSources?: KnowledgeSource[] };
export type SessionSummary = { sessionId: string; walletAddress: string; title: string; lastMessage: string | null; updatedAt: string };

type ChatState = {
  wallet: string; sessionId: string | null; sessions: SessionSummary[]; messages: StoredMessage[];
  sending: boolean; streaming: boolean; activeEvents: ToolEvent[]; error: string | null;
  initialize: (wallet: string) => Promise<void>;
  newSession: () => Promise<void>;
  selectSession: (id: string) => Promise<void>;
  deleteSession: (id: string) => Promise<void>;
  send: (content: string) => Promise<void>;
  stop: () => void;
};
let generation = 0;
let active: AbortController | null = null;
const ownerKey = "web3rpg:chat-owner:v1";
const lastKey = (wallet: string) => `web3rpg:chat-last:${wallet}`;
const streamErrors: Record<string, string> = {
  AGENT_TIMEOUT: "助手响应超时，请稍后重试",
  MODEL_OUTPUT_LIMIT: "助手回复超过长度限制，请缩小问题范围后重试",
  AGENT_REQUEST_FAILED: "助手本轮未完成，请重新表述问题",
  CHAT_PERSISTENCE_FAILED: "对话保存失败，请先检查历史记录再发送",
  AI_QUOTA_EXHAUSTED: "AI 服务额度不足，请稍后再试",
  AGENT_STEP_LIMIT: "工具调用步骤已达上限，请缩小问题范围",
};
function owner() {
  let token = localStorage.getItem(ownerKey);
  if (!token) { token = `${crypto.randomUUID()}${crypto.randomUUID()}`; localStorage.setItem(ownerKey, token); }
  return token;
}
async function api(path: string, init: RequestInit = {}) {
  const response = await fetch(`/api/v1/chat/sessions${path}`, {
    ...init, headers: { "x-chat-owner": owner(), ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
  });
  if (!response.ok) throw new Error(`对话服务返回 ${response.status}`);
  return response;
}
async function list(wallet: string) {
  const result = await api(`?walletAddress=${encodeURIComponent(wallet)}`);
  return (await result.json() as { sessions: SessionSummary[] }).sessions;
}
async function details(wallet: string, id: string) {
  const result = await api(`/${id}?walletAddress=${encodeURIComponent(wallet)}`);
  return await result.json() as { messages: StoredMessage[] };
}
async function createSession(wallet: string) {
  const result = await api("", { method: "POST", body: JSON.stringify({ walletAddress: wallet }) });
  return await result.json() as SessionSummary;
}

export const useChatStore = create<ChatState>((set, get) => ({
  wallet: "", sessionId: null, sessions: [], messages: [], sending: false,
  streaming: false, activeEvents: [], error: null,
  stop: () => { generation++; active?.abort(); active = null; set({ sending: false, streaming: false, activeEvents: [] }); },
  initialize: async wallet => {
    get().stop(); const run = generation;
    set({ wallet, sessionId: null, sessions: [], messages: [], error: null });
    try {
      let sessions = await list(wallet);
      if (!sessions.length) { await createSession(wallet); sessions = await list(wallet); }
      const remembered = localStorage.getItem(lastKey(wallet));
      const id = sessions.find(item => item.sessionId === remembered)?.sessionId ?? sessions[0].sessionId;
      const loaded = await details(wallet, id);
      if (generation !== run || get().wallet !== wallet) return;
      localStorage.setItem(lastKey(wallet), id);
      set({ sessions, sessionId: id, messages: loaded.messages });
    } catch (error) { if (generation === run) set({ error: error instanceof Error ? error.message : "会话加载失败" }); }
  },
  newSession: async () => {
    const wallet = get().wallet; if (!wallet || get().sending) return;
    get().stop(); const run = generation;
    try {
      const created = await createSession(wallet);
      const sessions = await list(wallet);
      if (generation !== run || get().wallet !== wallet) return;
      localStorage.setItem(lastKey(wallet), created.sessionId);
      set({ sessions, sessionId: created.sessionId, messages: [], error: null });
    } catch (error) { if (generation === run) set({ error: error instanceof Error ? error.message : "新建对话失败" }); }
  },
  selectSession: async id => {
    const wallet = get().wallet; if (!get().sessions.some(item => item.sessionId === id)) return;
    get().stop(); const run = generation;
    try {
      const loaded = await details(wallet, id);
      if (generation !== run || get().wallet !== wallet) return;
      localStorage.setItem(lastKey(wallet), id);
      set({ sessionId: id, messages: loaded.messages, error: null });
    } catch (error) { if (generation === run) set({ error: error instanceof Error ? error.message : "对话加载失败" }); }
  },
  deleteSession: async id => {
    const wallet = get().wallet; if (get().sending) return;
    get().stop(); const run = generation;
    try {
      await api(`/${id}?walletAddress=${encodeURIComponent(wallet)}`, { method: "DELETE" });
      let sessions = await list(wallet);
      if (!sessions.length) { await createSession(wallet); sessions = await list(wallet); }
      const next = sessions[0].sessionId;
      const loaded = await details(wallet, next);
      if (generation !== run || get().wallet !== wallet) return;
      localStorage.setItem(lastKey(wallet), next);
      set({ sessions, sessionId: next, messages: loaded.messages, error: null });
    } catch (error) { if (generation === run) set({ error: error instanceof Error ? error.message : "删除失败" }); }
  },
  send: async raw => {
    const content = raw.trim(), { wallet, sessionId, sending, messages } = get();
    if (!content || !sessionId || sending) return;
    const run = generation; const controller = new AbortController(); active = controller;
    set(state => ({ sending: true, streaming: true, error: null, activeEvents: [],
      messages: [...state.messages, { role: "user", content, toolEvents: [] }] }));
    let completed = false;
    try {
      const response = await api(`/${sessionId}/messages/stream?walletAddress=${encodeURIComponent(wallet)}`,
        { method: "POST", body: JSON.stringify({ content }), signal: controller.signal });
      if (!response.body) throw new Error("流响应不可用");
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const event = frame.match(/^event: (.+)$/m)?.[1];
          const data = frame.match(/^data: (.+)$/m)?.[1];
          if (!event || !data || generation !== run || get().sessionId !== sessionId) continue;
          const payload = JSON.parse(data) as Record<string, unknown>;
          if (event.startsWith("tool.")) set(state => ({ activeEvents: [...state.activeEvents, payload as ToolEvent] }));
          if (event === "message.completed") {
            completed = true;
            set(state => ({ messages: [...state.messages, { role: "assistant", content: String(payload.answer),
              toolEvents: (payload.toolEvents as ToolEvent[]) ?? [],
              knowledgeSources: (payload.knowledgeSources as KnowledgeSource[]) ?? [] }], activeEvents: [] }));
          }
          if (event === "error") {
            const code = String(payload.code);
            throw new Error(`${streamErrors[code] ?? "助手本轮未完成"}（${code}）`);
          }
        }
      }
      if (!completed) throw new Error("连接中断，回复未完成");
      const sessions = await list(wallet);
      if (generation === run) set({ sessions });
    } catch (error) {
      if (generation === run && !controller.signal.aborted) {
        const message = error instanceof Error ? error.message : "发送失败";
        if (completed) set({ error: message });
        else {
          // A stream can disconnect after the server committed the answer.
          // Restore the canonical history before allowing another send.
          try {
            const restored = await details(wallet, sessionId);
            if (generation === run && get().wallet === wallet && get().sessionId === sessionId) {
              const savedTurn = restored.messages.slice(messages.length);
              const committed = savedTurn[0]?.role === "user" && savedTurn[0].content === content
                && savedTurn[1]?.role === "assistant";
              set({ error: committed ? null : message, messages: restored.messages,
                activeEvents: committed ? [] : get().activeEvents });
            }
          } catch {
            if (generation === run) set(state => ({ error: message, messages: state.messages.slice(0, -1) }));
          }
        }
      }
    } finally {
      if (active === controller) active = null;
      if (generation === run) set(state => ({ sending: false, streaming: false,
        activeEvents: state.error ? state.activeEvents : [] }));
    }
  },
}));
