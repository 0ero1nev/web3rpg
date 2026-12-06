"""Responses API schemas; execution lives in registry.py."""

def definition(name: str, description: str, properties: dict, required: list[str]) -> dict:
    return {
        "type": "function", "name": name, "description": description, "strict": True,
        "parameters": {"type": "object", "properties": properties,
                       "required": required, "additionalProperties": False},
    }

WALLET = {"type": "string", "description": "A Solana wallet public key."}
TOKEN = {"type": "string", "description": "A Solana token mint address."}
TOOL_DEFINITIONS = [
    definition("analyze_wallet", "Analyze the actual session wallet's Persona classification and its evidence. Do not call for general Persona definitions or numeric trading profile metrics.",
               {"wallet_address": WALLET}, ["wallet_address"]),
    definition("get_trading_profile", "Read observed numeric trading metrics, performance availability, concentration, and strengths or weaknesses for the session wallet and requested period. Do not call for general metric definitions.",
               {"wallet_address": WALLET, "period": {"type": "string", "enum": ["30D", "90D", "ALL"]}},
               ["wallet_address", "period"]),
    definition("compare_wallets", "Compare two explicitly supplied Solana wallets using the deterministic analyzer.",
               {"wallet_address_a": WALLET, "wallet_address_b": WALLET},
               ["wallet_address_a", "wallet_address_b"]),
    definition("get_token_info", "Get token identity and metadata from live DEX Screener pairs. A price-only request for an explicit mint needs get_token_price instead.",
               {"token_address": TOKEN}, ["token_address"]),
    definition("get_token_price", "Get the current USD price of an explicit Solana token mint from a live DEX Screener pair. This result also identifies its provider, pair, and observation time; token info is unnecessary for a price-only request.",
               {"token_address": TOKEN}, ["token_address"]),
    definition(
        "search_knowledge",
        "Search curated Onchain Persona definitions, trading methods, Solana concepts, and project docs. "
        "Use for knowledge questions or alongside wallet tools when explaining a project rule; "
        "use it alone for general rules without an actual-wallet request. Never use it as runtime wallet or market evidence. "
        "Scores rank vector proximity, not factual confidence.",
        {
            "query": {"type": "string",
                      "description": "Concise nonempty question or concept to retrieve, at most 2000 characters."},
            "category": {"type": ["string", "null"],
                         "enum": ["persona", "trading_methodology", "blockchain", "project", None],
                         "description": "Optional knowledge category; null searches all."},
            "top_k": {"type": ["integer", "null"],
                      "description": "Optional result limit from 1 to 20; null defaults to five."},
        },
        ["query", "category", "top_k"],
    ),
]
