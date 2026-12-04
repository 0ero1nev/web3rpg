from __future__ import annotations

import json
import re
from typing import Any, Awaitable, Callable

from langgraph.graph import END, START, StateGraph

from app.clients.analyzer_client import AnalyzerClientError, AnalyzerErrorKind, safe_analyzer_error
from app.clients.openai_client import WalletReasoningModel
from app.core.config import Settings
from app.graph.state import AgentState
from app.rag.retrieve import (KnowledgeCollectionUnavailable, KnowledgeEmbeddingError,
                              KnowledgeModelMismatch, KnowledgeRetriever)
from app.schemas.agent import ChatRequest, is_solana_public_key
from app.tools.market_data import DexScreenerClient, MarketDataError
from app.tools.registry import REGISTRY, ToolContext, UnverifiedTokenReference
from app.tools.trading_summary import summarize_trading_profile
from app.tools.wallet_tools import WalletAnalyzer


def _prior_token_addresses(history: list[dict[str, Any]], wallet: str) -> frozenset[str]:
    """Only trust addresses returned by completed tools in this wallet's saved turns."""
    calls = {item.get("call_id"): item.get("name") for item in history
             if item.get("type") == "function_call"}
    wallet_tokens: set[str] = set()
    queried_tokens: set[str] = set()
    for item in history:
        if item.get("type") != "function_call_output":
            continue
        name = calls.get(item.get("call_id"))
        if name not in {"analyze_wallet", "get_token_info", "get_token_price"}:
            continue
        try:
            output = json.loads(item["output"])
        except (KeyError, TypeError, ValueError):
            continue
        if not isinstance(output, dict) or "error" in output:
            continue
        if name == "analyze_wallet":
            if output.get("walletAddress") != wallet:
                continue
            candidates = output.get("tokenAddresses", [])
        else:
            candidates = [output.get("tokenAddress")]
        if isinstance(candidates, list):
            valid = {token for token in candidates if isinstance(token, str) and is_solana_public_key(token)}
            if name == "analyze_wallet":
                wallet_tokens.update(valid)
            else:
                queried_tokens.update(valid)
    spoken = [item.get("content") for item in history if item.get("role") in {"user", "assistant"}]
    discussed = {token for token in wallet_tokens if any(
        isinstance(content, str) and token in content for content in spoken)}
    return frozenset(discussed | queried_tokens)


def _tool_evidence(name: str, output: dict[str, Any]) -> dict[str, str]:
    """Small allowlist of actual tool fields for the expandable UI activity."""
    details: dict[str, str] = {}
    if name == "get_trading_profile":
        period = output.get("period") or {}
        quality = output.get("dataQuality") or {}
        if isinstance(period, dict) and period.get("id"):
            details["统计周期"] = str(period["id"])
        if isinstance(quality, dict):
            if isinstance(quality.get("observedSwaps"), int):
                details["观察到的 Swap"] = str(quality["observedSwaps"])
            if isinstance(quality.get("historyComplete"), bool):
                details["历史完整"] = "是" if quality["historyComplete"] else "否"
        metrics = output.get("metrics") or {}
        if isinstance(metrics, dict):
            for key, metric in metrics.items():
                if not isinstance(metric, dict):
                    continue
                status = metric.get("availability")
                value = metric.get("value")
                if status == "UNAVAILABLE" or value is None:
                    details[key] = f"不可用；样本 {metric.get('sampleCount', metric.get('sampleSize', 0))}"
                elif status in {"AVAILABLE", "PARTIAL"} and isinstance(value, (int, float)):
                    details[key] = (f"{value} {metric.get('unit', '')}；{status}；"
                                    f"样本 {metric.get('sampleCount', metric.get('sampleSize', 0))}")
    elif name == "analyze_wallet":
        persona = output.get("personaResult") or {}
        quality = output.get("dataQuality") or {}
        if isinstance(persona, dict) and persona.get("name"):
            details["人格结果"] = str(persona["name"])
        if isinstance(quality, dict):
            if isinstance(quality.get("historyComplete"), bool):
                details["历史完整"] = "是" if quality["historyComplete"] else "否"
            if isinstance(quality.get("pricingCoverage"), (int, float)):
                details["估值覆盖率"] = str(quality["pricingCoverage"])
    elif name in {"get_token_info", "get_token_price"}:
        for source, label in (("source", "数据源"), ("observedAt", "查询时间"),
                              ("priceUsd", "当前价格 USD"), ("reason", "不可用原因")):
            value = output.get(source)
            if isinstance(value, (str, int, float)):
                details[label] = str(value)[:120]
    elif name == "search_knowledge":
        results = output.get("results") or []
        details["知识结果"] = str(output.get("total_results", 0))
        for index, item in enumerate(results[:3], 1):
            if isinstance(item, dict) and isinstance(item.get("section"), str):
                details[f"来源 {index}"] = str(item["section"])[:120]
    return details


_FILE_REFERENCE = re.compile(r"(?<![\w])(?:[\w.-]+/)*[\w.-]+\.(?:md|ts|tsx|py)(?![\w])")
_MARKDOWN_CITATION = re.compile(r"\[([^\]]+)\]\(([^)]+)\)")
_NUMBER_CITATION = re.compile(r"(?<!\w)\[\d+\]|【\d+】")


def _verified_knowledge_answer(answer: str, sources: list[dict[str, Any]]) -> str:
    """Leave source attribution to server-verified metadata, not model citations."""
    allowed = {part.strip() for item in sources for part in str(item.get("source", "")).split(";")}
    answer = _MARKDOWN_CITATION.sub(lambda match: match.group(1), answer)
    answer = _NUMBER_CITATION.sub("", answer)
    return _FILE_REFERENCE.sub(lambda match: match.group(0) if match.group(0) in allowed
                               else "未核实来源", answer)


def _step(state: AgentState) -> int:
    return state.get("graph_steps", 0) + 1


def build_workflow(
    *,
    model: WalletReasoningModel,
    analyzer: WalletAnalyzer,
    settings: Settings,
    market: DexScreenerClient | None = None,
    knowledge_retriever: KnowledgeRetriever | None = None,
):
    market = market or DexScreenerClient()
    async def validate_input(state: AgentState) -> dict[str, Any]:
        request = state["request"]
        if not is_solana_public_key(request.wallet_address):
            raise ValueError("Invalid Solana wallet address.")
        return {
            "graph_steps": _step(state),
            "tool_calls": 0,
            "analysis": None,
            "analysis_error": None,
            "tool_events": [],
            "knowledge_sources": [],
            "token_reference_unverified": False,
            "model_messages": [*state.get("history", []), {
                "role": "user",
                "content": [{
                    "type": "input_text",
                    "text": (
                        f"Wallet: {request.wallet_address}\n"
                        f"Question: {request.message}"
                    ),
                }],
            }],
        }

    async def agent(state: AgentState) -> dict[str, Any]:
        decision = await model.decide(state["model_messages"])
        messages = list(state["model_messages"])
        if decision.response_items:
            messages.extend(decision.response_items)
        return {
            "graph_steps": _step(state),
            "model_messages": messages,
            "pending_tool_call": decision.tool_call,
            "pending_tool_calls": decision.tool_calls or ([decision.tool_call] if decision.tool_call else []),
            "answer": decision.text,
        }

    def route_after_agent(state: AgentState) -> str:
        return "tools" if state.get("pending_tool_calls") else "generate_response"

    async def tools(state: AgentState) -> dict[str, Any]:
        calls = state.get("pending_tool_calls", [])
        if not calls:
            raise RuntimeError("Tool node reached without pending calls.")
        sink = state.get("event_sink")
        async def skip_batch(code: str) -> None:
            if sink:
                for call in calls:
                    await sink({"callId": call.call_id, "toolName": call.name, "status": "skipped",
                                "summary": "工具校验未通过，本批调用未执行", "error": code})
        if state.get("tool_calls", 0) + len(calls) > settings.agent_max_tool_calls:
            await skip_batch("TOOL_CALL_LIMIT")
            raise RuntimeError("Maximum tool calls exceeded.")
        context = ToolContext(
            request=state["request"], analyzer=analyzer, market=market,
            snapshot=state.get("snapshot"), analysis=state.get("analysis"),
            trading_profile=state.get("trading_profile"),
            lookup_error=state.get("lookup_error"),
            prior_token_addresses=_prior_token_addresses(state.get("history", []), state["request"].wallet_address),
            knowledge_retriever=knowledge_retriever,
        )
        # Validate every call before executing any of them.
        try:
            for call in calls:
                REGISTRY.validate(call, state["request"], context)
        except UnverifiedTokenReference:
            # Nothing in this batch is executed. Return a tool result so the
            # model can ask for an exact mint instead of showing a raw error.
            await skip_batch("TOKEN_REFERENCE_UNVERIFIED")
            outputs = [{"type": "function_call_output", "call_id": call.call_id,
                        "output": json.dumps({"error": {"code": "TOKEN_REFERENCE_UNVERIFIED",
                                                  "message": "Ask the user for the exact token mint address."}})}
                       for call in calls]
            return {"graph_steps": _step(state),
                    "model_messages": [*state["model_messages"], *outputs],
                    "pending_tool_call": None, "pending_tool_calls": [],
                    "tool_calls": state.get("tool_calls", 0) + len(calls),
                    "token_reference_unverified": True,
                    "tool_events": [*state.get("tool_events", []),
                                    *({"callId": call.call_id, "toolName": call.name,
                                       "status": "skipped", "summary": "代币地址未获本轮或历史证据确认",
                                       "error": "TOKEN_REFERENCE_UNVERIFIED"} for call in calls)]}
        except ValueError:
            await skip_batch("TOOL_VALIDATION_FAILED")
            raise
        outputs = []
        events = list(state.get("tool_events", []))
        knowledge_sources = list(state.get("knowledge_sources", []))
        analysis_error = None
        compare_succeeded = state.get("compare_succeeded", False)
        for call in calls:
            started = {"callId": call.call_id, "toolName": call.name, "status": "running",
                       "summary": f"正在执行 {call.name}"}
            events.append(started)
            if sink:
                await sink(started)
            try:
                output = await REGISTRY.execute(call, context, settings.tool_execution_timeout)
            except AnalyzerClientError as error:
                analysis_error = safe_analyzer_error(error)
                output = {"error": analysis_error}
            except TimeoutError:
                analysis_error = {"kind": "TIMEOUT", "message": "Tool execution timed out.", "retryable": True}
                output = {"error": analysis_error}
            except MarketDataError as error:
                output = {"error": {"code": error.code, "retryable": True}}
            except KnowledgeCollectionUnavailable:
                output = {"error": {"code": "KNOWLEDGE_UNAVAILABLE", "retryable": False}}
            except KnowledgeModelMismatch:
                output = {"error": {"code": "KNOWLEDGE_MODEL_MISMATCH", "retryable": False}}
            except KnowledgeEmbeddingError:
                output = {"error": {"code": "KNOWLEDGE_EMBEDDING_FAILED", "retryable": True}}
            except Exception:
                if sink:
                    await sink({"callId": call.call_id, "toolName": call.name, "status": "failed",
                                "summary": "工具执行中断", "error": "TOOL_EXECUTION_FAILED"})
                raise
            if call.name == "compare_wallets" and "error" not in output:
                compare_succeeded = True
            if call.name == "search_knowledge" and "error" not in output:
                known_ids = {item["chunk_id"] for item in knowledge_sources}
                for item in output.get("results", []):
                    if item["chunk_id"] not in known_ids:
                        knowledge_sources.append({key: item[key] for key in (
                            "content", "source", "section", "category", "document_id", "chunk_id", "score"
                        )})
                        known_ids.add(item["chunk_id"])
            finished = {"callId": call.call_id, "toolName": call.name,
                        "status": "failed" if "error" in output else "completed",
                        "summary": "工具调用失败" if "error" in output else "工具调用完成",
                        **({"error": output["error"].get("code") or output["error"].get("kind")}
                           if "error" in output else {}),
                        **({"details": _tool_evidence(call.name, output)} if "error" not in output else {})}
            events.append(finished)
            if sink:
                await sink(finished)
            outputs.append({"type": "function_call_output", "call_id": call.call_id,
                            "output": json.dumps(output, separators=(",", ":"))})
        return {
            "graph_steps": _step(state),
            "model_messages": [*state["model_messages"], *outputs],
            "pending_tool_call": None,
            "pending_tool_calls": [],
            "analysis": context.analysis,
            "snapshot": context.snapshot,
            "trading_profile": context.trading_profile,
            "trading_profile_requested": any(call.name == "get_trading_profile" for call in calls)
                or state.get("trading_profile_requested", False),
            "lookup_error": context.lookup_error,
            "compare_succeeded": compare_succeeded,
            "analysis_error": analysis_error,
            "tool_calls": state.get("tool_calls", 0) + len(calls),
            "tools_used": [*state.get("tools_used", []), *(call.name for call in calls)],
            "tool_events": events,
            "knowledge_sources": knowledge_sources,
        }

    async def generate_response(state: AgentState) -> dict[str, Any]:
        if state.get("token_reference_unverified") and "get_token_price" not in state.get("tools_used", []):
            return {"graph_steps": _step(state),
                    "answer": "无法确定你指的是哪个代币。请提供该代币的完整 Solana mint 地址，我才能查询实时价格；当前工具不提供近期价格走势。"}
        trading_profile = state.get("trading_profile")
        new_tools = {"compare_wallets", "get_token_info", "get_token_price", "search_knowledge"}
        if trading_profile is not None and not new_tools.intersection(state.get("tools_used", [])):
            return {"graph_steps": _step(state), "answer": summarize_trading_profile(trading_profile, state["request"].message)}
        if state.get("trading_profile_requested") and not new_tools.intersection(state.get("tools_used", [])):
            return {
                "graph_steps": _step(state),
                "answer": "A trading profile is unavailable for this wallet and period.",
            }
        answer = state.get("answer")
        if not answer:
            if state.get("analysis_error"):
                answer = "I could not complete the wallet analysis. Please try again later."
            else:
                answer = "I could not generate a response."
        if "search_knowledge" in state.get("tools_used", []):
            answer = _verified_knowledge_answer(answer, state.get("knowledge_sources", []))
        return {"graph_steps": _step(state), "answer": answer}

    graph = StateGraph(AgentState)
    graph.add_node("validate_input", validate_input)
    graph.add_node("agent", agent)
    graph.add_node("tools", tools)
    graph.add_node("generate_response", generate_response)
    graph.add_edge(START, "validate_input")
    graph.add_edge("validate_input", "agent")
    graph.add_conditional_edges(
        "agent",
        route_after_agent,
        {"tools": "tools", "generate_response": "generate_response"},
    )
    graph.add_edge("tools", "agent")
    graph.add_edge("generate_response", END)
    return graph.compile()


async def run_workflow(
    workflow: Any,
    request: ChatRequest,
    *,
    maximum_steps: int,
    history: list[dict[str, Any]] | None = None,
    event_sink: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> AgentState:
    return await workflow.ainvoke(
        {"request": request, "history": history or [], "event_sink": event_sink},
        config={"recursion_limit": maximum_steps},
    )
