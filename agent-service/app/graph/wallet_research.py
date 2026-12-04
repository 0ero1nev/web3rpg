"""Explicit wallet -> token -> price workflow using the existing tool registry."""
from __future__ import annotations

from typing import Any
from uuid import uuid4

from langgraph.graph import END, START, StateGraph

from app.clients.analyzer_client import AnalyzerClientError, safe_analyzer_error
from app.core.config import Settings
from app.graph.state import ToolCall, WalletResearchState
from app.schemas.agent import ChatRequest, is_solana_public_key
from app.tools.market_data import DexScreenerClient, MarketDataError
from app.tools.registry import REGISTRY, ToolContext
from app.tools.wallet_tools import WalletAnalyzer


def build_wallet_research_workflow(
    *, analyzer: WalletAnalyzer, market: DexScreenerClient, settings: Settings,
):
    def step(state: WalletResearchState) -> int:
        return state.get("graph_steps", 0) + 1

    def context(state: WalletResearchState) -> ToolContext:
        return ToolContext(
            request=ChatRequest(wallet_address=state["wallet_address"], message=state["user_query"]),
            analyzer=analyzer, market=market, snapshot=state.get("snapshot"),
        )

    async def validate_input(state: WalletResearchState) -> dict[str, Any]:
        if not is_solana_public_key(state["wallet_address"]):
            raise ValueError("Invalid Solana wallet address.")
        return {
            "graph_steps": step(state), "wallet_analysis": None,
            "token_addresses": [], "token_prices": {}, "errors": [],
            "tool_calls": 0, "tools_used": [], "execution_status": "RUNNING",
        }

    async def analyze_wallet(state: WalletResearchState) -> dict[str, Any]:
        if state["tool_calls"] >= settings.agent_max_tool_calls:
            return {"graph_steps": step(state), "errors": [{"code": "TOOL_LIMIT_REACHED"}]}
        call = ToolCall(call_id=str(uuid4()), name="analyze_wallet",
                        arguments={"wallet_address": state["wallet_address"]})
        tool_context = context(state)
        try:
            analysis = await REGISTRY.execute(call, tool_context, settings.tool_execution_timeout)
            return {"graph_steps": step(state), "wallet_analysis": analysis,
                    "snapshot": tool_context.snapshot,
                    "tool_calls": state["tool_calls"] + 1, "tools_used": [*state["tools_used"], call.name]}
        except AnalyzerClientError as error:
            safe = safe_analyzer_error(error)
            return {"graph_steps": step(state), "wallet_analysis": None,
                    "errors": [*state["errors"], {"code": safe["kind"], "message": safe["message"]}],
                    "tool_calls": state["tool_calls"] + 1, "tools_used": [*state["tools_used"], call.name]}
        except TimeoutError:
            return {"graph_steps": step(state), "wallet_analysis": None,
                    "errors": [*state["errors"], {"code": "TOOL_TIMEOUT"}],
                    "tool_calls": state["tool_calls"] + 1, "tools_used": [*state["tools_used"], call.name]}

    def after_analysis(state: WalletResearchState) -> str:
        return "extract_tokens" if state.get("wallet_analysis") else "aggregate_results"

    async def extract_tokens(state: WalletResearchState) -> dict[str, Any]:
        analysis = state["wallet_analysis"] or {}
        addresses = analysis.get("tokenAddresses", [])
        # The analyzer's output is authoritative; choose a bounded, stable subset.
        selected = list(dict.fromkeys(address for address in addresses
                                      if isinstance(address, str) and is_solana_public_key(address)))[:3]
        return {"graph_steps": step(state), "token_addresses": selected}

    def after_extract(state: WalletResearchState) -> str:
        return "query_prices" if state.get("token_addresses") else "aggregate_results"

    async def query_prices(state: WalletResearchState) -> dict[str, Any]:
        tool_context = context(state)
        prices = dict(state["token_prices"])
        errors = list(state["errors"])
        calls = state["tool_calls"]
        used = list(state["tools_used"])
        for address in state["token_addresses"]:
            if calls >= settings.agent_max_tool_calls:
                errors.append({"code": "TOOL_LIMIT_REACHED"})
                break
            call = ToolCall(call_id=str(uuid4()), name="get_token_price",
                            arguments={"token_address": address})
            try:
                prices[address] = await REGISTRY.execute(call, tool_context, settings.tool_execution_timeout)
                if not prices[address].get("available"):
                    errors.append({"code": prices[address].get("reason", "PRICE_UNAVAILABLE"),
                                   "tokenAddress": address})
            except MarketDataError as error:
                errors.append({"code": error.code, "tokenAddress": address})
                prices[address] = {"available": False, "reason": error.code}
            except TimeoutError:
                errors.append({"code": "TOOL_TIMEOUT", "tokenAddress": address})
                prices[address] = {"available": False, "reason": "TOOL_TIMEOUT"}
            calls += 1
            used.append(call.name)
        return {"graph_steps": step(state), "token_prices": prices,
                "errors": errors, "tool_calls": calls, "tools_used": used}

    async def aggregate_results(state: WalletResearchState) -> dict[str, Any]:
        if not state.get("wallet_analysis"):
            status = "FAILED"
        elif state.get("errors"):
            status = "PARTIAL"
        else:
            status = "COMPLETED"
        return {"graph_steps": step(state), "execution_status": status}

    async def generate_response(state: WalletResearchState) -> dict[str, Any]:
        analysis = state.get("wallet_analysis")
        if not analysis:
            answer = "钱包分析未完成，暂时无法查询该钱包关联代币的价格。"
        else:
            persona = analysis.get("personaResult") or {}
            name = persona.get("name") or "暂无可用画像"
            lines = [f"钱包画像：{name}。"]
            if not state.get("token_addresses"):
                lines.append("分析结果中没有可查询的 Solana 代币地址。")
            for address in state.get("token_addresses", []):
                price = state.get("token_prices", {}).get(address)
                if price and price.get("available"):
                    lines.append(f"{address}：当前约 ${price['priceUsd']} USD（{price['source']}）。")
                else:
                    lines.append(f"{address}：当前价格不可用。")
            if state.get("errors"):
                lines.append("部分数据获取失败，结果可能不完整。")
            answer = "\n".join(lines)
        return {"graph_steps": step(state), "final_answer": answer}

    graph = StateGraph(WalletResearchState)
    for name, node in (
        ("validate_input", validate_input), ("analyze_wallet", analyze_wallet),
        ("extract_tokens", extract_tokens), ("query_prices", query_prices),
        ("aggregate_results", aggregate_results), ("generate_response", generate_response),
    ):
        graph.add_node(name, node)
    graph.add_edge(START, "validate_input")
    graph.add_edge("validate_input", "analyze_wallet")
    graph.add_conditional_edges("analyze_wallet", after_analysis,
                                {"extract_tokens": "extract_tokens", "aggregate_results": "aggregate_results"})
    graph.add_conditional_edges("extract_tokens", after_extract,
                                {"query_prices": "query_prices", "aggregate_results": "aggregate_results"})
    graph.add_edge("query_prices", "aggregate_results")
    graph.add_edge("aggregate_results", "generate_response")
    graph.add_edge("generate_response", END)
    return graph.compile()


async def run_wallet_research(workflow: Any, *, session_id: str, wallet_address: str,
                              user_query: str, maximum_steps: int) -> WalletResearchState:
    return await workflow.ainvoke(
        {"session_id": session_id, "wallet_address": wallet_address, "user_query": user_query},
        config={"recursion_limit": maximum_steps},
    )
