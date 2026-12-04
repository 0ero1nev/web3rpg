"""Central validation and dispatch for bounded tool execution."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

from app.clients.analyzer_client import AnalyzerClientError, AnalyzerErrorKind
from app.graph.state import ToolCall
from app.rag.retrieve import KnowledgeRetriever, validate_retrieval_request
from app.schemas.agent import ChatRequest, is_solana_public_key
from app.schemas.wallet import WalletProfile, WalletToolResult
from app.schemas.trading import TradingProfile
from app.tools.definitions import TOOL_DEFINITIONS
from app.tools.market_data import DexScreenerClient
from app.tools.wallet_tools import WalletAnalyzer, analyze_wallet, get_trading_profile


@dataclass
class ToolContext:
    request: ChatRequest
    analyzer: WalletAnalyzer
    market: DexScreenerClient
    snapshot: WalletProfile | None = None
    analysis: WalletToolResult | None = None
    trading_profile: TradingProfile | None = None
    lookup_error: dict[str, Any] | None = None
    prior_token_addresses: frozenset[str] = frozenset()
    knowledge_retriever: KnowledgeRetriever | None = None


class UnverifiedTokenReference(ValueError):
    """A follow-up mint was neither supplied nor unambiguously established."""


class ToolRegistry:
    def __init__(self) -> None:
        self.definitions = {item["name"]: item for item in TOOL_DEFINITIONS}
        self.handlers: dict[str, Callable[[dict[str, Any], ToolContext], Awaitable[dict[str, Any]]]] = {
            "analyze_wallet": self._analyze,
            "get_trading_profile": self._trading,
            "compare_wallets": self._compare,
            "get_token_info": self._token_info,
            "get_token_price": self._token_price,
            "search_knowledge": self._search_knowledge,
        }

    def validate(self, call: ToolCall, request: ChatRequest, context: ToolContext) -> dict[str, Any]:
        definition = self.definitions.get(call.name)
        if definition is None or call.name not in self.handlers:
            raise ValueError("The model requested an unsupported tool.")
        arguments = call.arguments
        schema = definition["parameters"]
        if call.name == "search_knowledge":
            if not isinstance(arguments, dict) or "query" not in arguments or not set(arguments) <= {
                "query", "category", "top_k"
            }:
                raise ValueError("Invalid knowledge tool arguments.")
            query, category = validate_retrieval_request(
                arguments["query"], arguments.get("category"),
                5 if arguments.get("top_k") is None else arguments["top_k"], None,
            )
            return {"query": query, "category": category,
                    "top_k": 5 if arguments.get("top_k") is None else arguments["top_k"]}
        if set(arguments) != set(schema["required"]):
            raise ValueError("Invalid tool arguments.")
        for key, value in arguments.items():
            if not isinstance(value, str) or not value:
                raise ValueError("Invalid tool arguments.")
            if key.startswith("wallet_address") or key == "token_address":
                if not is_solana_public_key(value):
                    raise ValueError("Invalid Solana address.")
            if key == "period" and value not in ("30D", "90D", "ALL"):
                raise ValueError("Unsupported trading period.")
        if call.name in {"analyze_wallet", "get_trading_profile"}:
            if arguments["wallet_address"] != request.wallet_address:
                raise ValueError("The tool may analyze only the wallet in the request.")
        elif call.name == "compare_wallets":
            if arguments["wallet_address_a"] != request.wallet_address:
                raise ValueError("The comparison must start with the session wallet.")
            if arguments["wallet_address_b"] not in request.message:
                raise ValueError("The second wallet must be explicitly supplied in this turn.")
        elif call.name in {"get_token_info", "get_token_price"}:
            token = arguments["token_address"]
            holdings = context.snapshot.holdings if context.snapshot else []
            transactions = context.snapshot.transactions if context.snapshot else []
            observed = any(item.get("mint") == token for item in holdings) or any(
                change.get("mint") == token
                for transaction in transactions
                for change in transaction.get("tokenChanges", [])
            )
            if token not in request.message and not observed and token not in context.prior_token_addresses:
                raise UnverifiedTokenReference("The token must be supplied or established in this conversation.")
        return arguments

    async def execute(self, call: ToolCall, context: ToolContext, timeout: float) -> dict[str, Any]:
        args = self.validate(call, context.request, context)
        async with asyncio.timeout(timeout):
            return await self.handlers[call.name](args, context)

    @staticmethod
    async def _snapshot(address: str, context: ToolContext) -> WalletProfile:
        if context.snapshot is not None and context.snapshot.address == address:
            return context.snapshot
        snapshot = await context.analyzer.analyze_wallet(address)
        if snapshot.address != address:
            raise AnalyzerClientError(AnalyzerErrorKind.CONTRACT,
                                      "Analyzer returned a different wallet.", retryable=False)
        if address == context.request.wallet_address:
            context.snapshot = snapshot
        return snapshot

    async def _analyze(self, args: dict, context: ToolContext) -> dict:
        snapshot = await self._snapshot(args["wallet_address"], context)
        context.analysis = await analyze_wallet(args["wallet_address"], context.analyzer, snapshot=snapshot)
        return context.analysis.model_dump(by_alias=True, mode="json")

    async def _trading(self, args: dict, context: ToolContext) -> dict:
        snapshot = await self._snapshot(args["wallet_address"], context)
        context.trading_profile = get_trading_profile(args["wallet_address"], args["period"], snapshot)
        return context.trading_profile.model_dump(by_alias=True, mode="json")

    async def _compare(self, args: dict, context: ToolContext) -> dict:
        a, b = args["wallet_address_a"], args["wallet_address_b"]
        if a == b:
            first = await self._snapshot(a, context)
            second = first
        else:
            first = await self._snapshot(a, context)
            second = await self._snapshot(b, context)
        def summary(profile: WalletProfile) -> dict:
            valuation = profile.valuation_summary
            return {"walletAddress": profile.address, "transactionCount": profile.transaction_count,
                    "analyzedTransactionCount": profile.analyzed_transaction_count,
                    "personaResult": profile.persona_result.model_dump(by_alias=True, mode="json") if profile.persona_result else None,
                    "qualifyingSwapCount": valuation.qualifying_swap_count if valuation else None,
                    "valuedSwapCount": valuation.valued_swap_count if valuation else None,
                    "dataQuality": profile.data_quality.model_dump(by_alias=True, mode="json")}
        return {"walletA": summary(first), "walletB": summary(second), "source": "Onchain Persona analyzer"}

    async def _token_info(self, args: dict, context: ToolContext) -> dict:
        return await context.market.get_token_info(args["token_address"])

    async def _token_price(self, args: dict, context: ToolContext) -> dict:
        return await context.market.get_token_price(args["token_address"])

    async def _search_knowledge(self, args: dict, context: ToolContext) -> dict:
        retriever = context.knowledge_retriever or KnowledgeRetriever()
        result = await retriever.retrieve_knowledge(**args)
        return result.to_dict()


REGISTRY = ToolRegistry()
