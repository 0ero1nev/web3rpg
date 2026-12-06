from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Awaitable, Callable, TypedDict

from app.schemas.agent import ChatRequest
from app.schemas.trading import TradingProfile
from app.schemas.wallet import WalletProfile, WalletToolResult


@dataclass(frozen=True)
class ToolCall:
    call_id: str
    name: str
    arguments: dict[str, Any]


@dataclass(frozen=True)
class ModelDecision:
    text: str | None = None
    tool_call: ToolCall | None = None
    tool_calls: list[ToolCall] | None = None
    response_items: list[dict[str, Any]] | None = None


class AgentState(TypedDict, total=False):
    request: ChatRequest
    history: list[dict[str, Any]]
    model_messages: list[dict[str, Any]]
    pending_tool_call: ToolCall | None
    pending_tool_calls: list[ToolCall]
    analysis: WalletToolResult | None
    snapshot: WalletProfile | None
    trading_profile: TradingProfile | None
    trading_profile_requested: bool
    compare_succeeded: bool
    lookup_error: dict[str, Any] | None
    analysis_error: dict[str, Any] | None
    analysis_job_pending: dict[str, str] | None
    tool_calls: int
    tools_used: list[str]
    graph_steps: int
    answer: str | None
    tool_events: list[dict[str, Any]]
    knowledge_sources: list[dict[str, Any]]
    token_reference_unverified: bool
    event_sink: Callable[[dict[str, Any]], Awaitable[None]] | None


class WalletResearchState(TypedDict, total=False):
    session_id: str
    wallet_address: str
    user_query: str
    wallet_analysis: dict[str, Any] | None
    token_addresses: list[str]
    token_prices: dict[str, dict[str, Any]]
    execution_status: str
    errors: list[dict[str, Any]]
    final_answer: str
    tool_calls: int
    tools_used: list[str]
    graph_steps: int
    snapshot: WalletProfile | None
