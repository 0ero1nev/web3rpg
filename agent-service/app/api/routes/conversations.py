"""Owner-scoped persistent conversations and actual tool-event SSE."""
from __future__ import annotations

import asyncio
import json
from uuid import UUID, uuid4

from fastapi import APIRouter, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from langgraph.errors import GraphRecursionError
from pydantic import BaseModel

from app.clients.openai_client import ModelRequestError
from app.core.chat_sessions import ChatSessions, SessionError
from app.graph.workflow import run_workflow
from app.schemas.agent import ChatRequest, is_solana_public_key

router = APIRouter(prefix="/api/v1/chat/sessions", tags=["chat-sessions"])


def owner_token(value: str | None) -> str:
    if value is None or not 32 <= len(value) <= 256:
        raise HTTPException(status_code=401, detail={"code": "OWNER_TOKEN_REQUIRED"})
    return value


def valid_wallet(value: str) -> str:
    if not is_solana_public_key(value):
        raise HTTPException(status_code=422, detail={"code": "INVALID_WALLET"})
    return value


class CreateSession(BaseModel):
    walletAddress: str


class MessageInput(BaseModel):
    content: str


@router.post("")
async def create_session(payload: CreateSession, request: Request, x_chat_owner: str | None = Header(default=None)):
    return request.app.state.chat_history.create(valid_wallet(payload.walletAddress), owner_token(x_chat_owner))


@router.get("")
async def list_sessions(request: Request, walletAddress: str = Query(...), x_chat_owner: str | None = Header(default=None)):
    return {"sessions": request.app.state.chat_history.list(valid_wallet(walletAddress), owner_token(x_chat_owner))}


@router.get("/{session_id}")
async def get_session(session_id: UUID, request: Request, walletAddress: str = Query(...),
                      x_chat_owner: str | None = Header(default=None)):
    item = request.app.state.chat_history.get(str(session_id), valid_wallet(walletAddress), owner_token(x_chat_owner))
    if item is None:
        raise HTTPException(status_code=404, detail={"code": "SESSION_NOT_FOUND"})
    return {key: value for key, value in item.items() if key != "turns"}


@router.delete("/{session_id}")
async def delete_session(session_id: UUID, request: Request, walletAddress: str = Query(...),
                         x_chat_owner: str | None = Header(default=None)):
    wallet, owner = valid_wallet(walletAddress), owner_token(x_chat_owner)
    if not request.app.state.chat_history.delete(str(session_id), wallet, owner):
        raise HTTPException(status_code=404, detail={"code": "SESSION_NOT_FOUND"})
    sessions = getattr(request.app.state, "chat_sessions", None)
    if sessions:
        sessions.records.pop(session_id, None)
    return {"deleted": True}


def frame(event: str, data: dict) -> bytes:
    return f"event: {event}\ndata: {json.dumps(data, separators=(',', ':'))}\n\n".encode()


@router.post("/{session_id}/messages/stream")
async def stream_message(session_id: UUID, payload: MessageInput, request: Request,
                         walletAddress: str = Query(...), x_chat_owner: str | None = Header(default=None)):
    wallet, owner = valid_wallet(walletAddress), owner_token(x_chat_owner)
    content = payload.content.strip()
    if not content or len(content) > 4000:
        raise HTTPException(status_code=422, detail={"code": "INVALID_REQUEST"})
    store = request.app.state.chat_history
    record = store.get(str(session_id), wallet, owner)
    if record is None:
        raise HTTPException(status_code=404, detail={"code": "SESSION_NOT_FOUND"})
    sessions = getattr(request.app.state, "chat_sessions", None)
    if sessions is None:
        sessions = request.app.state.chat_sessions = ChatSessions()
    sessions.restore(session_id, wallet, record["turns"])
    try:
        _, session = sessions.begin(session_id, wallet)
    except SessionError as exc:
        raise HTTPException(status_code=409, detail={"code": str(exc)}) from None
    queue: asyncio.Queue[tuple[str, dict] | None] = asyncio.Queue()

    async def sink(event: dict):
        await queue.put((f"tool.{event['status'] if event['status'] != 'running' else 'started'}", event))

    async def worker():
        answer = None
        tool_items = []
        finished = False
        try:
            await queue.put(("message.started", {"sessionId": str(session_id)}))
            settings = request.app.state.settings
            async with asyncio.timeout(settings.agent_request_timeout):
                state = await run_workflow(
                    request.app.state.workflow,
                    ChatRequest(wallet_address=wallet, message=content, session_id=session_id),
                    maximum_steps=settings.agent_max_graph_steps,
                    history=session.history, event_sink=sink,
                )
            answer = state.get("answer") or "无法生成回复。"
            events = [item for item in state.get("model_messages", [])[len(session.history) + 1:]
                      if item.get("type") in {"function_call", "function_call_output"}]
            calls = {item.get("call_id") for item in events if item["type"] == "function_call"}
            outputs = {item.get("call_id") for item in events if item["type"] == "function_call_output"}
            tool_items = [item for item in events if item.get("call_id") in calls & outputs]
            sessions.finish(session_id, session, content, answer, new=False, tool_items=tool_items)
            finished = True
            store.append(str(session_id), wallet, owner, content, answer,
                         state.get("tool_events", []), session.turns,
                         knowledge_sources=state.get("knowledge_sources", []))
            await queue.put(("message.completed", {
                "sessionId": str(session_id), "answer": answer,
                "toolsUsed": state.get("tools_used", []), "toolEvents": state.get("tool_events", []),
                "analysisUsed": bool(state.get("analysis") or state.get("trading_profile") or state.get("compare_succeeded")),
                "personaResult": state["analysis"].persona_result.model_dump(by_alias=True, mode="json") if state.get("analysis") and state["analysis"].persona_result else None,
                "dataQuality": state["snapshot"].data_quality.model_dump(by_alias=True, mode="json") if state.get("snapshot") else None,
                "knowledgeSources": state.get("knowledge_sources", []),
                "analysisJob": state.get("analysis_job_pending"),
                "limitations": [], "status": "completed",
            }))
        except (TimeoutError, ModelRequestError, GraphRecursionError) as exc:
            code = exc.code if isinstance(exc, ModelRequestError) else "AGENT_TIMEOUT" if isinstance(exc, TimeoutError) else "AGENT_STEP_LIMIT"
            await queue.put(("error", {"code": code}))
        except (ValueError, RuntimeError):
            await queue.put(("error", {"code": "AGENT_REQUEST_FAILED"}))
        except Exception:
            await queue.put(("error", {"code": "CHAT_PERSISTENCE_FAILED"}))
        finally:
            if not finished:
                sessions.finish(session_id, session, content, None, new=False)
            await queue.put(None)

    task = asyncio.create_task(worker())

    async def stream():
        try:
            while (item := await queue.get()) is not None:
                yield frame(*item)
        finally:
            if not task.done():
                task.cancel()

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
