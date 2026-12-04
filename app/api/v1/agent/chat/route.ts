import { agentChatRequestSchema, chatErrorCode, type ChatErrorCode } from "@/services/agentApi";
import { checkAnalysisRateLimit, isValidSolanaPublicKey } from "@/lib/security/publicAnalysis";

const path = "/api/v1/agent/chat";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const fail = (status: number, code: ChatErrorCode) => Response.json({ detail: { code } }, { status, headers });

async function boundedJson(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new Error("Missing request body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 32_768) throw new Error("Request body too large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

export async function POST(request: Request) {
  const origin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "cross-site"
    || (origin && origin !== new URL(request.url).origin)) return fail(403, "INVALID_REQUEST");
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/json") {
    return fail(415, "INVALID_REQUEST");
  }
  const input = agentChatRequestSchema.safeParse(await boundedJson(request).catch(() => null));
  if (!input.success) return fail(400, "INVALID_REQUEST");
  if (!isValidSolanaPublicKey(input.data.walletAddress)) return fail(422, "INVALID_WALLET");

  const base = process.env.AGENT_API_BASE_URL;
  if (!base) return fail(503, "AGENT_UNAVAILABLE");
  const rate = checkAnalysisRateLimit(request, Date.now(), "agent-chat");
  if (!rate.allowed) {
    return Response.json({ detail: { code: "CHAT_RATE_LIMITED" } }, {
      status: 429, headers: { ...headers, "Retry-After": String(rate.retryAfterSeconds) },
    });
  }
  const timeout = AbortSignal.timeout(155_000);
  try {
    const url = new URL(path, base);
    if (!["https:", "http:"].includes(url.protocol)) return fail(503, "AGENT_UNAVAILABLE");
    const upstream = await fetch(url, {
      method: "POST",
      body: JSON.stringify(input.data),
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.any([request.signal, timeout]),
    });
    if (upstream.status >= 300 && upstream.status < 400) return fail(502, "AGENT_UNAVAILABLE");
    const data: unknown = await upstream.json().catch(error => {
      if (timeout.aborted) throw error;
      return null;
    });
    if (!upstream.ok) return fail(upstream.status, chatErrorCode(data, upstream.status));
    if (data === null) return fail(502, "INVALID_RESPONSE");
    return Response.json(data, { headers });
  } catch {
    return timeout.aborted ? fail(504, "AGENT_TIMEOUT") : fail(503, "AGENT_UNAVAILABLE");
  }
}
