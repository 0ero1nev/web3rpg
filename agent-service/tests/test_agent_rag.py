"""M6.3: registry, Responses loop, attribution, SSE and storage contracts."""
import json
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routes.chat import router as legacy_router
from app.api.routes.conversations import router as sessions_router
from app.clients.openai_client import OpenAIWalletReasoningModel, SYSTEM_PROMPT
from app.core.chat_history import ChatHistoryStore
from app.graph.state import ModelDecision, ToolCall
from app.graph.workflow import _verified_knowledge_answer, build_workflow, run_workflow
from app.knowledge.config import KnowledgeSettings
from app.rag.retrieve import (KnowledgeCollectionUnavailable, KnowledgeEmbeddingError,
                              KnowledgeHit, KnowledgeModelMismatch, KnowledgeRetriever,
                              RetrievalResult)
from app.schemas.agent import ChatRequest
from app.tools.definitions import TOOL_DEFINITIONS
from app.tools.registry import REGISTRY, ToolContext
from conftest import make_settings
from test_multi_tools import Analyzer, WALLET, market_client

OWNER = "owner-token-123456789012345678901234567890"


def call(name: str, args: dict, call_id: str) -> ToolCall:
    return ToolCall(name=name, arguments=args, call_id=call_id)


def decision(*calls: ToolCall) -> ModelDecision:
    items = [SimpleNamespace(type="function_call", name=item.name,
                             arguments=json.dumps(item.arguments), call_id=item.call_id)
             for item in calls]
    return OpenAIWalletReasoningModel._decision_from_response(SimpleNamespace(output=items))


class ScriptedModel:
    def __init__(self, *decisions: ModelDecision):
        self.decisions = list(decisions)
        self.inputs = []

    async def decide(self, messages):
        self.inputs.append(messages)
        return self.decisions.pop(0)


HIT = KnowledgeHit(content="FIFO uses oldest verified acquisition lots.",
                   source="knowledge/trading-methodology.md", section="FIFO Cost Basis",
                   category="trading_methodology", document_id="trading-methodology",
                   chunk_id="ck_verified", score=0.61)


class FakeRetriever:
    def __init__(self, hits=(HIT,), error=None):
        self.hits = list(hits)
        self.error = error
        self.calls = []

    async def retrieve_knowledge(self, query, category=None, top_k=5):
        self.calls.append((query, category, top_k))
        if self.error:
            raise self.error
        hits = self.hits[:top_k]
        return RetrievalResult(query=query, total_results=len(hits),
                               applied_filters={"category": category, "top_k": top_k,
                                                "min_score": None}, results=hits)


def request(message="What is FIFO cost basis?"):
    return ChatRequest(walletAddress=WALLET, message=message)


async def run(model, retriever=None, analyzer=None, message=None, sink=None):
    settings = make_settings(agent_max_tool_calls=4, agent_max_graph_steps=16)
    graph = build_workflow(model=model, analyzer=analyzer or Analyzer(),
                           market=market_client(), settings=settings,
                           knowledge_retriever=retriever)
    return await run_workflow(graph, request(message or "What is FIFO cost basis?"),
                              maximum_steps=16, event_sink=sink)


def test_schema_registration_validation_and_prompt_policy():
    schema = next(item for item in TOOL_DEFINITIONS if item["name"] == "search_knowledge")
    assert schema["strict"] is True and schema["parameters"]["additionalProperties"] is False
    assert set(schema["parameters"]["required"]) == {"query", "category", "top_k"}
    assert "search_knowledge" in REGISTRY.handlers and "search_knowledge" in REGISTRY.definitions
    assert "search_knowledge" in SYSTEM_PROMPT and "similarity score" in SYSTEM_PROMPT
    context = ToolContext(request=request(), analyzer=Analyzer(), market=market_client())
    assert REGISTRY.validate(call("search_knowledge", {"query": " FIFO ", "category": None,
                                                     "top_k": None}, "k"), request(), context) == {
        "query": "FIFO", "category": None, "top_k": 5}
    assert REGISTRY.validate(call("search_knowledge", {"query": "FIFO", "category": "trading-methodology",
                                                     "top_k": 2}, "k"), request(), context)["category"] == "trading_methodology"
    for args in ({"query": " "}, {"query": "x", "category": "invalid"},
                 {"query": "x", "top_k": 0}, {"query": "x", "top_k": True},
                 {"query": "x", "extra": "secret"}, {"category": "persona"}):
        with pytest.raises(ValueError):
            REGISTRY.validate(call("search_knowledge", args, "k"), request(), context)


def test_model_cannot_add_unverified_file_citations():
    answer = "Read [fake](https://invalid.example) and made-up.md【1】; lib/analysis/tradingProfile.ts supports it."
    cleaned = _verified_knowledge_answer(answer, [HIT.__dict__])
    assert "https://invalid.example" not in cleaned and "made-up.md" not in cleaned
    assert "【1】" not in cleaned and "lib/analysis/tradingProfile.ts" not in cleaned
    assert "未核实来源" in cleaned
    approved = _verified_knowledge_answer("See knowledge/trading-methodology.md.", [
        {**HIT.__dict__, "source": "knowledge/trading-methodology.md"}])
    assert "knowledge/trading-methodology.md" in approved


@pytest.mark.asyncio
async def test_responses_api_exposes_tool_schema():
    observed = {}
    class Responses:
        async def create(self, **kwargs):
            observed.update(kwargs)
            return SimpleNamespace(status="completed", error=None,
                                   output=[SimpleNamespace(type="function_call", name="search_knowledge",
                                                           arguments=json.dumps({"query": "FIFO", "category": None,
                                                                                 "top_k": None}), call_id="r1")])
    model = OpenAIWalletReasoningModel.__new__(OpenAIWalletReasoningModel)
    model._client = SimpleNamespace(responses=Responses())
    model._model, model._provider_options, model._retries, model._max_output_tokens = "test", {}, 0, 1800
    result = await model.decide([{"role": "user", "content": "FIFO?"}])
    assert result.tool_call.name == "search_knowledge" and result.tool_call.call_id == "r1"
    assert any(tool["name"] == "search_knowledge" for tool in observed["tools"])


@pytest.mark.asyncio
async def test_rag_only_uses_retrieval_and_preserves_call_id_and_metadata():
    retriever, analyzer = FakeRetriever(), Analyzer()
    model = ScriptedModel(decision(call("search_knowledge", {"query": "FIFO", "category": None,
                                                         "top_k": 5}, "rag-1")),
                          ModelDecision(text="FIFO uses oldest lots."))
    state = await run(model, retriever, analyzer)
    assert analyzer.calls == [] and retriever.calls == [("FIFO", None, 5)]
    assert state["tools_used"] == ["search_knowledge"] and state["analysis"] is None
    output = next(item for item in model.inputs[1] if item.get("type") == "function_call_output")
    assert output["call_id"] == "rag-1"
    result = json.loads(output["output"])
    assert result["results"][0] == HIT.__dict__ and "embedding" not in result
    assert state["knowledge_sources"] == [HIT.__dict__]
    assert [(item["callId"], item["status"]) for item in state["tool_events"]] == [
        ("rag-1", "running"), ("rag-1", "completed")]


@pytest.mark.asyncio
async def test_analyzer_only_does_not_search_knowledge():
    retriever = FakeRetriever()
    model = ScriptedModel(decision(call("analyze_wallet", {"wallet_address": WALLET}, "wallet-1")),
                          ModelDecision(text="Wallet evidence only."))
    state = await run(model, retriever)
    assert state["tools_used"] == ["analyze_wallet"]
    assert retriever.calls == [] and state["knowledge_sources"] == []


@pytest.mark.asyncio
async def test_parallel_and_sequential_rag_analyzer_calls():
    retriever = FakeRetriever()
    model = ScriptedModel(decision(call("analyze_wallet", {"wallet_address": WALLET}, "wallet-1"),
                                   call("search_knowledge", {"query": "FIFO", "category": "trading_methodology",
                                                              "top_k": 2}, "rag-2")),
                          ModelDecision(text="The rule and wallet evidence differ."))
    state = await run(model, retriever, message="Explain my wallet under FIFO rules")
    assert state["tools_used"] == ["analyze_wallet", "search_knowledge"]
    outputs = {item["call_id"]: json.loads(item["output"]) for item in model.inputs[1]
               if item.get("type") == "function_call_output"}
    assert outputs["wallet-1"]["walletAddress"] == WALLET
    assert outputs["rag-2"]["results"][0]["chunk_id"] == "ck_verified"
    assert state["knowledge_sources"] == [HIT.__dict__]

    sequential = ScriptedModel(decision(call("analyze_wallet", {"wallet_address": WALLET}, "wallet-3")),
                               decision(call("search_knowledge", {"query": "FIFO", "category": None,
                                                                  "top_k": None}, "rag-4")),
                               ModelDecision(text="Combined evidence."))
    state = await run(sequential, FakeRetriever(), message="Analyze my wallet then explain FIFO")
    assert state["tools_used"] == ["analyze_wallet", "search_knowledge"]
    assert [item["call_id"] for item in sequential.inputs[2]
            if item.get("type") == "function_call_output"] == ["wallet-3", "rag-4"]


@pytest.mark.asyncio
async def test_empty_results_and_safe_retrieval_failure_continue_other_tool():
    empty = FakeRetriever(hits=[])
    model = ScriptedModel(decision(call("search_knowledge", {"query": "unknown", "category": None,
                                                          "top_k": 5}, "empty")),
                          ModelDecision(text="No matching knowledge source."))
    state = await run(model, empty)
    assert state["knowledge_sources"] == []
    assert json.loads(model.inputs[1][-1]["output"])["total_results"] == 0

    failing = FakeRetriever(error=KnowledgeCollectionUnavailable("private/path"))
    model = ScriptedModel(decision(call("search_knowledge", {"query": "FIFO", "category": None,
                                                          "top_k": 5}, "rag-fail"),
                                   call("analyze_wallet", {"wallet_address": WALLET}, "wallet-ok")),
                          ModelDecision(text="Wallet analysis available; reference unavailable."))
    state = await run(model, failing, message="Explain my wallet and FIFO")
    outputs = {item["call_id"]: json.loads(item["output"]) for item in model.inputs[1]
               if item.get("type") == "function_call_output"}
    assert outputs["rag-fail"] == {"error": {"code": "KNOWLEDGE_UNAVAILABLE", "retryable": False}}
    assert "private/path" not in json.dumps(outputs)
    assert outputs["wallet-ok"]["walletAddress"] == WALLET
    assert state["tool_events"][1]["status"] == "failed"
    assert state["knowledge_sources"] == []


@pytest.mark.asyncio
async def test_irrelevant_and_conflicting_excerpts_remain_separate_evidence():
    irrelevant = KnowledgeHit(content="Unrelated Jupiter routing notes.",
                             source="knowledge/blockchain.md", section="Jupiter and Raydium",
                             category="blockchain", document_id="solana-blockchain",
                             chunk_id="ck_irrelevant", score=0.31)
    conflicting = KnowledgeHit(content="A historical project note gives a different FIFO assumption.",
                              source="docs/M3_HISTORY_FIFO.md", section="Historical note",
                              category="project", document_id="analyzer-history",
                              chunk_id="ck_conflict", score=0.42)
    model = ScriptedModel(decision(call("search_knowledge", {"query": "FIFO", "category": None,
                                                          "top_k": 5}, "rag-boundary")),
                          ModelDecision(text="The excerpts conflict; inspect the source documents."))
    state = await run(model, FakeRetriever(hits=[irrelevant, conflicting]))
    assert [item["chunk_id"] for item in state["knowledge_sources"]] == ["ck_irrelevant", "ck_conflict"]
    assert state["knowledge_sources"][0]["score"] == 0.31
    assert "conflict" in state["answer"]


@pytest.mark.asyncio
async def test_missing_wallet_context_and_invalid_rag_arguments_fail_before_tools():
    with pytest.raises(ValueError):
        request(" ")
    bad_wallet = "invalid"
    with pytest.raises(ValueError):
        ChatRequest(walletAddress=bad_wallet, message="Explain this wallet")
    analyzer = Analyzer()
    model = ScriptedModel(decision(call("search_knowledge", {"query": " ", "category": None,
                                                          "top_k": 5}, "bad-rag"),
                                   call("analyze_wallet", {"wallet_address": WALLET}, "wallet-skipped")))
    with pytest.raises(ValueError):
        await run(model, FakeRetriever(), analyzer)
    assert analyzer.calls == []


@pytest.mark.asyncio
@pytest.mark.parametrize("error,code", [
    (KnowledgeEmbeddingError("private embed error"), "KNOWLEDGE_EMBEDDING_FAILED"),
    (KnowledgeModelMismatch("private model error"), "KNOWLEDGE_MODEL_MISMATCH"),
])
async def test_retrieval_errors_are_safe_outputs(error, code):
    model = ScriptedModel(decision(call("search_knowledge", {"query": "FIFO", "category": None,
                                                          "top_k": 5}, "rag-error")),
                          ModelDecision(text="Source unavailable; fake.md【1】"))
    state = await run(model, FakeRetriever(error=error))
    output = json.loads(next(item["output"] for item in model.inputs[1]
                             if item.get("type") == "function_call_output"))
    assert output["error"]["code"] == code
    assert "private" not in json.dumps(output)
    assert state["tool_events"][-1]["status"] == "failed"
    assert "fake.md" not in state["answer"] and "【1】" not in state["answer"]


def _sse_app(tmp_path: Path, model, retriever):
    app = FastAPI()
    app.include_router(sessions_router)
    app.include_router(legacy_router)
    app.state.settings = make_settings(agent_max_tool_calls=4, agent_max_graph_steps=16)
    app.state.workflow = build_workflow(model=model, analyzer=Analyzer(),
                                        market=market_client(), settings=app.state.settings,
                                        knowledge_retriever=retriever)
    app.state.chat_history = ChatHistoryStore(str(tmp_path / "chat.sqlite3"))
    return app


def _frames(body):
    return [(part.split("\n")[0][7:], json.loads(part.split("\n")[1][6:]))
            for part in body.split("\n\n") if part]


def test_sse_rag_events_sources_and_session_persistence(tmp_path):
    model = ScriptedModel(decision(call("search_knowledge", {"query": "FIFO", "category": None,
                                                          "top_k": 5}, "rag-sse"),
                                   call("analyze_wallet", {"wallet_address": WALLET}, "wallet-sse")),
                          ModelDecision(text="One documented rule and one wallet result."))
    app = _sse_app(tmp_path, model, FakeRetriever())
    headers = {"x-chat-owner": OWNER}
    with TestClient(app) as client:
        identifier = client.post("/api/v1/chat/sessions", json={"walletAddress": WALLET},
                                 headers=headers).json()["sessionId"]
        with client.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                           headers=headers, json={"content": "Explain my wallet and FIFO"}) as response:
            frames = _frames("".join(response.iter_text()))
        assert [(name, item.get("callId")) for name, item in frames] == [
            ("message.started", None), ("tool.started", "rag-sse"),
            ("tool.completed", "rag-sse"), ("tool.started", "wallet-sse"),
            ("tool.completed", "wallet-sse"), ("message.completed", None)]
        assert frames[2][1]["details"]["知识结果"] == "1"
        assert frames[-1][1]["knowledgeSources"] == [HIT.__dict__]
        saved = client.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}",
                           headers=headers).json()
        assert saved["messages"][-1]["knowledgeSources"] == [HIT.__dict__]
    with TestClient(_sse_app(tmp_path, ScriptedModel(ModelDecision(text="Restarted")),
                                 FakeRetriever())) as restarted:
        saved = restarted.get(f"/api/v1/chat/sessions/{identifier}?walletAddress={WALLET}",
                              headers=headers).json()
        assert saved["messages"][-1]["knowledgeSources"][0]["chunk_id"] == "ck_verified"


def test_sse_rag_failure_has_failed_event_and_no_source(tmp_path):
    model = ScriptedModel(decision(call("search_knowledge", {"query": "FIFO", "category": None,
                                                          "top_k": 5}, "rag-fail")),
                          ModelDecision(text="Knowledge source unavailable."))
    app = _sse_app(tmp_path, model, FakeRetriever(error=KnowledgeCollectionUnavailable("secret")))
    headers = {"x-chat-owner": OWNER}
    with TestClient(app) as client:
        identifier = client.post("/api/v1/chat/sessions", json={"walletAddress": WALLET},
                                 headers=headers).json()["sessionId"]
        with client.stream("POST", f"/api/v1/chat/sessions/{identifier}/messages/stream?walletAddress={WALLET}",
                           headers=headers, json={"content": "What is FIFO?"}) as response:
            frames = _frames("".join(response.iter_text()))
        assert [(name, item.get("callId")) for name, item in frames] == [
            ("message.started", None), ("tool.started", "rag-fail"),
            ("tool.failed", "rag-fail"), ("message.completed", None)]
        assert frames[2][1]["error"] == "KNOWLEDGE_UNAVAILABLE"
        assert frames[-1][1]["knowledgeSources"] == []


def test_legacy_chat_exposes_verified_sources(tmp_path):
    model = ScriptedModel(decision(call("search_knowledge", {"query": "FIFO", "category": None,
                                                          "top_k": 5}, "rag-api")),
                          ModelDecision(text="Oldest lots first."))
    with TestClient(_sse_app(tmp_path, model, FakeRetriever())) as client:
        response = client.post("/api/v1/agent/chat", json={"walletAddress": WALLET,
                                                            "message": "What is FIFO?"})
    assert response.status_code == 200
    assert response.json()["knowledgeSources"] == [HIT.__dict__]
    assert response.json()["analysisUsed"] is False


def test_unverified_realized_pnl_legacy_amount_is_removed():
    from types import SimpleNamespace
    from app.graph.workflow import _guard_unverified_realized_pnl
    snapshot = SimpleNamespace(trading_profiles={"ALL": SimpleNamespace(
        metrics=SimpleNamespace(gross_realized_pnl=SimpleNamespace(status="unavailable")))})
    answer = "凯撒：45 次加仓。\n- 观察到的已实现盈亏仅 $3.73（样本 7）。\n历史不完整。"
    cleaned = _guard_unverified_realized_pnl(answer, snapshot)
    assert "45 次加仓" in cleaned and "历史不完整" in cleaned
    assert "$3.73" not in cleaned and "严格 FIFO" in cleaned
    available = SimpleNamespace(trading_profiles={"ALL": SimpleNamespace(
        metrics=SimpleNamespace(gross_realized_pnl=SimpleNamespace(status="available", value=3.73)))})
    assert _guard_unverified_realized_pnl(answer, available) == answer


def test_valued_swap_ratio_cannot_be_presented_as_buy_coverage():
    from types import SimpleNamespace
    from app.graph.workflow import _guard_inferred_buy_coverage
    snapshot = SimpleNamespace(data_quality=SimpleNamespace(pricing_coverage=0.6667))
    answer = ("- 资格门槛：≥50% 有定价买入覆盖。\n"
              "- 规则要求 ≥10 笔 swap、≥50% 定价买入覆盖、≥3 次 ADD。\n"
              "- 买入覆盖由 valuation 显示为 66/66 已定价。\n"
              "- 66/66 笔 swap 已估值，因此买入金额覆盖门槛通过。\n"
              "- VALUED ACQUISITION CONCENTRATION +51.0%（≥50% 定价买入覆盖）。\n"
              "- 已定价买入集中度：51.0%（≥50% 门槛）。\n"
              "- ADD 加仓事件：45 次。")
    cleaned = _guard_inferred_buy_coverage(answer, snapshot)
    assert "≥50% 有定价买入覆盖" in cleaned
    assert "≥10 笔 swap、≥50% 定价买入覆盖" in cleaned
    assert "买入覆盖由 valuation" not in cleaned
    assert "因此买入金额覆盖门槛通过" not in cleaned
    assert "CONCENTRATION +51.0%" not in cleaned
    assert "已定价买入集中度：51.0%" in cleaned
    assert "51.0%（≥50% 门槛）" not in cleaned
    assert "45 次" in cleaned
    assert "66.7%" in cleaned and "口径不同" in cleaned


@pytest.mark.skipif(os.getenv("RUN_LIVE_RAG_EVAL") != "1", reason="requires local BGE-M3 index")
@pytest.mark.asyncio
async def test_real_chroma_through_registry_is_read_only():
    settings = KnowledgeSettings()
    retriever = KnowledgeRetriever(settings)
    collection = retriever._collection()
    before = collection.count()
    context = ToolContext(request=request(), analyzer=Analyzer(), market=market_client(),
                          knowledge_retriever=retriever)
    result = await REGISTRY.execute(call("search_knowledge", {
        "query": "What is FIFO cost basis?", "category": "trading_methodology", "top_k": 2,
    }, "real"), context, 15)
    assert result["results"][0]["section"].endswith("FIFO Cost Basis")
    assert all(item["source"] and item["chunk_id"] for item in result["results"])
    assert collection.count() == before == 79
