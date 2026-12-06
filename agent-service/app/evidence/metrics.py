"""Runtime metric semantics backed by fields in the Analyzer v1 response."""
from __future__ import annotations

import math
from typing import Any

from app.schemas.wallet import WalletProfile


DEFINITIONS = {
    "buyConcentration": ("personaRanking.dimensions.CONCENTRATION.value", "HHI: sum of squared shares of priced buy USD by token; a Persona score, not coverage."),
    "buyValuationCoverage": ("personaRanking.dimensions.CONCENTRATION.confidence", "Priced buy legs divided by all buy legs; not valued swaps divided by all swaps."),
    "grossRealizedPnl": ("tradingProfiles.ALL.metrics.grossRealizedPnl", "Sum of verified sell proceeds minus FIFO buy costs, before fees."),
    "costBasisCoverage": ("tradingProfiles.ALL.dataQuality.costDiagnostics.costCoverage", "Verified sell legs divided by all observed sell legs; null when there are no sell legs."),
    "tradingFrequency": ("tradingProfiles.ALL.metrics.tradingFrequency", "Dated qualifying swaps divided by the actual observed days, including idle time to the cutoff."),
    "tokenConcentration": ("tradingProfiles.ALL.metrics.tokenConcentration", "Largest priced non-quote token buy USD share of all priced non-quote token buys; not holdings or sell volume."),
}


def runtime_metric_evidence(snapshot: WalletProfile) -> dict[str, dict[str, Any]]:
    """Expose only explicit Analyzer fields; unavailable values stay null."""
    result: dict[str, dict[str, Any]] = {}
    dimensions = (snapshot.persona_ranking or {}).get("dimensions") or {}
    concentration = dimensions.get("CONCENTRATION") if isinstance(dimensions, dict) else None
    if not isinstance(concentration, dict):
        concentration = {}
    for key in ("buyConcentration", "buyValuationCoverage"):
        source, methodology = DEFINITIONS[key]
        raw = concentration.get("value" if key == "buyConcentration" else "confidence")
        sample = concentration.get("sampleSize")
        valid = (isinstance(raw, (int, float)) and not isinstance(raw, bool)
                 and math.isfinite(raw) and 0 <= raw <= 100
                 and isinstance(sample, int) and not isinstance(sample, bool) and sample > 0)
        result[key] = {"source": source, "methodology": methodology,
                       "value": raw / 100 if valid else None, "unit": "fraction",
                       "sampleCount": sample if isinstance(sample, int) and sample >= 0 else 0,
                       "status": "partial" if valid and not snapshot.data_quality.history_complete else
                                 "available" if valid else "unavailable",
                       "reason": None if valid else "Persona buy-leg evidence is absent or has no priced sample."}

    all_period = (snapshot.trading_profiles or {}).get("ALL")
    metrics = all_period.metrics if all_period else None
    for key, metric_name in (("grossRealizedPnl", "gross_realized_pnl"),
                             ("tradingFrequency", "trading_frequency"),
                             ("tokenConcentration", "token_concentration")):
        source, methodology = DEFINITIONS[key]
        metric = getattr(metrics, metric_name, None)
        result[key] = {"source": source, "methodology": metric.methodology or methodology if metric else methodology,
                       "value": metric.value if metric else None, "unit": metric.unit if metric else
                       ("USD" if key == "grossRealizedPnl" else "swaps/day" if key == "tradingFrequency" else "fraction"),
                       "sampleCount": metric.sample_size if metric else 0,
                       "status": metric.availability.lower() if metric else "unavailable",
                       "reason": metric.reason if metric else "Trading profile for ALL is absent."}
    source, methodology = DEFINITIONS["costBasisCoverage"]
    diagnostics = all_period.data_quality.cost_diagnostics if all_period else None
    coverage = diagnostics.cost_coverage if diagnostics else None
    result["costBasisCoverage"] = {"source": source, "methodology": methodology,
                                   "value": coverage, "unit": "fraction",
                                   "sampleCount": diagnostics.total_sell_legs if diagnostics else 0,
                                   "status": "partial" if coverage is not None and not snapshot.data_quality.history_complete else
                                             "available" if coverage is not None else "unavailable",
                                   "reason": None if coverage is not None else "No verified sell-leg coverage field."}
    for item in result.values():
        item["origin"] = "analyzer_runtime"
    return result
