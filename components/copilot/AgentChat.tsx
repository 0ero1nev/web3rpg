"use client";

import type { TradingProfiles } from "@/lib/analysis/tradingProfileTypes";
import type { PersonaResult } from "@/lib/persona/personaResult";
import { PersistentWalletChat } from "./PersistentWalletChat";

/** Both result surfaces use the same SQLite-backed session and SSE client. */
export function InlineAgentChat({ wallet, persona, tradingProfiles }: {
  wallet: string; persona: PersonaResult; tradingProfiles?: TradingProfiles;
}) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet)) return null;
  return <PersistentWalletChat key={wallet} wallet={wallet} persona={persona}
    tradingProfiles={tradingProfiles} embedded />;
}

/** Keep the old component export for callers while routing it through the canonical chat. */
export function AgentChat({ wallet, persona, tradingProfiles, embedded = false }: {
  wallet: string; persona: PersonaResult; tradingProfiles?: TradingProfiles; embedded?: boolean;
}) {
  return <PersistentWalletChat key={wallet} wallet={wallet} persona={persona}
    tradingProfiles={tradingProfiles} embedded={embedded} />;
}
