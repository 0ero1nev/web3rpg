from __future__ import annotations

import asyncio
from typing import Any
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from langgraph.errors import GraphRecursionError

from app.clients.openai_client import ModelRequestError
from app.core.chat_sessions import ChatSessions, SessionError
from app.core.config import Settings
from app.graph.workflow import run_workflow
from app.schemas.agent import ChatRequest, ChatResponse


router = APIRouter(prefix="/api/v1/agent", tags=["agent"])


def _limitations(state: dict[str, Any]) -> list[str]:
    trading = state.get("trading_profile")
    if trading is not None:
        return trading.data_quality.limitations
    analysis = state.get("analysis")
    if analysis is None:
        return []
    quality = analysis.data_quality
    limitations: list[str] = []
    if not quality.history_complete:
        limitations.append("Wallet history reached the configured analysis window and is partial.")
    if quality.historical_pricing_status != "OK":
        limitations.append(
            f"Historical pricing coverage is {quality.historical_pricing_status.lower()}."
        )
    if quality.pricing_coverage < 1:
        limitations.append(
            f"Current holding pricing coverage is {quality.pricing_coverage:.0%}."
        )
    return limitations


@router.post("/chat", response_model=ChatResponse, response_model_by_alias=True)
async def chat(payload: ChatRequest, request: Request) -> ChatResponse:
    workflow = request.app.state.workflow
    settings: Settings = request.app.state.settings
    sessions = getattr(request.app.state, "chat_sessions", None)
    if sessions is None:
        sessions = request.app.state.chat_sessions = ChatSessions()
    try:
        session_id, session = sessions.begin(payload.session_id, payload.wallet_address)
    except SessionError as exc:
        raise HTTPException(status_code=409, detail={"code": str(exc)}) from None

    answer = None
    tool_items: list[dict[str, Any]] = []
    history = session.history
    try:
        async with asyncio.timeout(settings.agent_request_timeout):
            state = await run_workflow(
                workflow,
                payload,
                maximum_steps=settings.agent_max_graph_steps,
                history=history,
            )
        if not state.get("analysis_error"):
            answer = state.get("answer") or None
            events = [
                item for item in state.get("model_messages", [])[len(history) + 1 :]
                if item.get("type") in {"function_call", "function_call_output"}
            ]
            calls = {item.get("call_id"): item for item in events
                     if item["type"] == "function_call" and item.get("call_id")}
            outputs = {item.get("call_id"): item for item in events
                       if item["type"] == "function_call_output" and item.get("call_id")}
            matched = calls.keys() & outputs.keys()
            tool_items = [item for item in events if item.get("call_id") in matched]
    except TimeoutError as exc:
        raise HTTPException(status_code=504, detail={"code": "AGENT_TIMEOUT"}) from exc
    except ModelRequestError as exc:
        raise HTTPException(status_code=exc.status, detail={"code": exc.code}) from None
    except GraphRecursionError as exc:
        raise HTTPException(status_code=503, detail="Agent step limit exceeded.") from exc
    except (ValueError, RuntimeError) as exc:
        raise HTTPException(status_code=400, detail={"code": "AGENT_REQUEST_FAILED"}) from exc
    finally:
        sessions.finish(
            session_id, session, payload.message, answer,
            new=payload.session_id is None, tool_items=tool_items,
        )

    analysis = state.get("analysis")
    trading = state.get("trading_profile")
    snapshot = state.get("snapshot")
    return ChatResponse(
        request_id=uuid4(),
        session_id=session_id,
        wallet_address=payload.wallet_address,
        answer=state.get("answer") or "I could not generate a response.",
        analysis_used=analysis is not None or trading is not None
            or state.get("compare_succeeded", False),
        tool_calls=state.get("tool_calls", 0),
        tools_used=state.get("tools_used", []),
        tool_events=state.get("tool_events", []),
        knowledge_sources=state.get("knowledge_sources", []),
        persona_result=analysis.persona_result if analysis else None,
        data_quality=snapshot.data_quality if snapshot else None,
        analysis_diagnostics=getattr(snapshot, "analysis_diagnostics", None) if snapshot else None,
        trading_profile=trading,
        limitations=_limitations(state),
        metadata={
            "contractVersion": "v1" if snapshot else None,
            "analysisError": state.get("analysis_error"),
            "analysisJob": state.get("analysis_job_pending"),
        },
    )
