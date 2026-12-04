# Agent Chat UI implementation

The post-reveal and shareable Persona results embed the Trading Copilot between Persona evidence and Trading Profile. The standalone route `/copilot/<walletAddress>` loads the cached Persona and, on narrow screens, provides separate Chat and Wallet & evidence views. Both layouts use the same chat component and wallet-bound session logic.

## API and sessions

The UI sends complete JSON requests to the same-origin `POST /api/v1/agent/chat`. The gateway forwards to the existing FastAPI endpoint using the server-only `AGENT_API_BASE_URL`. In Vinext local development, put the origin in the project's ignored `.env.local`, for example `AGENT_API_BASE_URL=http://127.0.0.1:8000`. Run FastAPI with the environment described in the Agent README. Hosted use requires a reachable FastAPI origin and application server authentication or equivalent deployment network restrictions.

The request contains `walletAddress`, `message` and optional `sessionId`. The response carries `requestId`, `sessionId`, `walletAddress`, `answer`, `analysisUsed`, `toolCalls`, `toolsUsed`, and the optional Persona, Trading Profile, and quality data. The client validates the fields it renders and rejects mismatched wallet or session IDs. It renders the reply after the full JSON response arrives. Tool names and counts come from completed backend calls. The evidence panel uses structured analyzer output and omits missing metrics.

The restored FastAPI checkout accepted only stateless requests. This change adds a small in-process session store to the existing route and passes the last six exchanges to LangGraph. It also exposes safe quota and rate-limit codes separately. The server binds each opaque session ID to one wallet, holds up to 500 sessions, expires idle entries after 30 minutes and rejects overlapping requests. Browser conversations last for the current visit. New conversations and wallet changes start with no prior session ID. Expired sessions can be replaced and the failed question resent explicitly. A retry following a lost response has no server idempotency key.

The default Agent deadline is 150 seconds, the gateway allows 155 seconds, and the client allows 165 seconds. If the Agent timeout is increased, align the gateway, browser, and hosting timeouts. Agent restarts discard all sessions. Multiple instances require sticky routing or a future shared store.

## Files

- New route and UI in `app/copilot/[wallet]/page.tsx` and `components/copilot/`.
- New JSON client and same-origin gateway in `services/agentApi.ts` and `app/api/v1/agent/chat/route.ts`.
- New bounded session store in `agent-service/app/core/chat_sessions.py`. The existing chat route, schemas, graph and model client gained session fields, tool records and safe error codes.
- Inline chat in `app/result/[wallet]/page.tsx` and `components/WalletRpg.tsx`. `app/layout.tsx` imports the scoped styles.
- New client and browser checks in `lib/analysis/agentApi.test.ts` and `scripts/test-copilot-browser.mjs`, alongside additions to `agent-service/tests/test_chat_api.py`.

## Verification

- 126 TypeScript tests and 22 Python tests passed, along with the type check and Vinext build.
- Chrome exercised inline chat on the Persona result, the empty state, sending, loading, duplicate-send inhibition, multi-turn sessions, structured evidence rendering, quota errors, retry, expired-session recovery, wallet switching, and a 390px viewport. Screenshot runs use HTTP fixtures scoped to the browser test.
- A local HTTP smoke test used the real Vinext gateway, FastAPI route and LangGraph with a mock model. It verified two turns, wallet isolation, and cross-origin rejection.
- Live OpenAI generation and public deployment remain unverified. The previous live run reported exhausted API credit. The quota, rate-limit, and unavailable-service states were exercised with test responses. The browser production path sends only real API requests.
