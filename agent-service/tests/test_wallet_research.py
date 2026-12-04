import asyncio

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from langgraph.errors import GraphRecursionError

from app.api.routes.research import router
from app.clients.analyzer_client import AnalyzerClientError, AnalyzerErrorKind
from app.graph.wallet_research import build_wallet_research_workflow, run_wallet_research
from app.schemas.wallet import WalletProfile
from app.tools.market_data import MarketDataError
from conftest import make_settings, wallet_profile_payload

WALLET = "11111111111111111111111111111111"
OTHER = "So11111111111111111111111111111111111111112"
TOKEN = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"


class Analyzer:
    def __init__(self, tokens=None, fail=False):
        self.tokens = tokens if tokens is not None else [TOKEN]
        self.fail = fail
        self.calls = []

    async def analyze_wallet(self, address):
        self.calls.append(address)
        if self.fail:
            raise AnalyzerClientError(AnalyzerErrorKind.UPSTREAM, "Provider unavailable.", retryable=True)
        return WalletProfile.model_validate({
            **wallet_profile_payload(), "address": address,
            "holdings": [{"mint": token, "amount": 1} for token in self.tokens],
        })


class Market:
    def __init__(self, fail=False):
        self.calls = []
        self.fail = fail

    async def get_token_price(self, address):
        self.calls.append(address)
        if self.fail:
            raise MarketDataError("MARKET_DATA_UNAVAILABLE")
        return {"tokenAddress": address, "available": True, "priceUsd": 2.5,
                "source": "test source"}


async def run(analyzer=None, market=None, *, calls=4, steps=16, wallet=WALLET, session="session-a"):
    analyzer = analyzer or Analyzer()
    market = market or Market()
    settings = make_settings(agent_max_tool_calls=calls, agent_max_graph_steps=steps)
    workflow = build_wallet_research_workflow(analyzer=analyzer, market=market, settings=settings)
    return await run_wallet_research(workflow, session_id=session, wallet_address=wallet,
                                     user_query="Research my wallet and its token prices.", maximum_steps=steps)


@pytest.mark.asyncio
async def test_normal_workflow_propagates_state_and_aggregates_price():
    analyzer, market = Analyzer(), Market()
    state = await run(analyzer, market)
    assert state["session_id"] == "session-a"
    assert state["wallet_address"] == WALLET
    assert state["user_query"] == "Research my wallet and its token prices."
    assert state["wallet_analysis"]["walletAddress"] == WALLET
    assert state["token_addresses"] == [TOKEN]
    assert state["token_prices"][TOKEN]["priceUsd"] == 2.5
    assert state["execution_status"] == "COMPLETED"
    assert state["errors"] == []
    assert state["tools_used"] == ["analyze_wallet", "get_token_price"]
    assert "$2.5" in state["final_answer"]
    assert analyzer.calls == [WALLET] and market.calls == [TOKEN]


@pytest.mark.asyncio
async def test_empty_tokens_skips_price_node():
    market = Market()
    state = await run(Analyzer(tokens=[]), market)
    assert state["token_addresses"] == []
    assert state["token_prices"] == {}
    assert state["tool_calls"] == 1
    assert state["execution_status"] == "COMPLETED"
    assert market.calls == []
    assert "没有可查询" in state["final_answer"]


@pytest.mark.asyncio
async def test_wallet_analysis_failure_routes_to_final_response():
    market = Market()
    state = await run(Analyzer(fail=True), market)
    assert state["wallet_analysis"] is None
    assert state["execution_status"] == "FAILED"
    assert state["errors"][0]["code"] == "UPSTREAM"
    assert market.calls == []
    assert "钱包分析未完成" in state["final_answer"]


@pytest.mark.asyncio
async def test_price_failure_preserves_wallet_result_and_error():
    state = await run(Analyzer(), Market(fail=True))
    assert state["wallet_analysis"] is not None
    assert state["execution_status"] == "PARTIAL"
    assert state["errors"][0]["code"] == "MARKET_DATA_UNAVAILABLE"
    assert state["token_prices"][TOKEN]["available"] is False
    assert "价格不可用" in state["final_answer"]


@pytest.mark.asyncio
async def test_tool_call_limit_skips_price_without_losing_wallet_result():
    market = Market()
    state = await run(Analyzer(), market, calls=1)
    assert state["tool_calls"] == 1
    assert state["execution_status"] == "PARTIAL"
    assert state["errors"][0]["code"] == "TOOL_LIMIT_REACHED"
    assert market.calls == []


@pytest.mark.asyncio
async def test_graph_step_limit_stops_execution():
    with pytest.raises(GraphRecursionError):
        await run(steps=4)


def test_research_route_reuses_wallet_bound_session_isolation():
    settings = make_settings(agent_max_tool_calls=4, agent_max_graph_steps=16)
    app = FastAPI()
    app.include_router(router)
    app.state.settings = settings
    app.state.research_workflow = build_wallet_research_workflow(
        analyzer=Analyzer(tokens=[]), market=Market(), settings=settings)
    with TestClient(app) as client:
        first = client.post("/api/v1/agent/research", json={"walletAddress": WALLET, "message": "Research"})
        assert first.status_code == 200
        session = first.json()["sessionId"]
        assert first.json()["executionStatus"] == "COMPLETED"
        second = client.post("/api/v1/agent/research", json={
            "walletAddress": OTHER, "sessionId": session, "message": "Research"})
        assert second.status_code == 409
        assert second.json()["detail"]["code"] == "SESSION_WALLET_MISMATCH"
        same = client.post("/api/v1/agent/research", json={
            "walletAddress": WALLET, "sessionId": session, "message": "Research again"})
        assert same.status_code == 200
        assert same.json()["sessionId"] == session
