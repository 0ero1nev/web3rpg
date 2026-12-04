import assert from "node:assert/strict";
import test from "node:test";
import { AgentChatError, chatErrorCode, sendAgentMessage } from "@/services/agentApi";

const walletAddress = "11111111111111111111111111111111";
const sessionId = "cb64c35d-51af-4f45-9147-52515690186d";
const request = { walletAddress, message: "Why this Persona?" };
const response = {
  walletAddress, sessionId, requestId: "a018bb3d-b0ef-4bf2-a8bb-5075992d15dd",
  answer: "Analysis evidence.", analysisUsed: true, toolCalls: 1, toolsUsed: ["analyze_wallet"],
};

test("Agent client sends the existing JSON route and retains a server-issued session ID", async () => {
  const calls: unknown[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(url, "/api/v1/agent/chat");
    assert.equal(init?.method, "POST");
    calls.push(JSON.parse(String(init?.body)));
    return Response.json(response);
  };
  const first = await sendAgentMessage(request, { fetcher });
  await sendAgentMessage({ ...request, message: "Can you explain?", sessionId: first.sessionId }, { fetcher });
  assert.deepEqual(calls, [request, { walletAddress, message: "Can you explain?", sessionId }]);
});

test("Agent client rejects malformed or mismatched responses and reports analyzer failures", async () => {
  const scenarios = [
    [{}, "INVALID_RESPONSE"],
    [{ ...response, walletAddress: "another wallet" }, "INVALID_RESPONSE"],
    [{ ...response, sessionId: response.requestId }, "INVALID_RESPONSE"],
    [{ ...response, metadata: { analysisError: { kind: "UPSTREAM", retryable: true } } }, "ANALYZER_FAILED"],
  ] as const;
  for (const [body, code] of scenarios) {
    await assert.rejects(sendAgentMessage({ ...request, sessionId }, {
      fetcher: async () => Response.json(body),
    }), (error: unknown) => error instanceof AgentChatError && error.code === code);
  }
});

test("Agent client classifies quota, rate limits, timeout, invalid wallet and unavailable service", async () => {
  assert.equal(chatErrorCode({ detail: { code: "AI_QUOTA_EXHAUSTED" } }, 503), "AI_QUOTA_EXHAUSTED");
  assert.equal(chatErrorCode(undefined, 429), "AI_RATE_LIMITED");
  assert.equal(chatErrorCode({ detail: [{ loc: ["body", "walletAddress"] }] }, 422), "INVALID_WALLET");
  assert.equal(chatErrorCode(undefined, 504), "AGENT_TIMEOUT");
  await assert.rejects(sendAgentMessage(request, {
    fetcher: async () => { throw Error("internal details"); },
  }), (error: unknown) => error instanceof AgentChatError && error.code === "AGENT_UNAVAILABLE");
  const keepProcessAlive = setTimeout(() => {}, 500);
  try {
    await assert.rejects(sendAgentMessage(request, {
      timeoutMs: 10,
      fetcher: async (_, init) => await new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
      }),
    }), (error: unknown) => error instanceof AgentChatError && error.code === "AGENT_TIMEOUT");
  } finally {
    clearTimeout(keepProcessAlive);
  }
});
