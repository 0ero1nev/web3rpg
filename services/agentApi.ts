import { z } from "zod";

export const CHAT_TIMEOUT_MS = 165_000;
export const CHAT_MAX_LENGTH = 4_000;
const nullableText = z.string().nullable();
const confidence = z.enum(["LOW", "MEDIUM", "HIGH"]);
const pricingStatus = z.enum(["OK", "PARTIAL", "UNAVAILABLE"]);
const evidenceUnit = z.enum(["fraction", "multiple", "USD", "seconds", "swaps/day", "count"]);
const evidence = z.object({ id: z.string(), label: z.string(), value: z.number().finite(), unit: evidenceUnit });
const persona = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("NORMAL_PERSONA"), name: z.string(), evidence: z.array(z.object({ label: z.string(), value: z.string() })) }),
  z.object({ kind: z.literal("SPECIAL_PERSONA"), name: z.string() }),
  z.object({ kind: z.literal("INCONCLUSIVE") }),
]);
const trading = z.object({
  walletAddress: z.string(),
  period: z.object({ id: z.enum(["30D", "90D", "ALL"]), startAt: nullableText, endAt: z.string(), covered: z.boolean() }),
  tradingStyle: z.object({ label: z.string() }),
  evidence: z.array(evidence),
  metrics: z.record(z.object({
    value: z.number().finite().nullable(),
    availability: z.enum(["AVAILABLE", "PARTIAL", "UNAVAILABLE"]),
    sampleSize: z.number().int().nonnegative(),
  }).refine(metric => (metric.value === null) === (metric.availability === "UNAVAILABLE"))),
  dataQuality: z.object({
    historyComplete: z.boolean(), missingDatedTransactions: z.number().int().nonnegative(),
    swapPricingCoverage: z.number().min(0).max(1).nullable(),
    historicalPricingStatus: pricingStatus,
    feeTreatment: z.literal("GROSS_ONLY"),
    limitations: z.array(z.string()),
  }),
});
export const agentChatRequestSchema = z.object({
  walletAddress: z.string().min(32).max(44),
  message: z.string().trim().min(1).max(CHAT_MAX_LENGTH),
  sessionId: z.string().uuid().optional(),
}).strict();
export const agentChatResponseSchema = z.object({
  requestId: z.string().uuid(), sessionId: z.string().uuid(), walletAddress: z.string(),
  answer: z.string().trim().min(1),
  analysisUsed: z.boolean(), toolCalls: z.number().int().nonnegative(),
  toolsUsed: z.array(z.string()).default([]),
  knowledgeSources: z.array(z.object({
    content: z.string(), source: z.string(), section: z.string(), category: z.string(),
    document_id: z.string(), chunk_id: z.string(), score: z.number(),
  })).default([]),
  personaResult: persona.nullish(),
  tradingProfile: trading.nullish(),
  dataQuality: z.object({
    historyComplete: z.boolean(), pricingCoverage: z.number().min(0).max(1),
    confidence, historicalPricingStatus: pricingStatus,
  }).nullish(),
  limitations: z.array(z.string()).default([]),
  metadata: z.object({ analysisError: z.object({ kind: z.string(), retryable: z.boolean() }).nullish() }).default({}),
});

export type ChatRequest = z.input<typeof agentChatRequestSchema>;
export type ChatResponse = z.output<typeof agentChatResponseSchema>;

const errors = {
  AI_QUOTA_EXHAUSTED: "模型 API 额度已用完，暂时无法生成回复。",
  AI_RATE_LIMITED: "AI 服务请求过多，请稍后再试。",
  CHAT_RATE_LIMITED: "对话请求过多，请稍后再试。",
  AGENT_UNAVAILABLE: "交易助手暂时不可用，请稍后重试。",
  AGENT_TIMEOUT: "交易助手响应超时，可以重试这条消息。",
  INVALID_WALLET: "钱包地址无效，请从有效的人格结果页打开交易助手。",
  INVALID_REQUEST: "请求无效，请检查消息后重试。",
  SESSION_EXPIRED: "此对话已过期，请新建对话后重发。",
  SESSION_WALLET_MISMATCH: "此对话属于另一个钱包，请新建对话。",
  SESSION_BUSY: "此对话正在生成回复，请稍后重试。",
  ANALYZER_FAILED: "无法读取钱包分析，请稍后重试。",
  INVALID_RESPONSE: "交易助手返回了无法读取的回复，请重试。",
} as const;
export type ChatErrorCode = keyof typeof errors;
const acceptedProviderCodes = new Set<string>(Object.keys(errors));

export class AgentChatError extends Error {
  constructor(public readonly code: ChatErrorCode) {
    super(errors[code]);
    this.name = "AgentChatError";
  }
}

export function chatErrorCode(body: unknown, status: number): ChatErrorCode {
  const detail = z.object({ detail: z.object({ code: z.string() }) }).safeParse(body);
  if (detail.success && acceptedProviderCodes.has(detail.data.detail.code)) {
    return detail.data.detail.code as ChatErrorCode;
  }
  if (status === 422) {
    const validation = z.object({ detail: z.array(z.object({ loc: z.array(z.union([z.string(), z.number()])) })) }).safeParse(body);
    return validation.success && validation.data.detail.some(({ loc }) =>
      loc.includes("walletAddress") || loc.includes("wallet_address")) ? "INVALID_WALLET" : "INVALID_REQUEST";
  }
  if (status === 409) return "SESSION_EXPIRED";
  if (status === 429) return "AI_RATE_LIMITED";
  if (status === 504) return "AGENT_TIMEOUT";
  if (status === 400 || status === 413 || status === 415) return "INVALID_REQUEST";
  return "AGENT_UNAVAILABLE";
}

export async function sendAgentMessage(
  input: ChatRequest,
  options: { signal?: AbortSignal; fetcher?: typeof fetch; timeoutMs?: number } = {},
): Promise<ChatResponse> {
  const request = agentChatRequestSchema.safeParse(input);
  if (!request.success) throw new AgentChatError("INVALID_REQUEST");
  const timeout = AbortSignal.timeout(options.timeoutMs ?? CHAT_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const response = await (options.fetcher ?? fetch)("/api/v1/agent/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request.data),
      signal,
    });
    const raw: unknown = await response.json().catch(error => {
      if (signal.aborted) throw error;
      return null;
    });
    if (!response.ok) throw new AgentChatError(chatErrorCode(raw, response.status));
    const result = agentChatResponseSchema.safeParse(raw);
    if (!result.success || result.data.walletAddress !== input.walletAddress
      || (input.sessionId && result.data.sessionId !== input.sessionId)
      || (result.data.tradingProfile && result.data.tradingProfile.walletAddress !== input.walletAddress)) {
      throw new AgentChatError("INVALID_RESPONSE");
    }
    if (result.data.metadata.analysisError) throw new AgentChatError("ANALYZER_FAILED");
    return result.data;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    if (timeout.aborted) throw new AgentChatError("AGENT_TIMEOUT");
    if (error instanceof AgentChatError) throw error;
    throw new AgentChatError("AGENT_UNAVAILABLE");
  }
}
