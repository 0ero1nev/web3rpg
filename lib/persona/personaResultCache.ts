import type { PersonaResult } from "./personaResult";
import type { TradingProfiles } from "../analysis/tradingProfileTypes";

const CACHE_PREFIX = "web3rpg:persona-result:v1:";
export const personaResultCacheKey = (address: string) => `${CACHE_PREFIX}${address}`;
export const PERSONA_RESULT_BROWSER_CACHE_TTL_MS = 10 * 60 * 1000;

type CachedPersonaResult = {
  expiresAt: number;
  result: PersonaResult;
  partialHistory: boolean;
  tradingProfiles?: TradingProfiles;
};

export function readCachedPersonaResult(
  address: string, options: { allowExpired?: boolean } = {},
): Omit<CachedPersonaResult, "expiresAt"> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(personaResultCacheKey(address));
    if (!raw) return null;
    const cached = JSON.parse(raw) as Partial<CachedPersonaResult>;
    if (!cached.expiresAt || (!options.allowExpired && cached.expiresAt <= Date.now()) || !cached.result) {
      window.localStorage.removeItem(personaResultCacheKey(address));
      return null;
    }
    // An old browser snapshot lacks the independent buy-size metric. Result
    // pages fetch the existing server snapshot again to refresh derived fields.
    if (!options.allowExpired && (!cached.tradingProfiles?.["30D"]?.metrics?.averageBuySize
      || cached.tradingProfiles["30D"].metrics.tradingFrequency.sampleCount === undefined
      || cached.tradingProfiles["30D"].dataQuality.costDiagnostics?.method !== "FIFO")) return null;
    return { result: cached.result, partialHistory: cached.partialHistory === true, tradingProfiles: cached.tradingProfiles };
  } catch {
    return null;
  }
}

export function writeCachedPersonaResult(
  address: string, result: PersonaResult, partialHistory = false, tradingProfiles?: TradingProfiles,
): void {
  if (typeof window === "undefined") return;
  try {
    const cached: CachedPersonaResult = {
      expiresAt: Date.now() + PERSONA_RESULT_BROWSER_CACHE_TTL_MS,
      result,
      partialHistory,
      tradingProfiles,
    };
    window.localStorage.setItem(personaResultCacheKey(address), JSON.stringify(cached));
  } catch {
    // Storage can be unavailable in private/restricted browser contexts. The
    // server cache remains the fallback and analysis correctness is unchanged.
  }
}
