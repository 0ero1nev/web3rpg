import assert from "node:assert/strict";
import test from "node:test";
import { useChatStore } from "./sessionStore";

const wallet = "11111111111111111111111111111111";
const sessionId = "0c79b722-f3a2-44c9-bc42-2aeb47642ced";

test("creates, streams once, then restores the same server conversation", async () => {
  const memory = new Map<string, string>();
  const previousStorage = globalThis.localStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
  }});
  let created = false, streamCalls = 0;
  const knowledgeSources = [{ content: "FIFO 规则", source: "knowledge/trading-methodology.md",
    section: "FIFO Cost Basis", category: "trading_methodology", document_id: "trading-methodology",
    chunk_id: "ck_verified", score: 0.61 }];
  let stored: Array<{ role: string; content: string; toolEvents: unknown[]; knowledgeSources?: typeof knowledgeSources }> = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/messages/stream")) {
      streamCalls++;
      const question = JSON.parse(String(init?.body)).content as string;
      stored = [{ role: "user", content: question, toolEvents: [] },
        { role: "assistant", content: "已分析。", toolEvents: [], knowledgeSources }];
      return new Response(`event: message.started\ndata: {}\n\nevent: message.completed\ndata: ${JSON.stringify({ answer: "已分析。", toolEvents: [], knowledgeSources })}\n\n`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    if (init?.method === "POST") {
      created = true;
      return Response.json({ sessionId, walletAddress: wallet, title: "新对话" });
    }
    if (url.includes(`/${sessionId}?`)) return Response.json({ sessionId, messages: stored });
    return Response.json({ sessions: created ? [{ sessionId, walletAddress: wallet, title: "新对话", lastMessage: null, updatedAt: "now" }] : [] });
  };
  try {
    await useChatStore.getState().initialize(wallet);
    assert.equal(useChatStore.getState().sessionId, sessionId);
    const first = useChatStore.getState().send("为什么是这个人格？");
    const duplicate = useChatStore.getState().send("为什么是这个人格？");
    await Promise.all([first, duplicate]);
    assert.equal(streamCalls, 1);
    assert.deepEqual(useChatStore.getState().messages.map(item => item.role), ["user", "assistant"]);
    assert.equal(useChatStore.getState().messages[1].knowledgeSources?.[0].chunk_id, "ck_verified");
    await useChatStore.getState().initialize(wallet);
    assert.equal(useChatStore.getState().sessionId, sessionId);
    assert.equal(useChatStore.getState().messages[1].content, "已分析。");
    assert.deepEqual(useChatStore.getState().messages[1].knowledgeSources, knowledgeSources);
  } finally {
    globalThis.fetch = previousFetch;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: previousStorage });
    useChatStore.getState().stop();
  }
});

test("switches histories and keeps tool events with the right answer", async () => {
  const memory = new Map<string, string>();
  const previousStorage = globalThis.localStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
  }});
  const secondId = "606a45aa-75a1-4d3d-8995-545739265858";
  const summaries = [sessionId, secondId].map((id, index) => ({
    sessionId: id, walletAddress: wallet, title: `对话 ${index + 1}`, lastMessage: null, updatedAt: "now",
  }));
  const histories = new Map([[sessionId, [{ role: "assistant", content: "旧对话", toolEvents: [] }]],
    [secondId, [{ role: "assistant", content: "另一段对话", toolEvents: [] }]]]);
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/messages/stream")) {
      assert.match(url, new RegExp(secondId));
      const events = [
        ['tool.started', { callId: 'price-1', toolName: 'get_token_price', status: 'running', summary: '查询中' }],
        ['tool.completed', { callId: 'price-1', toolName: 'get_token_price', status: 'completed', summary: '已查询' }],
      ] as const;
      const frames = events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("")
        + `event: message.completed\ndata: ${JSON.stringify({ answer: "价格已查询", toolEvents: events.map(([, data]) => data) })}\n\n`;
      return new Response(frames, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    for (const id of [sessionId, secondId]) {
      if (url.includes(`/${id}?`)) return Response.json({ sessionId: id, messages: histories.get(id) });
    }
    if (init?.method === "DELETE") throw new Error("Unexpected delete");
    return Response.json({ sessions: summaries });
  };
  try {
    await useChatStore.getState().initialize(wallet);
    assert.equal(useChatStore.getState().messages[0].content, "旧对话");
    await useChatStore.getState().selectSession(secondId);
    assert.equal(useChatStore.getState().messages[0].content, "另一段对话");
    await useChatStore.getState().send("查价格");
    const state = useChatStore.getState();
    assert.equal(state.messages[2].content, "价格已查询");
    assert.equal(state.messages[2].toolEvents[0].callId, "price-1");
    assert.equal(state.messages[2].toolEvents[1].status, "completed");
    assert.equal(memory.get(`web3rpg:chat-last:${wallet}`), secondId);
  } finally {
    globalThis.fetch = previousFetch;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: previousStorage });
    useChatStore.getState().stop();
  }
});

test("wallet switching restores only that wallet's session and messages", async () => {
  const secondWallet = "So11111111111111111111111111111111111111112";
  const secondId = "606a45aa-75a1-4d3d-8995-545739265858";
  const memory = new Map<string, string>();
  const previousStorage = globalThis.localStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
  }});
  globalThis.fetch = async input => {
    const url = String(input);
    const currentWallet = new URL(url, "http://test").searchParams.get("walletAddress") ?? wallet;
    const id = currentWallet === wallet ? sessionId : secondId;
    if (url.includes(`/${id}?`)) return Response.json({ messages: [
      { role: "assistant", content: currentWallet, toolEvents: [] },
    ] });
    return Response.json({ sessions: [{ sessionId: id, walletAddress: currentWallet,
      title: "对话", lastMessage: null, updatedAt: "now" }] });
  };
  try {
    await useChatStore.getState().initialize(wallet);
    assert.equal(useChatStore.getState().sessionId, sessionId);
    await useChatStore.getState().initialize(secondWallet);
    assert.equal(useChatStore.getState().sessionId, secondId);
    assert.deepEqual(useChatStore.getState().messages.map(item => item.content), [secondWallet]);
    await useChatStore.getState().initialize(wallet);
    assert.equal(useChatStore.getState().sessionId, sessionId);
    assert.deepEqual(useChatStore.getState().messages.map(item => item.content), [wallet]);
  } finally {
    globalThis.fetch = previousFetch;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: previousStorage });
    useChatStore.getState().stop();
  }
});

test("a failed SSE turn restores server history without retaining an optimistic message", async () => {
  const memory = new Map<string, string>();
  const previousStorage = globalThis.localStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
  }});
  let detailReads = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("/messages/stream")) return new Response(
      'event: message.started\ndata: {}\n\nevent: tool.started\ndata: {"callId":"c1","toolName":"get_token_price","status":"running","summary":"查询中"}\n\nevent: tool.failed\ndata: {"callId":"c1","toolName":"get_token_price","status":"failed","summary":"失败","error":"MARKET_DATA_UNAVAILABLE"}\n\nevent: error\ndata: {"code":"AGENT_REQUEST_FAILED"}\n\n',
      { status: 200, headers: { "Content-Type": "text/event-stream" } });
    if (url.includes(`/${sessionId}?`)) {
      detailReads++;
      return Response.json({ messages: [] });
    }
    return Response.json({ sessions: [{ sessionId, walletAddress: wallet,
      title: "新对话", lastMessage: null, updatedAt: "now" }] });
  };
  try {
    await useChatStore.getState().initialize(wallet);
    await useChatStore.getState().send("查价格");
    assert.equal(detailReads, 2);
    assert.deepEqual(useChatStore.getState().messages, []);
    assert.match(useChatStore.getState().error ?? "", /AGENT_REQUEST_FAILED/);
    assert.equal(useChatStore.getState().sending, false);
    assert.deepEqual(useChatStore.getState().activeEvents.map(item => [item.callId, item.status]),
      [["c1", "running"], ["c1", "failed"]]);
  } finally {
    globalThis.fetch = previousFetch;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: previousStorage });
    useChatStore.getState().stop();
  }
});

test("switching conversations aborts an active request and restores only the selected history", async () => {
  const otherId = "606a45aa-75a1-4d3d-8995-545739265858";
  const memory = new Map<string, string>();
  const previousStorage = globalThis.localStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
  }});
  let aborted = false;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/messages/stream")) return await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true; reject(new DOMException("Aborted", "AbortError"));
      });
    });
    if (url.includes(`/${sessionId}?`)) return Response.json({ messages: [
      { role: "assistant", content: "旧会话", toolEvents: [] },
    ] });
    if (url.includes(`/${otherId}?`)) return Response.json({ messages: [
      { role: "assistant", content: "新会话", toolEvents: [] },
    ] });
    return Response.json({ sessions: [sessionId, otherId].map((id) => ({
      sessionId: id, walletAddress: wallet, title: id, lastMessage: null, updatedAt: "now",
    })) });
  };
  try {
    await useChatStore.getState().initialize(wallet);
    const pending = useChatStore.getState().send("未完成的问题");
    assert.equal(useChatStore.getState().sending, true);
    await useChatStore.getState().selectSession(otherId);
    await pending;
    assert.equal(aborted, true);
    assert.equal(useChatStore.getState().sessionId, otherId);
    assert.deepEqual(useChatStore.getState().messages.map(item => item.content), ["新会话"]);
    assert.equal(useChatStore.getState().sending, false);
  } finally {
    globalThis.fetch = previousFetch;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: previousStorage });
    useChatStore.getState().stop();
  }
});

test("a dropped completion frame restores the committed server answer without resending", async () => {
  const memory = new Map<string, string>();
  const previousStorage = globalThis.localStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
  }});
  let committed = false, streamCalls = 0;
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes("/messages/stream")) {
      streamCalls++; committed = true;
      return new Response('event: message.started\ndata: {}\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }
    if (url.includes(`/${sessionId}?`)) return Response.json({ messages: committed ? [
      { role: "user", content: "价格？", toolEvents: [] },
      { role: "assistant", content: "服务器已保存回答", toolEvents: [] },
    ] : [] });
    return Response.json({ sessions: [{ sessionId, walletAddress: wallet,
      title: "对话", lastMessage: null, updatedAt: "now" }] });
  };
  try {
    await useChatStore.getState().initialize(wallet);
    await useChatStore.getState().send("价格？");
    assert.equal(streamCalls, 1);
    assert.deepEqual(useChatStore.getState().messages.map(item => item.content),
      ["价格？", "服务器已保存回答"]);
    assert.equal(useChatStore.getState().error, null);
  } finally {
    globalThis.fetch = previousFetch;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: previousStorage });
    useChatStore.getState().stop();
  }
});

test("a network failure before commit removes the optimistic turn", async () => {
  const memory = new Map<string, string>();
  const previousStorage = globalThis.localStorage;
  const previousFetch = globalThis.fetch;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => { memory.set(key, value); },
  }});
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes("/messages/stream")) throw new TypeError("Network disconnected");
    if (url.includes(`/${sessionId}?`)) return Response.json({ messages: [] });
    return Response.json({ sessions: [{ sessionId, walletAddress: wallet,
      title: "对话", lastMessage: null, updatedAt: "now" }] });
  };
  try {
    await useChatStore.getState().initialize(wallet);
    await useChatStore.getState().send("未提交的问题");
    assert.deepEqual(useChatStore.getState().messages, []);
    assert.match(useChatStore.getState().error ?? "", /Network disconnected/);
  } finally {
    globalThis.fetch = previousFetch;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: previousStorage });
    useChatStore.getState().stop();
  }
});
