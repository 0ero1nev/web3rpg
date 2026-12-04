# Solana transaction and trading concepts

This is a curated technical reference. Sources are official Solana, Jupiter, and Raydium documentation linked in each section. It does not describe any particular wallet's history.

## Solana transactions and instructions

A Solana transaction carries signatures and a message containing instructions and a recent blockhash. Instructions execute within the transaction; programs may invoke inner instructions. A transaction signature identifies the transaction, while parsed instructions and balance changes provide the evidence needed to classify a wallet's token movement. Source: [Solana transactions](https://solana.com/developers/docs/core/transactions).

## SPL token, token mint, token account, and owner

A token mint identifies a fungible token and stores mint configuration. Token balances live in token accounts; each token account is for a particular mint and has an owner authority. A token-account address is not automatically the owner's wallet address. Associated token accounts are derived for a particular owner and mint, but ownership still needs validation from account data. Sources: [Solana tokens](https://solana.com/developers/docs/tokens), [Create token account](https://solana.com/developers/docs/tokens/basics/create-token-account).

## Swap and transfer

A token transfer moves tokens between token accounts. A swap is an exchange involving asset flows and often multiple instructions. A transfer alone is neither a buy nor a sell, and a swap's buy/sell attribution depends on the wallet's net assets and execution evidence. Token-account owner and pre/post balances help distinguish internal movement from an external transfer. Source: [Transfer tokens](https://solana.com/developers/docs/tokens/basics/transfer-tokens). Project-specific classification: `lib/analysis/normalizeTradingEvents.ts`.

## Jupiter and Raydium

Jupiter's swap API can construct transactions from routed swap quotes, potentially using liquidity from underlying venues. Raydium provides Solana liquidity pools and swap interfaces. Seeing a Jupiter route or Raydium program is execution context; it does not by itself prove the wallet's USD cost or realized PnL. Sources: [Jupiter swap API](https://developers.jup.ag/docs/api-reference/swap/v1/swap), [Raydium first swap](https://github.com/raydium-io/raydium-docs-v1/blob/main/getting-started/first-swap.mdx).

## Transaction and priority fees

Solana transaction fees include a base fee; optional prioritization fees can increase scheduling priority. Fee payment is recorded in lamports, whereas fee-net USD PnL needs a defensible conversion and attribution to the relevant trade. A transaction fee cannot simply be treated as a known USD trading fee. Source: [Solana fee structure](https://solana.com/developers/docs/core/fees/fee-structure).
