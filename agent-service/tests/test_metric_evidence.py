"""Metric names, denominators and runtime evidence stay distinct."""
from app.evidence.metrics import runtime_metric_evidence
from app.graph.workflow import (_guard_inferred_buy_coverage, _guard_unverified_realized_pnl,
                                _guard_unverified_wallet_identity)
from app.schemas.wallet import WalletProfile
from conftest import wallet_profile_payload
from test_trading_profile import trading_payload


def test_semantics_are_sourced_from_distinct_analyzer_fields():
    trading = trading_payload()
    trading["period"]["id"] = "ALL"
    for metric in trading["metrics"].values():
        metric["period"]["id"] = "ALL"
    concentration = trading["metrics"]["tokenConcentration"]
    concentration.update(value=0.392, availability="PARTIAL", status="partial",
                         sampleCount=3, sampleSize=3,
                         dataQuality={"eligibleSamples": 5, "measuredSamples": 3})
    profile = WalletProfile.model_validate({
        **wallet_profile_payload(history_complete=False, pricing_coverage=0.75),
        "personaRanking": {"dimensions": {"CONCENTRATION": {
            "value": 51.0, "confidence": 80.0, "sampleSize": 4, "evidence": []}}},
        "tradingProfiles": {"ALL": trading},
    })
    result = runtime_metric_evidence(profile)
    assert result["buyConcentration"]["value"] == 0.51
    assert result["buyValuationCoverage"]["value"] == 0.8
    assert result["tokenConcentration"]["value"] == 0.392
    assert result["tradingFrequency"]["value"] == 0.2
    assert result["grossRealizedPnl"]["value"] is None
    assert result["grossRealizedPnl"]["status"] == "unavailable"
    assert result["costBasisCoverage"]["value"] is None
    assert all(item["source"] and item["methodology"] for item in result.values())
    correct = "买入估值覆盖率为 80%。"
    assert _guard_inferred_buy_coverage(correct, profile) == correct
    confused = _guard_inferred_buy_coverage("买入估值覆盖率为 51%，所以集中度门槛已达成。", profile)
    assert "51%" not in confused and "80.0%" in confused
    assert "$42" not in _guard_unverified_realized_pnl("毛已实现盈亏为 $42。", profile)


def test_missing_runtime_evidence_never_becomes_zero_or_inferred_coverage():
    profile = WalletProfile.model_validate(wallet_profile_payload(pricing_coverage=1.0))
    result = runtime_metric_evidence(profile)
    assert all(item["value"] is None for item in result.values())
    cleaned = _guard_inferred_buy_coverage("买入估值覆盖率 100%。", profile)
    assert "买入估值覆盖率 100%" not in cleaned
    assert "未单独核实" in cleaned


def test_passive_session_address_is_not_claimed_to_be_a_program():
    answer = "规则来自知识库。\n\n可按此判断（但当前提供的是系统地址 `1111…1111`，不能分析）。"
    cleaned = _guard_unverified_wallet_identity(answer, None)
    assert "系统地址" not in cleaned and "规则来自知识库" in cleaned
    assert _guard_unverified_wallet_identity("System Program 处理账户指令。", None) == "System Program 处理账户指令。"
