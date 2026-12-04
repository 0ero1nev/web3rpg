import json
import asyncio
from types import SimpleNamespace

import httpx
import pytest

from app.clients.openai_client import ModelRequestError, OpenAIWalletReasoningModel
from app.graph.state import ModelDecision, ToolCall
from app.graph.workflow import build_workflow, run_workflow
from app.schemas.agent import ChatRequest
from app.schemas.wallet import WalletProfile
from app.tools.market_data import DexScreenerClient
from conftest import make_settings, wallet_profile_payload

WALLET = "11111111111111111111111111111111"
SECOND = "So11111111111111111111111111111111111111112"
TOKEN = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"


def decision(*items):
    output = [SimpleNamespace(type="function_call", name=name,
                              arguments=json.dumps(args), call_id=f"call_{index}")
              for index, (name, args) in enumerate(items)]
    return OpenAIWalletReasoningModel._decision_from_response(SimpleNamespace(output=output))


class Model:
    def __init__(self, *decisions):
        self.decisions = list(decisions)
        self.inputs = []

    async def decide(self, messages):
        self.inputs.append(messages)
        return self.decisions.pop(0)


class Analyzer:
    def __init__(self):
        self.calls = []

    async def analyze_wallet(self, address):
        self.calls.append(address)
        return WalletProfile.model_validate({**wallet_profile_payload(), "address": address})


def market_client(status=200, pairs=None):
    def respond(request):
        return httpx.Response(status, json=pairs if pairs is not None else [])
    return DexScreenerClient(transport=httpx.MockTransport(respond))


async def run(model, analyzer=None, market=None, message=None, **settings_overrides):
    settings = make_settings(**{"agent_max_tool_calls": 4, "agent_max_graph_steps": 16,
                                **settings_overrides})
    return await run_workflow(
        build_workflow(model=model, analyzer=analyzer or Analyzer(),
                       market=market or market_client(), settings=settings),
        ChatRequest(walletAddress=WALLET, message=message or f"Compare {WALLET} and {SECOND}; price {TOKEN}"),
        maximum_steps=settings.agent_max_graph_steps,
    )


@pytest.mark.asyncio
async def test_parallel_response_executes_multiple_tools_and_preserves_outputs():
    pair = {"chainId": "solana", "baseToken": {"address": TOKEN, "name": "USD Coin", "symbol": "USDC"},
            "pairAddress": "pair", "priceUsd": "1.001", "liquidity": {"usd": 1000}}
    model = Model(decision(("get_token_info", {"token_address": TOKEN}),
                           ("get_token_price", {"token_address": TOKEN})),
                  ModelDecision(text="USDC is about $1.001."))
    state = await run(model, market=market_client(pairs=[pair]))
    assert state["tool_calls"] == 2
    assert state["tools_used"] == ["get_token_info", "get_token_price"]
    outputs = [json.loads(item["output"]) for item in model.inputs[1]
               if item.get("type") == "function_call_output"]
    assert len(outputs) == 2
    assert outputs[0]["name"] == "USD Coin"
    assert outputs[1]["priceUsd"] == 1.001
    assert [item["call_id"] for item in model.inputs[1]
            if item.get("type") == "function_call_output"] == ["call_0", "call_1"]


@pytest.mark.asyncio
async def test_analyze_then_price_token_observed_in_wallet_transactions():
    pair = {"chainId": "solana", "baseToken": {"address": TOKEN, "symbol": "USDC"},
            "pairAddress": "pair", "priceUsd": "1.001", "liquidity": {"usd": 1000}}

    class TokenAnalyzer(Analyzer):
        async def analyze_wallet(self, address):
            self.calls.append(address)
            return WalletProfile.model_validate({
                **wallet_profile_payload(), "address": address,
                "transactions": [{"tokenChanges": [{"mint": TOKEN}]}],
            })

    model = Model(decision(("analyze_wallet", {"wallet_address": WALLET})),
                  decision(("get_token_price", {"token_address": TOKEN})),
                  ModelDecision(text="The observed token is $1.001."))
    state = await run(model, analyzer=TokenAnalyzer(), market=market_client(pairs=[pair]),
                      message="Analyze my wallet, then price a token it traded.")
    assert state["tools_used"] == ["analyze_wallet", "get_token_price"]
    analyzed = json.loads(model.inputs[1][-1]["output"])
    assert TOKEN in analyzed["tokenAddresses"]
    priced = json.loads(model.inputs[2][-1]["output"])
    assert priced["priceUsd"] == 1.001


@pytest.mark.asyncio
async def test_sequential_comparison_after_analysis_uses_bound_wallet_and_second_wallet():
    analyzer = Analyzer()
    model = Model(decision(("analyze_wallet", {"wallet_address": WALLET})),
                  decision(("compare_wallets", {"wallet_address_a": WALLET, "wallet_address_b": SECOND})),
                  ModelDecision(text="Both profiles were compared."))
    state = await run(model, analyzer=analyzer)
    assert analyzer.calls == [WALLET, SECOND]
    assert state["tools_used"] == ["analyze_wallet", "compare_wallets"]
    comparison = json.loads(model.inputs[2][-1]["output"])
    assert comparison["walletB"]["walletAddress"] == SECOND


@pytest.mark.asyncio
@pytest.mark.parametrize("name,args", [
    ("compare_wallets", {"wallet_address_a": WALLET, "wallet_address_b": TOKEN}),
    ("get_token_info", {"token_address": "invalid"}),
    ("analyze_wallet", {"wallet_address": WALLET, "extra": "x"}),
])
async def test_rejects_unapproved_or_invalid_arguments_before_execution(name, args):
    analyzer = Analyzer()
    with pytest.raises(ValueError):
        await run(Model(decision((name, args))), analyzer=analyzer,
                  message=f"Analyze {WALLET}")
    assert analyzer.calls == []


@pytest.mark.asyncio
async def test_unknown_tool_rejected_before_execution():
    analyzer = Analyzer()
    with pytest.raises(ValueError, match="unsupported tool"):
        await run(Model(decision(("delete_wallet", {"wallet_address": WALLET}))),
                  analyzer=analyzer)
    assert analyzer.calls == []


def test_duplicate_call_ids_are_rejected():
    output = [SimpleNamespace(type="function_call", name="get_token_price",
                              arguments=json.dumps({"token_address": TOKEN}), call_id="same")
              for _ in range(2)]
    with pytest.raises(ModelRequestError):
        OpenAIWalletReasoningModel._decision_from_response(SimpleNamespace(output=output))


@pytest.mark.asyncio
async def test_output_limit_has_a_specific_error_and_configured_budget():
    observed = {}
    class FakeResponses:
        async def create(self, **kwargs):
            observed.update(kwargs)
            return SimpleNamespace(status="incomplete", error=None,
                                   incomplete_details=SimpleNamespace(reason="max_output_tokens"))
    model = OpenAIWalletReasoningModel.__new__(OpenAIWalletReasoningModel)
    model._client = SimpleNamespace(responses=FakeResponses())
    model._model = "test-model"
    model._provider_options = {}
    model._retries = 0
    model._max_output_tokens = 1800
    with pytest.raises(ModelRequestError) as error:
        await model.decide([{"role": "user", "content": "Explain"}])
    assert error.value.code == "MODEL_OUTPUT_LIMIT"
    assert observed["max_output_tokens"] == 1800


@pytest.mark.asyncio
async def test_market_failure_is_safe_output_and_does_not_invent_price():
    model = Model(decision(("get_token_price", {"token_address": TOKEN})),
                  ModelDecision(text="Price unavailable."))
    state = await run(model, market=market_client(status=503))
    result = json.loads(model.inputs[1][-1]["output"])
    assert result == {"error": {"code": "MARKET_DATA_UNAVAILABLE", "retryable": True}}
    assert "priceUsd" not in result
    assert state["tool_calls"] == 1


@pytest.mark.asyncio
async def test_missing_market_pair_reports_unavailable_without_price():
    model = Model(decision(("get_token_price", {"token_address": TOKEN})),
                  ModelDecision(text="No market quote is available."))
    await run(model, market=market_client(pairs=[]))
    result = json.loads(model.inputs[1][-1]["output"])
    assert result["available"] is False
    assert result["reason"] == "NO_LIVE_USD_PRICE"
    assert "priceUsd" not in result


@pytest.mark.asyncio
async def test_tool_timeout_is_reported_as_safe_output():
    async def slow_response(request):
        await asyncio.sleep(0.05)
        return httpx.Response(200, json=[])
    model = Model(decision(("get_token_price", {"token_address": TOKEN})),
                  ModelDecision(text="The lookup timed out."))
    await run(model, market=DexScreenerClient(transport=httpx.MockTransport(slow_response)),
              tool_execution_timeout=0.001)
    result = json.loads(model.inputs[1][-1]["output"])
    assert result["error"]["kind"] == "TIMEOUT"


@pytest.mark.asyncio
async def test_limit_rejects_entire_batch_before_execution():
    analyzer = Analyzer()
    model = Model(decision(("analyze_wallet", {"wallet_address": WALLET}),
                           ("compare_wallets", {"wallet_address_a": WALLET, "wallet_address_b": SECOND})))
    with pytest.raises(RuntimeError, match="Maximum tool calls"):
        await run(model, analyzer=analyzer, agent_max_tool_calls=1)
    assert analyzer.calls == []


@pytest.mark.asyncio
async def test_follow_up_price_accepts_only_a_verified_token_discussed_in_history():
    pair = {"chainId": "solana", "baseToken": {"address": TOKEN},
            "pairAddress": "pair", "priceUsd": "1.001", "liquidity": {"usd": 1000}}
    history = [
        {"role": "user", "content": "Analyze the wallet"},
        {"type": "function_call", "call_id": "prior", "name": "analyze_wallet", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "prior",
         "output": json.dumps({"walletAddress": WALLET, "tokenAddresses": [TOKEN]})},
        {"role": "assistant", "content": f"This wallet traded {TOKEN}."},
    ]
    settings = make_settings()
    model = Model(decision(("get_token_price", {"token_address": TOKEN})),
                  ModelDecision(text="The observed quote is $1.001."))
    state = await run_workflow(
        build_workflow(model=model, analyzer=Analyzer(), market=market_client(pairs=[pair]), settings=settings),
        ChatRequest(walletAddress=WALLET, message="What is its current price?"),
        history=history, maximum_steps=16,
    )
    assert state["tools_used"] == ["get_token_price"]
    assert json.loads(model.inputs[1][-1]["output"])["priceUsd"] == 1.001
    assert state["tool_events"][1]["details"]["数据源"] == "DEX Screener"


@pytest.mark.asyncio
async def test_ambiguous_follow_up_skips_price_lookup_and_asks_for_mint():
    history = [
        {"type": "function_call", "call_id": "prior", "name": "analyze_wallet", "arguments": "{}"},
        {"type": "function_call_output", "call_id": "prior",
         "output": json.dumps({"walletAddress": WALLET, "tokenAddresses": [TOKEN]})},
        {"role": "assistant", "content": "This wallet traded several tokens."},
    ]
    settings = make_settings()
    model = Model(decision(("get_token_price", {"token_address": TOKEN})),
                  ModelDecision(text="Which token mint do you mean?"))
    events = []
    async def capture(event):
        events.append(event)
    state = await run_workflow(
        build_workflow(model=model, analyzer=Analyzer(), market=market_client(), settings=settings),
        ChatRequest(walletAddress=WALLET, message="What is its current price?"),
        history=history, maximum_steps=16, event_sink=capture,
    )
    assert "完整 Solana mint 地址" in state["answer"]
    assert state.get("tools_used", []) == []
    assert [event["status"] for event in events] == ["skipped"]
    assert json.loads(model.inputs[1][-1]["output"])["error"]["code"] == "TOKEN_REFERENCE_UNVERIFIED"


@pytest.mark.asyncio
async def test_invalid_batch_emits_actual_skipped_events_before_rejection():
    settings = make_settings(agent_max_tool_calls=2)
    events = []
    async def capture(event):
        events.append(event)
    model = Model(decision(("get_token_info", {"token_address": "invalid"}),
                           ("analyze_wallet", {"wallet_address": WALLET})))
    analyzer = Analyzer()
    with pytest.raises(ValueError):
        await run_workflow(
            build_workflow(model=model, analyzer=analyzer, market=market_client(), settings=settings),
            ChatRequest(walletAddress=WALLET, message="Analyze wallet"),
            maximum_steps=16, event_sink=capture,
        )
    assert analyzer.calls == []
    assert [(event["callId"], event["status"]) for event in events] == [
        ("call_0", "skipped"), ("call_1", "skipped")]
