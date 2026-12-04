"""Explicit wallet research route using the same wallet-bound session store."""
from __future__ import annotations

import asyncio

from fastapi import APIRouter, HTTPException, Request
from langgraph.errors import GraphRecursionError

from app.core.chat_sessions import ChatSessions, SessionError
from app.graph.wallet_research import run_wallet_research
from app.schemas.agent import ChatRequest, ResearchResponse

router = APIRouter(prefix="/api/v1/agent", tags=["agent"])


@router.post("/research", response_model=ResearchResponse, response_model_by_alias=True)
async def research(payload: ChatRequest, request: Request) -> ResearchResponse:
    sessions = getattr(request.app.state, "chat_sessions", None)
    if sessions is None:
        sessions = request.app.state.chat_sessions = ChatSessions()
    try:
        session_id, session = sessions.begin(payload.session_id, payload.wallet_address)
    except SessionError as exc:
        raise HTTPException(status_code=409, detail={"code": str(exc)}) from None
    answer = None
    try:
        settings = request.app.state.settings
        async with asyncio.timeout(settings.agent_request_timeout):
            state = await run_wallet_research(
                request.app.state.research_workflow,
                session_id=str(session_id), wallet_address=payload.wallet_address,
                user_query=payload.message, maximum_steps=settings.agent_max_graph_steps,
            )
        answer = state["final_answer"]
    except TimeoutError as exc:
        raise HTTPException(status_code=504, detail={"code": "AGENT_TIMEOUT"}) from exc
    except GraphRecursionError as exc:
        raise HTTPException(status_code=503, detail={"code": "AGENT_STEP_LIMIT"}) from exc
    finally:
        sessions.finish(session_id, session, payload.message, answer,
                        new=payload.session_id is None)
    return ResearchResponse(
        session_id=session_id, wallet_address=state["wallet_address"],
        user_query=state["user_query"], wallet_analysis=state.get("wallet_analysis"),
        token_addresses=state.get("token_addresses", []),
        token_prices=state.get("token_prices", {}),
        execution_status=state["execution_status"], errors=state.get("errors", []),
        final_answer=state["final_answer"], tool_calls=state.get("tool_calls", 0),
        tools_used=state.get("tools_used", []),
    )
