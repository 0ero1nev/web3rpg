import json
import sqlite3
import asyncio
from pathlib import Path

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes.conversations import router
from app.clients.openai_client import ModelRequestError
from app.core.chat_history import ChatHistoryStore
from app.core import chat_history
from app.graph.workflow import build_workflow
from app.graph.state import ModelDecision, ToolCall
from app.tools.market_data import MarketDataError
from conftest import make_settings
from test_chat_api import Analyzer, Model
from test_multi_tools import market_client

WALLET = "11111111111111111111111111111111"
OTHER = "So11111111111111111111111111111111111111112"
OWNER = "owner-token-123456789012345678901234567890"
TOKEN = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"


def app_for(path: Path):
    app = FastAPI()
    app.include_router(router)
    app.state.settings = make_settings(agent_max_tool_calls=2, agent_max_graph_steps=12)
    app.state.workflow = build_workflow(model=Model(), analyzer=Analyzer(), settings=app.state.settings)
    app.state.chat_history = ChatHistoryStore(str(path))
    return app


def test_owner_scoped_session_crud_and_persistence(tmp_path):
    path = tmp_path / "chat.sqlite3"
    with TestClient(app_for(path)) as client:
        headers = {"x-chat-owner": OWNER}
        created = client.post("/api/v1/chat/sessions", json={"walletAddress": WALLET}, headers=headers)
        assert created.status_code == 200
        identifier = created.json()["sessionId"]
        listed = client.get(f"/api/v1/chat/sessions?walletAddress={WALLET}", headers=headers)
        assert listed.json()["sessions"][0]["sessionId"] == identifier
        assert client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={OTHER}", headers=headers).status_code == 404
        assert client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}",
                          headers={"x-chat-owner": OWNER + "other"}).status_code == 404
    with TestClient(app_for(path)) as restarted:
        loaded = restarted.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers)
        assert loaded.status_code == 200
        deleted = restarted.delete(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers)
        assert deleted.json() == {"deleted": True}
        assert restarted.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers).status_code == 404


def test_sse_actual_tool_events_call_ids_and_recovery(tmp_path):
    path = tmp_path / "chat.sqlite3"
    headers = {"x-chat-owner": OWNER}
    with TestClient(app_for(path)) as client:
        created = client.post("/api/v1/chat/sessions", json={"walletAddress": WALLET}, headers=headers)
        identifier = created.json()["sessionId"]
        with client.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                           headers=headers, json={"content": "Why this Persona?"}) as response:
            assert response.status_code == 200
            body = "".join(response.iter_text())
        assert "event: message.started" in body
        assert "event: tool.started" in body
        assert "event: tool.completed" in body
        assert "event: message.completed" in body
        chunks = [part for part in body.split("\n\n") if part]
        events = [(part.split("\n")[0][7:], json.loads(part.split("\n")[1][6:])) for part in chunks]
        started = next(data for event, data in events if event == "tool.started")
        completed = next(data for event, data in events if event == "tool.completed")
        assert started["callId"] == completed["callId"] == "api_call"
        assert started["toolName"] == "analyze_wallet"
        stored = client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers).json()
        assert len(stored["messages"]) == 2
        assert stored["messages"][1]["toolEvents"][1]["status"] == "completed"
    with TestClient(app_for(path)) as restarted:
        restored = restarted.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers).json()
        assert restored["messages"][1]["content"]
        observed = []
        class FollowUpModel:
            async def decide(self, messages):
                observed.append(messages)
                return ModelDecision(text="The same wallet context is retained.")
        restarted.app.state.workflow = build_workflow(
            model=FollowUpModel(), analyzer=Analyzer(), settings=restarted.app.state.settings)
        with restarted.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                              headers=headers, json={"content": "Follow up"}) as response:
            assert "event: message.completed" in "".join(response.iter_text())
        assert observed[0][0]["content"] == "Why this Persona?"
        assert observed[0][-1]["content"][0]["text"].endswith("Follow up")


def test_sse_model_error_does_not_persist_an_incomplete_turn(tmp_path):
    class FailingModel:
        async def decide(self, messages):
            raise ModelRequestError("AI_RATE_LIMITED", 429)

    app = app_for(tmp_path / "chat.sqlite3")
    app.state.workflow = build_workflow(model=FailingModel(), analyzer=Analyzer(), settings=app.state.settings)
    headers = {"x-chat-owner": OWNER}
    with TestClient(app) as client:
        identifier = client.post("/api/v1/chat/sessions", json={"walletAddress": WALLET}, headers=headers).json()["sessionId"]
        with client.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                           headers=headers, json={"content": "Check losses"}) as response:
            body = "".join(response.iter_text())
        assert "event: message.started" in body
        assert '"code":"AI_RATE_LIMITED"' in body
        assert "event: message.completed" not in body
        restored = client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers).json()
        assert restored["messages"] == []


def test_relative_chat_database_path_is_stable_across_working_directories(tmp_path, monkeypatch):
    service_root = tmp_path / "agent-service"
    fake_module = service_root / "app" / "core" / "chat_history.py"
    monkeypatch.setattr(chat_history, "__file__", str(fake_module))
    monkeypatch.chdir(tmp_path)
    first = ChatHistoryStore("data/chat.sqlite3")
    identifier = first.create(WALLET, OWNER)["sessionId"]
    assert Path(first.path) == service_root / "data" / "chat.sqlite3"
    other_directory = tmp_path / "elsewhere"
    other_directory.mkdir()
    monkeypatch.chdir(other_directory)
    restarted = ChatHistoryStore("data/chat.sqlite3")
    assert restarted.get(identifier, WALLET, OWNER) is not None


def test_sse_failed_tool_keeps_call_id_and_persists_failure_event(tmp_path):
    class FailingMarket:
        async def get_token_price(self, token_address):
            raise MarketDataError("MARKET_DATA_UNAVAILABLE")

    class PriceModel:
        def __init__(self):
            self.calls = 0

        async def decide(self, messages):
            self.calls += 1
            if self.calls == 1:
                return ModelDecision(tool_calls=[ToolCall(call_id="price-call", name="get_token_price",
                                                           arguments={"token_address": TOKEN})])
            return ModelDecision(text="价格服务暂不可用。")

    app = app_for(tmp_path / "chat.sqlite3")
    app.state.workflow = build_workflow(model=PriceModel(), analyzer=Analyzer(),
                                        market=FailingMarket(), settings=app.state.settings)
    headers = {"x-chat-owner": OWNER}
    with TestClient(app) as client:
        identifier = client.post("/api/v1/chat/sessions", json={"walletAddress": WALLET}, headers=headers).json()["sessionId"]
        with client.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                           headers=headers, json={"content": f"Price {TOKEN}"}) as response:
            body = "".join(response.iter_text())
        assert "event: tool.started" in body
        assert "event: tool.failed" in body
        assert '"callId":"price-call"' in body
        assert "event: message.completed" in body
        stored = client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers).json()
        events = stored["messages"][-1]["toolEvents"]
        assert [(item["callId"], item["status"]) for item in events] == [
            ("price-call", "running"), ("price-call", "failed")]


def test_database_write_failure_emits_error_and_preserves_last_committed_history(tmp_path, monkeypatch):
    app = app_for(tmp_path / "chat.sqlite3")
    headers = {"x-chat-owner": OWNER}
    with TestClient(app) as client:
        identifier = client.post("/api/v1/chat/sessions", json={"walletAddress": WALLET}, headers=headers).json()["sessionId"]
        real_append = app.state.chat_history.append
        def fail_write(*_args, **_kwargs):
            raise sqlite3.OperationalError("disk full")
        monkeypatch.setattr(app.state.chat_history, "append", fail_write)
        with client.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                           headers=headers, json={"content": "Why this Persona?"}) as response:
            body = "".join(response.iter_text())
        assert '"code":"CHAT_PERSISTENCE_FAILED"' in body
        assert "event: message.completed" not in body
        stored = client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers).json()
        assert stored["messages"] == []
        monkeypatch.setattr(app.state.chat_history, "append", real_append)
        with client.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                           headers=headers, json={"content": "Why this Persona?"}) as response:
            assert "event: message.completed" in "".join(response.iter_text())
        restored = client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers).json()
        assert len(restored["messages"]) == 2


def test_agent_timeout_returns_error_without_saving_turn(tmp_path):
    class SlowModel:
        async def decide(self, _messages):
            await asyncio.sleep(0.04)
            return ModelDecision(text="too late")
    app = app_for(tmp_path / "chat.sqlite3")
    app.state.settings = make_settings(agent_request_timeout=0.005)
    app.state.workflow = build_workflow(model=SlowModel(), analyzer=Analyzer(), settings=app.state.settings)
    headers = {"x-chat-owner": OWNER}
    with TestClient(app) as client:
        identifier = client.post("/api/v1/chat/sessions", json={"walletAddress": WALLET}, headers=headers).json()["sessionId"]
        with client.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                           headers=headers, json={"content": "Explain"}) as response:
            body = "".join(response.iter_text())
        assert '"code":"AGENT_TIMEOUT"' in body
        assert client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}",
                          headers=headers).json()["messages"] == []


def test_database_startup_checks_directory_write_access(tmp_path, monkeypatch):
    def deny(*_args, **_kwargs):
        raise PermissionError("readonly")
    monkeypatch.setattr(chat_history.tempfile, "TemporaryFile", deny)
    try:
        ChatHistoryStore(str(tmp_path / "chat.sqlite3"))
    except RuntimeError as error:
        assert "not writable" in str(error)
    else:
        raise AssertionError("Expected a writable-directory check")


def test_multiple_tool_sse_order_and_persisted_evidence(tmp_path):
    class TwoToolModel:
        def __init__(self):
            self.calls = 0
        async def decide(self, _messages):
            self.calls += 1
            if self.calls == 1:
                return ModelDecision(tool_calls=[
                    ToolCall(call_id="info-1", name="get_token_info", arguments={"token_address": TOKEN}),
                    ToolCall(call_id="price-2", name="get_token_price", arguments={"token_address": TOKEN}),
                ])
            return ModelDecision(text="DEX Screener returned a current quote.")
    pair = {"chainId": "solana", "baseToken": {"address": TOKEN, "name": "USD Coin", "symbol": "USDC"},
            "pairAddress": "pair", "priceUsd": "1.001", "liquidity": {"usd": 1000}}
    app = app_for(tmp_path / "chat.sqlite3")
    app.state.workflow = build_workflow(model=TwoToolModel(), analyzer=Analyzer(),
                                        market=market_client(pairs=[pair]), settings=app.state.settings)
    headers = {"x-chat-owner": OWNER}
    with TestClient(app) as client:
        identifier = client.post("/api/v1/chat/sessions", json={"walletAddress": WALLET}, headers=headers).json()["sessionId"]
        with client.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                           headers=headers, json={"content": f"Price and info {TOKEN}"}) as response:
            body = "".join(response.iter_text())
        frames = [part for part in body.split("\n\n") if part]
        observed = [(part.split("\n")[0][7:], json.loads(part.split("\n")[1][6:])) for part in frames]
        assert [(name, payload.get("callId")) for name, payload in observed] == [
            ("message.started", None), ("tool.started", "info-1"),
            ("tool.completed", "info-1"), ("tool.started", "price-2"),
            ("tool.completed", "price-2"), ("message.completed", None)]
        completed_price = observed[4][1]
        assert completed_price["details"]["数据源"] == "DEX Screener"
        assert completed_price["details"]["当前价格 USD"] == "1.001"
        stored = client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}", headers=headers).json()
        assert stored["messages"][-1]["toolEvents"][3]["details"] == completed_price["details"]
