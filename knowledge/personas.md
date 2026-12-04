# Onchain Persona: existing Persona definitions and eligibility

Source of truth: `data/personaDefinitions.ts` (display), `lib/persona/personaScoring.ts` (eligibility and score). These are behavioral labels inferred from measured wallet evidence, not guarantees about the owner. Normal assignment needs at least 10 qualifying swaps, an eligible Persona, and match score at least 50. Missing dimensions contribute zero to the declared weighted score instead of redistributing their weight. Incomplete history reduces confidence.

## Sisyphus — SISYPHUS / BACK TO ZERO

The displayed theme describes repeated trading with little economic progress. Scoring combines ACTIVITY 30%, TURNOVER 20%, REPETITION 20%, and inverse EFFICIENCY 30%. Eligibility requires at least 25 qualifying swaps, measured USD economic progress, and at least 50% realized-PnL coverage. Without verified PnL evidence this Persona is ineligible; activity alone is insufficient.

## Newton — ISAAC NEWTON / THE FOMO GENIUS

The displayed theme is selling and buying back after a rise. Scoring combines REENTRY 35%, FOMO_REENTRY 55%, and ACTIVITY 10%. Eligibility requires at least 10 qualifying swaps, a completed position, at least two re-entry opportunities, and at least two priced exit/re-entry pairs.

## Caesar — JULIUS CAESAR / ALL ROADS LEAD TO ONE BAG

The displayed theme is concentration and repeated additions to an asset. Scoring combines CONCENTRATION 35%, inverse DIVERSIFICATION 15%, RISK_EXPANSION 35%, and REPETITION 15%. Eligibility requires at least 10 qualifying swaps, at least 50% priced acquisition coverage, at least three ADD events, and repeated additions to at least one asset.

## Croesus — CROESUS / THE WHALE KING

The displayed theme is large observed trade volume. Scoring combines total USD volume 55%, trade size 30%, and largest priced trade 15%. Eligibility requires at least 10 qualifying swaps, at least 10 USD-valued swaps, measured total volume, and at least 50% volume coverage. The score describes observed activity, not proof of wallet wealth.

## Icarus — ICARUS / TOO CLOSE TO THE SUN

The displayed theme is a large measured rise followed by substantial giveback. A candidate position must have measured entry and peak prices plus exit or current price; peak return at least 100%, giveback at least 50%, price coverage at least 75%, and peak confidence above LOW. The match uses the top three measured episode scores, combining rise 55% and giveback 45%. Missing historical peak prices prevent a confident classification.

## Midas — KING MIDAS / THE GOLDEN TOUCH

The displayed theme is a profitable open holding that has not yet been realized. A qualifying open position needs measured entry and current prices, unrealized return above zero, current value at least USD 100, and holding duration at least seven days. Score combines unrealized gain 45%, holding duration 30%, and the wallet's tendency to leave positions open 25%. Unrealized profit is not realized PnL.

## Don Quixote — DON QUIXOTE / THE BAG BELIEVER

The displayed theme is persisting with a losing open position. Eligibility requires an open reconstructed position, measured entry and current prices, and negative unrealized return. Match is the geometric combination of loss severity and holding persistence. The displayed ID uses `don-quixote`; the scoring ID is `don_quixote`.

## Napoleon — NAPOLEON / THE OVEREXTENDER

The displayed theme is increasing position size after wins and then taking a loss. Eligibility requires an observed overextension event in one episode chain: at least three priced completed episodes overall, a preceding winning streak of at least two, position-size expansion of at least 1.5 times, and a subsequent loss of at least 20%. A collection of unrelated wins, expansions, and losses is insufficient.
