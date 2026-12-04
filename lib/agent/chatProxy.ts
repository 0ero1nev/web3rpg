import { isValidSolanaPublicKey } from "@/lib/security/publicAnalysis";

export async function proxyChatSessions(request: Request, segments: string[] = []) {
  const origin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "cross-site" ||
      (origin && origin !== new URL(request.url).origin)) return Response.json({ detail: { code: "INVALID_REQUEST" } }, { status: 403 });
  const owner = request.headers.get("x-chat-owner");
  if (!owner || owner.length < 32 || owner.length > 256) return Response.json({ detail: { code: "OWNER_TOKEN_REQUIRED" } }, { status: 401 });
  const wallet = new URL(request.url).searchParams.get("walletAddress");
  if (request.method !== "POST" || segments.length > 0) {
    if (!isValidSolanaPublicKey(wallet)) return Response.json({ detail: { code: "INVALID_WALLET" } }, { status: 422 });
  }
  if (segments.length > 0 && !(
    (segments.length === 1 && /^[\da-f-]{36}$/i.test(segments[0])) ||
    (segments.length === 3 && /^[\da-f-]{36}$/i.test(segments[0]) && segments[1] === "messages" && segments[2] === "stream")
  )) return Response.json({ detail: { code: "INVALID_REQUEST" } }, { status: 404 });
  const base = process.env.AGENT_API_BASE_URL;
  if (!base) return Response.json({ detail: { code: "AGENT_UNAVAILABLE" } }, { status: 503 });
  const upstreamUrl = new URL(`/api/v1/chat/sessions${segments.length ? `/${segments.join("/")}` : ""}`, base);
  if (wallet) upstreamUrl.searchParams.set("walletAddress", wallet);
  let body: string | undefined;
  if (request.method === "POST") {
    body = await request.text();
    if (body.length > 16_384) return Response.json({ detail: { code: "INVALID_REQUEST" } }, { status: 413 });
  }
  try {
    const upstream = await fetch(upstreamUrl, {
      method: request.method, body,
      headers: { "x-chat-owner": owner, ...(body ? { "Content-Type": "application/json" } : {}) },
      cache: "no-store", redirect: "manual",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(175_000)]),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { "Content-Type": upstream.headers.get("content-type") ?? "application/json",
                 "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch {
    return Response.json({ detail: { code: "AGENT_UNAVAILABLE" } }, { status: 503 });
  }
}
