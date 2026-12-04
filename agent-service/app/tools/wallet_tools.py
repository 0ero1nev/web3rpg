from __future__ import annotations

from typing import Protocol
from app.clients.analyzer_client import AnalyzerClientError, AnalyzerErrorKind
from app.schemas.trading import TradingPeriod, TradingProfile

from app.schemas.wallet import WalletProfile, WalletToolResult
from app.schemas.agent import is_solana_public_key


class WalletAnalyzer(Protocol):
    async def analyze_wallet(self, wallet_address: str) -> WalletProfile: ...


async def analyze_wallet(
    wallet_address: str, client: WalletAnalyzer, *, snapshot: WalletProfile | None = None,
) -> WalletToolResult:
    """Call only the configured analyzer; no arbitrary URL or code execution."""
    profile = snapshot if snapshot is not None else await client.analyze_wallet(wallet_address)
    observed_tokens = dict.fromkeys(
        mint for mint in (
            [item.get("mint") for item in profile.holdings]
            + [change.get("mint") for transaction in profile.transactions
               for change in transaction.get("tokenChanges", [])]
        ) if isinstance(mint, str) and is_solana_public_key(mint)
    )
    return WalletToolResult(
        wallet_address=profile.address,
        token_addresses=list(observed_tokens)[:50],
        wallet_value_usd=profile.wallet_value_usd,
        persona_result=profile.persona_result,
        persona_ranking=profile.persona_ranking,
        position_telemetry=profile.position_telemetry,
        valuation_summary=profile.valuation_summary,
        position_performance=profile.position_performance,
        trade_sequences=profile.trade_sequences,
        data_quality=profile.data_quality,
    )


def get_trading_profile(
    wallet_address: str, period: TradingPeriod, snapshot: WalletProfile,
) -> TradingProfile:
    profile = (snapshot.trading_profiles or {}).get(period)
    if profile is None or profile.wallet_address != wallet_address or profile.period.id != period:
        raise AnalyzerClientError(
            AnalyzerErrorKind.CONTRACT,
            "A trading profile for this wallet and period is unavailable.",
            retryable=False,
        )
    return profile
