"""Live Solana market data; no inferred or placeholder prices."""
from __future__ import annotations

from datetime import datetime, timezone
from math import isfinite
from typing import Any

import httpx

from app.schemas.agent import is_solana_public_key


class MarketDataError(RuntimeError):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class DexScreenerClient:
    ORIGIN = "https://api.dexscreener.com"

    def __init__(self, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self._client = httpx.AsyncClient(base_url=self.ORIGIN, timeout=10.0,
                                         follow_redirects=False, transport=transport)

    async def aclose(self) -> None:
        await self._client.aclose()

    async def _pairs(self, token_address: str) -> list[dict[str, Any]]:
        if not is_solana_public_key(token_address):
            raise ValueError("Invalid Solana token address.")
        try:
            response = await self._client.get(f"/token-pairs/v1/solana/{token_address}")
            response.raise_for_status()
            data = response.json()
        except (httpx.TimeoutException, httpx.RequestError):
            raise MarketDataError("MARKET_DATA_UNAVAILABLE") from None
        except (httpx.HTTPStatusError, ValueError):
            raise MarketDataError("MARKET_DATA_UNAVAILABLE") from None
        if not isinstance(data, list):
            raise MarketDataError("MARKET_DATA_INVALID_RESPONSE")
        return [pair for pair in data if isinstance(pair, dict)
                and pair.get("chainId") == "solana"
                and isinstance(pair.get("baseToken"), dict)
                and pair["baseToken"].get("address") == token_address]

    async def get_token_info(self, token_address: str) -> dict[str, Any]:
        pairs = await self._pairs(token_address)
        if not pairs:
            return {"tokenAddress": token_address, "available": False,
                    "reason": "NO_MATCHING_SOLANA_PAIR", "source": "DEX Screener"}
        pair = max(pairs, key=lambda item: self._liquidity(item))
        token = pair["baseToken"]
        return {"tokenAddress": token_address, "available": True,
                "name": token.get("name"), "symbol": token.get("symbol"),
                "pairAddress": pair.get("pairAddress"), "dexId": pair.get("dexId"),
                "liquidityUsd": self._liquidity(pair), "source": "DEX Screener",
                "observedAt": datetime.now(timezone.utc).isoformat()}

    async def get_token_price(self, token_address: str) -> dict[str, Any]:
        pairs = await self._pairs(token_address)
        priced = []
        for pair in pairs:
            try:
                price = float(pair.get("priceUsd"))
            except (TypeError, ValueError):
                continue
            if isfinite(price) and price > 0:
                priced.append((pair, price))
        if not priced:
            return {"tokenAddress": token_address, "available": False,
                    "reason": "NO_LIVE_USD_PRICE", "source": "DEX Screener"}
        pair, price = max(priced, key=lambda item: self._liquidity(item[0]))
        return {"tokenAddress": token_address, "available": True, "priceUsd": price,
                "pairAddress": pair.get("pairAddress"), "dexId": pair.get("dexId"),
                "liquidityUsd": self._liquidity(pair), "source": "DEX Screener",
                "observedAt": datetime.now(timezone.utc).isoformat()}

    @staticmethod
    def _liquidity(pair: dict[str, Any]) -> float:
        try:
            value = float((pair.get("liquidity") or {}).get("usd"))
        except (TypeError, ValueError, AttributeError):
            return 0.0
        return value if isfinite(value) and value > 0 else 0.0
