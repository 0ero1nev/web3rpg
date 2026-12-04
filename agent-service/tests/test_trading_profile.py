import json
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.api.routes.chat import router
from app.clients.analyzer_client import AnalyzerClientError
from app.clients.openai_client import GET_TRADING_PROFILE_TOOL, OpenAIWalletReasoningModel
from app.graph.state import ModelDecision
from app.graph.workflow import build_workflow
from app.schemas.trading import TradingProfile
from app.schemas.wallet import WalletProfile
from app.tools.wallet_tools import get_trading_profile
from conftest import make_settings, wallet_profile_payload
from test_workflow import SequencedModel

WALLET = "11111111111111111111111111111111"
OTHER = "So11111111111111111111111111111111111111112"


def trading_payload() -> dict:
    period = {
        "id": "30D", "startAt": "2026-10-01T00:00:00Z", "endAt": "2026-10-31T00:00:00Z",
        "observedFrom": "2026-09-02T00:00:00Z", "covered": True,
    }
    metric_units = {
        "winRate": "fraction", "profitFactor": "multiple", "averageWin": "USD",
        "averageLoss": "USD", "riskRewardRatio": "multiple", "maximumDrawdown": "fraction",
        "averageHoldingTime": "seconds", "tradingFrequency": "swaps/day", "averageBuySize": "USD",
        "averagePositionSize": "USD",
        "tokenConcentration": "fraction", "grossRealizedPnl": "USD", "netRealizedPnl": "USD",
    }
    metrics = {
        key: {
            "value": None, "unit": unit, "availability": "UNAVAILABLE", "status": "unavailable",
            "reason": "No reliable sample.", "methodology": "Measured from qualifying transactions.",
            "sampleCount": 0, "sampleSize": 0,
            "period": period.copy(), "dataQuality": {"eligibleSamples": 0, "measuredSamples": 0},
            "limitations": ["No reliable sample."],
        }
        for key, unit in metric_units.items()
    }
    metrics["tradingFrequency"].update(
        value=0.2, availability="AVAILABLE", status="available", sampleCount=6, sampleSize=6, limitations=[],
        dataQuality={"eligibleSamples": 6, "measuredSamples": 6},
    )
    return {
        "walletAddress": WALLET, "period": period,
        "tradingStyle": {
            "id": "MIXED", "label": "Mixed activity", "description": "6 observed swaps.",
            "evidenceIds": ["swaps"],
        },
        "strengths": [], "weaknesses": [], "behaviorPatterns": [], "metrics": metrics,
        "dataQuality": {
            "historyComplete": False, "missingDatedTransactions": 0, "historicalPricingStatus": "UNAVAILABLE",
            "observedSwaps": 6, "swapPricingCoverage": 0, "feeTreatment": "GROSS_ONLY",
            "limitations": ["Historical execution prices could not be resolved."],
        },
        "evidence": [{"id": "swaps", "label": "Observed swaps", "value": 6, "unit": "count"}],
        "generatedAt": period["endAt"],
    }


class CountingAnalyzer:
    def __init__(self) -> None:
        self.calls = []

    async def analyze_wallet(self, address: str) -> WalletProfile:
        self.calls.append(address)
        return WalletProfile.model_validate({
            **wallet_profile_payload(), "tradingProfiles": {"30D": trading_payload()},
        })


def tool_decision(name: str, arguments: dict) -> ModelDecision:
    return OpenAIWalletReasoningModel._decision_from_response(SimpleNamespace(
        output=[SimpleNamespace(type="function_call", name=name, arguments=json.dumps(arguments), call_id=name)],
    ))


def request_chat(model, analyzer, *, maximum_calls=1):
    settings = make_settings(agent_max_tool_calls=maximum_calls)
    app = FastAPI()
    app.include_router(router)
    app.state.settings = settings
    app.state.workflow = build_workflow(model=model, analyzer=analyzer, settings=settings)
    with TestClient(app) as client:
        return client.post("/api/v1/agent/chat", json={
            "walletAddress": WALLET, "message": "What is my trading style and the evidence for it?",
        })


def test_contract_rejects_null_available_values_and_missing_evidence():
    payload = trading_payload()
    payload["metrics"]["winRate"]["availability"] = "AVAILABLE"
    with pytest.raises(ValidationError, match="null value"):
        TradingProfile.model_validate(payload)
    payload = trading_payload()
    payload["tradingStyle"]["evidenceIds"] = ["invented"]
    with pytest.raises(ValidationError, match="missing evidence"):
        TradingProfile.model_validate(payload)
    payload = trading_payload()
    payload["metrics"]["tradingFrequency"]["status"] = "partial"
    with pytest.raises(ValidationError, match="status, reason and methodology"):
        TradingProfile.model_validate(payload)
    payload = trading_payload()
    payload["metrics"]["tradingFrequency"]["sampleCount"] = 5
    with pytest.raises(ValidationError, match="sampleCount must match sampleSize"):
        TradingProfile.model_validate(payload)


def test_contract_accepts_independent_buy_size_and_metric_explanations():
    profile = TradingProfile.model_validate(trading_payload())
    assert profile.metrics.average_buy_size is not None
    assert profile.metrics.average_buy_size.methodology
    assert profile.metrics.trading_frequency.status == "available"
    assert profile.metrics.trading_frequency.sample_count == 6


def test_fifo_diagnostics_round_trip_and_reject_inconsistent_counts():
    payload = trading_payload()
    payload["dataQuality"]["costDiagnostics"] = {
        "totalLots": 2, "knownCostLots": 1, "unknownCostLots": 1,
        "totalSellLegs": 2, "verifiedSellLegs": 1, "unverifiedSellLegs": 1,
        "costCoverage": 0.5, "method": "FIFO",
    }
    parsed = TradingProfile.model_validate(payload)
    assert parsed.data_quality.cost_diagnostics is not None
    assert parsed.data_quality.cost_diagnostics.verified_sell_legs == 1
    payload["dataQuality"]["costDiagnostics"]["unknownCostLots"] = 0
    with pytest.raises(ValidationError, match="FIFO lot counts must reconcile"):
        TradingProfile.model_validate(payload)


@pytest.mark.asyncio
async def test_tool_keeps_wallet_and_period_tied_to_the_snapshot():
    snapshot = await CountingAnalyzer().analyze_wallet(WALLET)
    assert get_trading_profile(WALLET, "30D", snapshot).data_quality.swap_pricing_coverage == 0
    for wallet, period in [(OTHER, "30D"), (WALLET, "ALL")]:
        with pytest.raises(AnalyzerClientError, match="unavailable"):
            get_trading_profile(wallet, period, snapshot)


def test_native_tool_returns_structured_evidence_and_shares_one_analyzer_lookup():
    analyzer = CountingAnalyzer()
    model = SequencedModel([
        tool_decision(GET_TRADING_PROFILE_TOOL["name"], {"wallet_address": WALLET, "period": "30D"}),
        tool_decision("analyze_wallet", {"wallet_address": WALLET}),
        ModelDecision(text="Your profit was $42,000."),
    ])
    response = request_chat(model, analyzer, maximum_calls=2)
    assert response.status_code == 200
    body = response.json()
    assert analyzer.calls == [WALLET]
    assert body["toolCalls"] == 2
    assert body["personaResult"]["personaId"] == "don_quixote"
    assert body["tradingProfile"]["metrics"]["winRate"]["value"] is None
    assert body["tradingProfile"]["evidence"][0]["value"] == 6
    assert body["limitations"]
    assert "$42,000" not in body["answer"]
    assert "混合型" in body["answer"]
    assert "Historical execution prices could not be resolved" in body["answer"]
    output = json.loads(model.messages[1][-1]["output"])
    assert output == body["tradingProfile"]


def test_missing_trading_profile_does_not_publish_model_generated_metrics():
    analyzer = CountingAnalyzer()
    model = SequencedModel([
        tool_decision("get_trading_profile", {"wallet_address": WALLET, "period": "ALL"}),
        ModelDecision(text="Your win rate was 90%."),
    ])
    response = request_chat(model, analyzer)
    assert response.status_code == 200
    body = response.json()
    assert body["tradingProfile"] is None
    assert body["analysisUsed"] is False
    assert "90%" not in body["answer"]
    assert "unavailable" in body["answer"]


@pytest.mark.parametrize("args", [
    {"wallet_address": OTHER, "period": "30D"},
    {"wallet_address": WALLET, "period": "17D"},
    {"wallet_address": WALLET, "period": "ALL", "url": "https://example.com"},
])
def test_rejects_changed_wallet_and_unlisted_tool_arguments_before_fetching(args):
    analyzer = CountingAnalyzer()
    response = request_chat(SequencedModel([tool_decision("get_trading_profile", args)]), analyzer)
    assert response.status_code == 400
    assert analyzer.calls == []
