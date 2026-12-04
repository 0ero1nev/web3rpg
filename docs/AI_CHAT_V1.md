# Wallet AI Chat v1

## Layout and data flow

The dedicated page is `/copilot/<wallet>`. On desktop, the left 55% is the cached wallet report and the right 45% is chat. Tablet and mobile use Analysis / Chat tabs. Both desktop panels scroll independently; the chat input stays at the bottom of the chat panel. The palette and card framing reuse the Persona result's cream paper, navy outlines, yellow accent and blue shadow.

The report uses `PersonaCard` and `TradingProfileView` with the exact result cached by the wallet analysis page. Opening chat does not call `/api/analyze-wallet`. If there is no cached report, the page links back to the result page instead of showing invented data. Suggested prompts are reduced when trading metrics are unavailable.

The browser uses a Zustand cache for wallet, selected session, conversation list, messages, sending state, tool events and errors. The Agent's SQLite database is the source of truth for conversation history. A random browser owner token is stored in localStorage and sent in `X-Chat-Owner`; sessions are scoped by that token and the wallet address. The selected session ID is saved per wallet, so a refresh restores the same conversation. A different browser profile or cleared storage has a different owner token and cannot list the prior sessions.

```text
Browser /copilot/<wallet>
  -> same-origin /api/v1/chat/sessions/* proxy
  -> FastAPI persistent conversation routes
  -> existing LangGraph Agent + Responses API + Tool Registry
  -> tool events via POST SSE, matched by callId
  -> SQLite messages and bounded Responses history
```

## API

All routes require `X-Chat-Owner` (a random 32–256 character bearer token). The session routes also check the wallet address. The website's same-origin proxy forwards only that token and the request body to the configured Agent origin.

| Operation | Method and path |
| --- | --- |
| Create | `POST /api/v1/chat/sessions` with `{ "walletAddress": "..." }` |
| List | `GET /api/v1/chat/sessions?walletAddress=...` |
| Details | `GET /api/v1/chat/sessions/{sessionId}?walletAddress=...` |
| Delete | `DELETE /api/v1/chat/sessions/{sessionId}?walletAddress=...` |
| Send | `POST /api/v1/chat/sessions/{sessionId}/messages/stream?walletAddress=...` with `{ "content": "..." }` |

The send response is `text/event-stream` with `message.started`, `tool.started`, `tool.completed`, `tool.failed`, `message.completed`, or `error`. Tool events come from the backend's execution node and carry `callId`, `toolName`, `status`, and a safe summary. Completed messages and tool events are saved before `message.completed` is sent. The existing `/api/v1/agent/chat` JSON contract remains available.

## Persistence limits

`CHAT_DB_PATH` defaults to `agent-service/data/chat.sqlite3`. Put it on a persistent writable volume in deployment. The SQLite file is not shared between independent Agent instances; run one Agent instance or use a shared database migration before scaling. The existing Responses context is bounded to six exchanges per session and is stored with the conversation; all user/assistant messages remain in the history view. The owner token is a bearer secret: clearing browser storage removes access to existing sessions, and anyone holding the token can access sessions for a known wallet. The app currently has no account identity to bind sessions to.

## Manual test

1. Start the website and Agent with `AGENT_API_BASE_URL`, the analyzer token and provider keys configured.
2. Analyze a wallet, then select **打开完整 AI 对话与分析报告**. Verify the left report matches the result page and no new wallet-analysis request occurs on page open.
3. Send “分析我的亏损，并查询这些代币的当前价格。” Watch tool events expand with real statuses and matching call IDs. The Agent may report unavailable prices or provider errors; it must not invent data.
4. Refresh the browser. Verify the same session, messages and tool activity return.
5. Ask a follow-up and verify the same wallet context. Create another conversation, switch between them, then delete one.
6. Repeat at tablet and phone widths. Verify the Analysis / Chat tabs, history drawer, fixed input and safe-area spacing.

Automated checks: `agent-service/.venv/bin/python -m pytest -q`, `node --import tsx --test components/copilot/PersistentWalletChat.test.tsx lib/chat/sessionStore.test.ts`, `npx tsc --noEmit`, and `npm run build`.
