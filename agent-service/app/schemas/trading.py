from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, model_validator


def _camel(value: str) -> str:
    head, *tail = value.split("_")
    return head + "".join(part.title() for part in tail)


class TradingModel(BaseModel):
    model_config = ConfigDict(alias_generator=_camel, populate_by_name=True, extra="forbid")


TradingPeriod = Literal["30D", "90D", "ALL"]
Unit = Literal["fraction", "multiple", "USD", "seconds", "swaps/day"]


class TradingWindow(TradingModel):
    id: TradingPeriod
    start_at: datetime | None
    end_at: datetime
    observed_from: datetime | None
    covered: bool


class MetricQuality(TradingModel):
    eligible_samples: int = Field(ge=0)
    measured_samples: int = Field(ge=0)


class TradingMetric(TradingModel):
    value: FiniteFloat | None
    unit: Unit
    availability: Literal["AVAILABLE", "PARTIAL", "UNAVAILABLE"]
    # Optional only for previously cached Analyzer profiles.
    status: Literal["available", "partial", "unavailable"] | None = None
    reason: str | None = None
    methodology: str | None = None
    sample_count: int | None = Field(default=None, ge=0)
    sample_size: int = Field(ge=0)
    period: TradingWindow
    data_quality: MetricQuality
    limitations: list[str]

    @model_validator(mode="after")
    def validate_sample(self) -> "TradingMetric":
        if (self.value is None) != (self.availability == "UNAVAILABLE"):
            raise ValueError("Unavailable metrics must have a null value")
        if self.status is not None:
            if self.status.upper() != self.availability or not self.reason or not self.methodology:
                raise ValueError("Metric status, reason and methodology must agree")
            if self.sample_count is None or self.sample_count != self.sample_size:
                raise ValueError("Metric sampleCount must match sampleSize")
        if not self.sample_size <= self.data_quality.measured_samples <= self.data_quality.eligible_samples:
            raise ValueError("Invalid metric sample counts")
        return self


class TradingMetrics(TradingModel):
    win_rate: TradingMetric
    profit_factor: TradingMetric
    average_win: TradingMetric
    average_loss: TradingMetric
    risk_reward_ratio: TradingMetric
    maximum_drawdown: TradingMetric
    average_holding_time: TradingMetric
    trading_frequency: TradingMetric
    average_buy_size: TradingMetric | None = None
    average_position_size: TradingMetric
    token_concentration: TradingMetric
    gross_realized_pnl: TradingMetric
    net_realized_pnl: TradingMetric


class TradingFinding(TradingModel):
    label: str
    description: str
    evidence_ids: list[str]


class TradingStyle(TradingFinding):
    id: Literal["HOLDING", "ACTIVE", "MIXED", "INSUFFICIENT_DATA"]


class TradingEvidence(TradingModel):
    id: str
    label: str
    value: FiniteFloat
    unit: Unit | Literal["count"]


class TradingHistoryDiagnostics(TradingModel):
    fetched: int = Field(ge=0)
    qualifying_swap: int = Field(ge=0)
    valued_swap: int = Field(ge=0)
    history_limit: int = Field(gt=0)
    stop_reason: str
    oldest_transaction_timestamp: int | None
    pages_fetched: int | None = Field(default=None, ge=0)
    is_truncated: bool | None = None
    has_gaps: bool | None = None
    fetch_status: Literal["complete", "partial", "cancelled"] | None = None


class CostDiagnostics(TradingModel):
    total_lots: int = Field(ge=0)
    known_cost_lots: int = Field(ge=0)
    unknown_cost_lots: int = Field(ge=0)
    total_sell_legs: int = Field(ge=0)
    verified_sell_legs: int = Field(ge=0)
    unverified_sell_legs: int = Field(ge=0)
    cost_coverage: FiniteFloat | None = Field(default=None, ge=0, le=1)
    method: Literal["FIFO"]

    @model_validator(mode="after")
    def validate_counts(self) -> "CostDiagnostics":
        if self.known_cost_lots + self.unknown_cost_lots != self.total_lots:
            raise ValueError("FIFO lot counts must reconcile")
        if self.verified_sell_legs + self.unverified_sell_legs != self.total_sell_legs:
            raise ValueError("FIFO sell counts must reconcile")
        if self.total_sell_legs and self.cost_coverage is not None:
            if abs(self.cost_coverage - self.verified_sell_legs / self.total_sell_legs) > 1e-9:
                raise ValueError("FIFO cost coverage must match verified sell count")
        return self


class TradingQuality(TradingModel):
    history_complete: bool
    missing_dated_transactions: int = Field(ge=0)
    historical_pricing_status: Literal["OK", "PARTIAL", "UNAVAILABLE"]
    observed_swaps: int = Field(ge=0)
    swap_pricing_coverage: FiniteFloat | None = Field(ge=0, le=1)
    fee_treatment: Literal["GROSS_ONLY"]
    history_diagnostics: TradingHistoryDiagnostics | None = None
    cost_diagnostics: CostDiagnostics | None = None
    limitations: list[str]


class TradingProfile(TradingModel):
    wallet_address: str
    period: TradingWindow
    trading_style: TradingStyle
    strengths: list[TradingFinding]
    weaknesses: list[TradingFinding]
    behavior_patterns: list[TradingFinding]
    metrics: TradingMetrics
    data_quality: TradingQuality
    evidence: list[TradingEvidence]
    generated_at: datetime

    @model_validator(mode="after")
    def validate_evidence(self) -> "TradingProfile":
        evidence = {item.id for item in self.evidence}
        for finding in (self.trading_style, *self.strengths, *self.weaknesses, *self.behavior_patterns):
            if not evidence.issuperset(finding.evidence_ids):
                raise ValueError("Trading finding references missing evidence")
        for name in TradingMetrics.model_fields:
            metric = getattr(self.metrics, name)
            if metric is not None and metric.period != self.period:
                raise ValueError("Trading metric period must match its profile")
        return self
