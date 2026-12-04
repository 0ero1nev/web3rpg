import "server-only";

import { normalizeTransactions } from "@/lib/analysis/normalizeTransactions";
import { reconstructPositions } from "@/lib/analysis/reconstructPositions";
import { mapWithConcurrency } from "./concurrency";
import type { HistoryPaginationDiagnostics, HistoryStopReason } from "./historyPagination";
import { clearHistoryCheckpoint, readHistoryCheckpoint, writeHistoryCheckpoint } from "./historyCheckpoint";
import {
  normalizeSolWsolEconomicFlows,
  WSOL_MINT,
  type SolWsolNativeTransfer,
  type SolWsolNormalization,
  type SolWsolTokenTransfer,
} from "./solWsolFlows";

export const MAX_TRANSACTIONS = 10_000;
const DEFAULT_HISTORY_PAGES = 120;
const HARD_TRANSACTION_LIMIT = 50_000;
const HARD_PAGE_LIMIT = 500;
export const HELIUS_BALANCES_ENDPOINT = "/v1/wallet/{address}/balances";
export const HELIUS_HISTORY_ENDPOINT = "/v1/wallet/{address}/history";
export const HELIUS_PARSED_TRANSACTIONS_ENDPOINT = "/v0/transactions";

const HELIUS_API_ORIGIN = "https://api.helius.xyz";
const PAGE_SIZE = 100;
const MAX_BALANCE_PAGES = 100;
const MAX_RATE_LIMIT_RETRIES = 3;
const PROVIDER_TIMEOUT_MS = 15_000;

function delay(milliseconds: number) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// Provider response types deliberately live in this module. No UI or route should
// consume them directly; buildWalletProfile is the public boundary.
export type HeliusBalance = {
  mint: string;
  symbol?: string | null;
  balance: number;
  usdValue?: number | null;
};

type HeliusBalancesPage = {
  balances?: HeliusBalance[];
  totalUsdValue?: number | null;
  pagination?: {
    page?: number;
    limit?: number;
    hasMore?: boolean;
  };
};

export type HeliusBalanceChange = {
  mint: string;
  amount: number;
  decimals?: number;
};

export type HeliusHistoryTransaction = {
  signature: string;
  timestamp: number | null;
  slot?: number;
  type?: string | null;
  fee?: number | null;
  feePayer?: string | null;
  error?: unknown;
  balanceChanges?: HeliusBalanceChange[];
  source?: string | null;
  programIds?: string[];
  solWsolNormalization?: SolWsolNormalization;
  /** Retained for transfer candidates; unrelated swap CPI transfers are not exposed here. */
  tokenTransfers?: SolWsolTokenTransfer[];
  transferInstructions?: HeliusParsedInstruction[];
  preTokenBalances?: HeliusTokenBalanceEvidence[];
  postTokenBalances?: HeliusTokenBalanceEvidence[];
};

export type HeliusParsedInstruction = {
  programId?: string;
  accounts?: string[];
  data?: string;
  innerInstructions?: HeliusParsedInstruction[];
};

export type HeliusTokenBalanceEvidence = {
  accountIndex?: number;
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string; decimals?: number };
};

type HeliusHistoryPage = {
  data?: HeliusHistoryTransaction[];
  pagination?: {
    hasMore?: boolean;
    nextCursor?: string | null;
  };
};

type HeliusParsedTransaction = {
  signature?: string;
  type?: string | null;
  source?: string | null;
  instructions?: HeliusParsedInstruction[];
  events?: {
    swap?: {
      nativeInput?: { account?: string; amount?: string | number } | null;
      nativeOutput?: { account?: string; amount?: string | number } | null;
      tokenInputs?: HeliusParsedSwapToken[];
      tokenOutputs?: HeliusParsedSwapToken[];
    } | null;
  } | null;
  nativeTransfers?: SolWsolNativeTransfer[];
  tokenTransfers?: SolWsolTokenTransfer[];
  fee?: number | null;
  preTokenBalances?: HeliusTokenBalanceEvidence[];
  postTokenBalances?: HeliusTokenBalanceEvidence[];
};

type HeliusParsedSwapToken = {
  userAccount?: string;
  mint?: string;
  rawTokenAmount?: {
    tokenAmount?: string | number;
    decimals?: number;
  };
};

type HeliusParsedEnrichment = {
  type?: string;
  balanceChanges?: HeliusBalanceChange[];
  source?: string;
  programIds?: string[];
  solWsolNormalization?: SolWsolNormalization;
  tokenTransfers?: SolWsolTokenTransfer[];
  transferInstructions?: HeliusParsedInstruction[];
  preTokenBalances?: HeliusTokenBalanceEvidence[];
  postTokenBalances?: HeliusTokenBalanceEvidence[];
};

type ParsedEnrichmentCacheEntry = {
  expiresAt: number;
  enrichment: HeliusParsedEnrichment;
};

export type HeliusWalletData = {
  balances: HeliusBalance[];
  transactions: HeliusHistoryTransaction[];
  historyComplete: boolean;
  historyLimit: number;
  historyPagination: HistoryPaginationDiagnostics;
  /**
   * True when the balance request was skipped because the COMPLETE analysis
   * window proves fewer than the general history minimum of qualifying swaps:
   * every Persona is ineligible regardless of holdings, so current-balance
   * data cannot influence any result. This is decided only AFTER the entire
   * transaction window is classified — never from partial pages.
   */
  balancesSkippedForLowActivity?: boolean;
};

// ---- Request-identity telemetry (dev/test only) ----
// Records method+path+body identity of every Helius request so tests and dev
// tooling can detect duplicate fetches. Never records query strings or
// headers, so API keys cannot leak. Enabled by HELIUS_TRACE_DUPLICATES=1 or
// the exported test hook.
const requestIdentities: string[] = [];
let telemetryEnabled = process.env.HELIUS_TRACE_DUPLICATES === "1";
const PARSED_ENRICHMENT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PARSED_ENRICHMENT_CACHE_MAX_ENTRIES = 50_000;
const heliusGlobal = globalThis as typeof globalThis & {
  __web3rpgParsedEnrichmentCache?: Map<string, ParsedEnrichmentCacheEntry>;
};
// Parsed transactions are immutable once confirmed. Keeping this cache on
// globalThis preserves it across development hot reloads and lets overlapping
// 1,000-transaction windows reuse the expensive enrichment step.
const parsedEnrichmentCache = heliusGlobal.__web3rpgParsedEnrichmentCache
  ??= new Map<string, ParsedEnrichmentCacheEntry>();

function parsedCacheKey(address: string, signature: string) {
  return `${address}:${signature}`;
}

function readParsedEnrichment(address: string, signature: string) {
  const key = parsedCacheKey(address, signature);
  const cached = parsedEnrichmentCache.get(key);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    parsedEnrichmentCache.delete(key);
    return undefined;
  }
  // Entries created before transfer provenance did not retain counterparties.
  if (cached.enrichment.type === "TRANSFER" && !cached.enrichment.tokenTransfers) {
    parsedEnrichmentCache.delete(key);
    return undefined;
  }
  return cached.enrichment;
}

function writeParsedEnrichment(address: string, signature: string, enrichment: HeliusParsedEnrichment) {
  if (parsedEnrichmentCache.size >= PARSED_ENRICHMENT_CACHE_MAX_ENTRIES) {
    const oldest = parsedEnrichmentCache.keys().next().value as string | undefined;
    if (oldest) parsedEnrichmentCache.delete(oldest);
  }
  parsedEnrichmentCache.set(parsedCacheKey(address, signature), {
    enrichment,
    expiresAt: Date.now() + PARSED_ENRICHMENT_CACHE_TTL_MS,
  });
}

function recordRequestIdentity(method: string, url: URL, body?: string) {
  if (!telemetryEnabled) return;
  // Content hash (not the content) so identical requests are detectable
  // without ever logging signatures or keys; query params are included
  // EXCEPT api-key so paginated requests stay distinguishable.
  let hash = 0;
  if (body) {
    for (let index = 0; index < body.length; index += 1) {
      hash = (Math.imul(31, hash) + body.charCodeAt(index)) | 0;
    }
  }
  const safeQuery = [...url.searchParams.entries()]
    .filter(([key]) => key !== "api-key")
    .map(([key, value]) => `${key}=${value}`)
    .sort()
    .join("&");
  requestIdentities.push(`${method} ${url.pathname}${safeQuery ? `?${safeQuery}` : ""}${body ? `#${hash.toString(36)}` : ""}`);
}

export const __heliusTestHooks = {
  enableRequestTelemetry() { telemetryEnabled = true; },
  resetRequestTelemetry() { requestIdentities.length = 0; },
  resetParsedEnrichmentCache() { parsedEnrichmentCache.clear(); },
  getRequestTelemetry: () => [...requestIdentities],
  getDuplicateRequestIdentities(): string[] {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const identity of requestIdentities) {
      if (seen.has(identity)) duplicates.add(identity);
      seen.add(identity);
    }
    return [...duplicates];
  },
};

/**
 * Mirrors the general Persona history minimum (lib/persona personaScoring).
 * Kept as a literal so the fetch layer never imports scoring code.
 */
const LOW_ACTIVITY_BALANCE_SKIP_THRESHOLD = 10;

function countQualifyingSwaps(transactions: HeliusHistoryTransaction[]): number {
  // Holdings only contribute display symbols during normalization. The
  // qualifying-swap gate depends on transaction type, netted directions and
  // quote-asset mints, so it can be evaluated exactly before balances load.
  const normalized = normalizeTransactions(transactions, []);
  return reconstructPositions(normalized).qualifyingSwapCount;
}

export class HeliusError extends Error {
  constructor(
    public readonly kind: "RATE_LIMITED" | "PROVIDER_ERROR",
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "HeliusError";
  }
}

async function heliusRequest<T>(
  path: string,
  searchParams: URLSearchParams,
  init?: RequestInit,
  apiKeyInQuery = false,
): Promise<T> {
  const apiKey = process.env.HELIUS_API_KEY;
  if (!apiKey) {
    throw new HeliusError("PROVIDER_ERROR", "HELIUS_API_KEY is not configured on the server.");
  }

  const url = new URL(path, HELIUS_API_ORIGIN);
  if (apiKeyInQuery) searchParams.set("api-key", apiKey);
  url.search = searchParams.toString();

  let response: Response | undefined;
  for (let attempt = 0; attempt <= MAX_RATE_LIMIT_RETRIES; attempt += 1) {
    try {
      recordRequestIdentity(init?.method ?? "GET", url, typeof init?.body === "string" ? init.body : undefined);
      response = await fetch(url, {
        ...init,
        headers: {
          ...(!apiKeyInQuery ? { "X-Api-Key": apiKey } : {}),
          ...init?.headers,
        },
        cache: "no-store",
        signal: init?.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)])
          : AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      });
    } catch {
      if (init?.signal?.aborted) throw new HeliusError("PROVIDER_ERROR", "History fetch was cancelled.");
      if (init?.method !== "POST" && attempt < MAX_RATE_LIMIT_RETRIES) {
        await delay(500 * (2 ** attempt) + Math.floor(Math.random() * 250));
        continue;
      }
      throw new HeliusError("PROVIDER_ERROR", "Unable to reach the Helius API.");
    }

    if (response.status !== 429) {
      if (init?.method !== "POST" && [500, 502, 503, 504].includes(response.status)
        && attempt < MAX_RATE_LIMIT_RETRIES) {
        await response.body?.cancel().catch(() => {});
        await delay(500 * (2 ** attempt) + Math.floor(Math.random() * 250));
        continue;
      }
      break;
    }
    if (attempt === MAX_RATE_LIMIT_RETRIES) {
      throw new HeliusError("RATE_LIMITED", "Helius rate limit exceeded after retries.", 429);
    }

    const retryAfter = response.headers.get("retry-after");
    const retryAfterSeconds = retryAfter && !/^\d+(\.\d+)?$/.test(retryAfter)
      ? (Date.parse(retryAfter) - Date.now()) / 1000 : Number(retryAfter);
    await response.body?.cancel().catch(() => {});
    const backoffMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
      ? Math.min(retryAfterSeconds * 1000, 5000)
      : Math.min(500 * (2 ** attempt), 5000);
    // Jitter avoids synchronized retry bursts when several concurrent
    // requests hit the rate limit together.
    await delay(backoffMs + Math.floor(Math.random() * 250));
  }

  if (!response) {
    throw new HeliusError("PROVIDER_ERROR", "Helius did not return a response.");
  }

  if (!response.ok) {
    throw new HeliusError(
      "PROVIDER_ERROR",
      `Helius request failed with status ${response.status}.`,
      response.status,
    );
  }

  try {
    return (await response.json()) as T;
  } catch {
    throw new HeliusError("PROVIDER_ERROR", "Helius returned an invalid JSON response.");
  }
}

function heliusGet<T>(path: string, searchParams: URLSearchParams, signal?: AbortSignal): Promise<T> {
  return heliusRequest<T>(path, searchParams, signal ? { signal } : undefined);
}

function decimalAmount(value: string | number | undefined, decimals: number): number | undefined {
  if ((typeof value !== "string" && typeof value !== "number") || !Number.isFinite(decimals)) {
    return undefined;
  }
  const amount = Number(value) / (10 ** decimals);
  return Number.isFinite(amount) ? amount : undefined;
}

function parsedSwapBalanceChanges(
  transaction: HeliusParsedTransaction,
  address: string,
): HeliusBalanceChange[] | undefined {
  if (transaction.type !== "SWAP" || !transaction.events?.swap) return undefined;
  const swap = transaction.events.swap;
  const changes: HeliusBalanceChange[] = [];

  if (swap.nativeInput?.account === address) {
    const amount = decimalAmount(swap.nativeInput.amount, 9);
    if (amount !== undefined) changes.push({ mint: "SOL", amount: -amount, decimals: 9 });
  }
  if (swap.nativeOutput?.account === address) {
    const amount = decimalAmount(swap.nativeOutput.amount, 9);
    if (amount !== undefined) changes.push({ mint: "SOL", amount, decimals: 9 });
  }

  for (const [tokens, direction] of [
    [swap.tokenInputs ?? [], -1],
    [swap.tokenOutputs ?? [], 1],
  ] as const) {
    for (const token of tokens) {
      if (token.userAccount !== address || !token.mint || !token.rawTokenAmount) continue;
      const decimals = token.rawTokenAmount.decimals;
      if (!Number.isFinite(decimals)) continue;
      const amount = decimalAmount(token.rawTokenAmount.tokenAmount, decimals as number);
      if (amount !== undefined) {
        changes.push({ mint: token.mint, amount: amount * direction, decimals });
      }
    }
  }

  return changes.length > 0 ? changes : undefined;
}

/**
 * Parsed-transaction batch concurrency. Signatures are known before batching,
 * so batches are independent; 3 keeps 429 pressure low on the shared plan
 * (selected in Phase 8B experiments; override with HELIUS_PARSED_CONCURRENCY).
 */
const PARSED_BATCH_CONCURRENCY = (() => {
  const configured = Number(process.env.HELIUS_PARSED_CONCURRENCY);
  return Number.isFinite(configured) && configured >= 1 && configured <= 8
    ? Math.trunc(configured)
    : 3;
})();

async function fetchParsedTransactionEnrichments(
  transactions: HeliusHistoryTransaction[],
  address: string,
  signal?: AbortSignal,
): Promise<Map<string, HeliusParsedEnrichment>> {
  const enrichments = new Map<string, HeliusParsedEnrichment>();
  const originalBySignature = new Map(
    transactions.map((transaction) => [transaction.signature, transaction]),
  );
  const signatures = transactions
    .filter((transaction) => !transaction.type || transaction.type === "TRANSFER" || (
      transaction.balanceChanges?.some((change) => change.mint === WSOL_MINT)
      && transaction.balanceChanges.some((change) => change.mint === "SOL")
    ))
    .map((transaction) => transaction.signature)
    .filter(Boolean);

  const uncachedSignatures: string[] = [];
  for (const signature of signatures) {
    const cached = readParsedEnrichment(address, signature);
    if (cached) enrichments.set(signature, cached);
    else uncachedSignatures.push(signature);
  }

  const batches: string[][] = [];
  for (let index = 0; index < uncachedSignatures.length; index += PAGE_SIZE) {
    batches.push(uncachedSignatures.slice(index, index + PAGE_SIZE));
  }

  // Bounded concurrency; results merge into a signature-keyed map, so output
  // is identical to the previous serial implementation regardless of the
  // order batches resolve in. Error semantics are unchanged: an exhausted
  // rate limit aborts enrichment, any other enrichment failure keeps whatever
  // was gathered and lets the analysis continue on history data alone.
  let enrichmentAborted = false;
  await mapWithConcurrency(batches, PARSED_BATCH_CONCURRENCY, async (batch) => {
    if (signal?.aborted) throw new HeliusError("PROVIDER_ERROR", "History fetch was cancelled.");
    if (enrichmentAborted) return;
    let parsed: HeliusParsedTransaction[];
    try {
      parsed = await heliusRequest<HeliusParsedTransaction[]>(
        HELIUS_PARSED_TRANSACTIONS_ENDPOINT,
        new URLSearchParams(),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ transactions: batch }),
          signal,
        },
        true,
      );
    } catch (error) {
      if (signal?.aborted) throw new HeliusError("PROVIDER_ERROR", "History fetch was cancelled.");
      // Transaction classification is an enrichment. A deprecated/plan-limited
      // parser must not turn valid balance history into invented classifications.
      if (error instanceof HeliusError && error.kind === "RATE_LIMITED") throw error;
      enrichmentAborted = true;
      return;
    }
    if (!Array.isArray(parsed)) {
      enrichmentAborted = true;
      return;
    }
    for (const transaction of parsed) {
      if (transaction.signature) {
        const parsedBalanceChanges = parsedSwapBalanceChanges(transaction, address);
        const original = originalBySignature.get(transaction.signature);
        const swap = transaction.events?.swap;
        const nativeSwapInputSol = swap?.nativeInput?.account === address
          ? decimalAmount(swap.nativeInput.amount, 9)
          : undefined;
        const nativeSwapOutputSol = swap?.nativeOutput?.account === address
          ? decimalAmount(swap.nativeOutput.amount, 9)
          : undefined;
        const normalizationInputChanges = original?.type
          ? original.balanceChanges ?? []
          : parsedBalanceChanges ?? original?.balanceChanges ?? [];
        const normalizedFlows = normalizeSolWsolEconomicFlows({
          wallet: address,
          balanceChanges: normalizationInputChanges,
          nativeTransfers: transaction.nativeTransfers,
          tokenTransfers: transaction.tokenTransfers,
          nativeSwapInputSol,
          nativeSwapOutputSol,
          feeLamports: transaction.fee ?? original?.fee,
        });
        const balanceChanges = normalizedFlows.balanceChanges.length > 0
          ? normalizedFlows.balanceChanges
          : parsedBalanceChanges;
        const programIds = Array.from(new Set(
          (transaction.instructions ?? [])
            .map((instruction) => instruction.programId)
            .filter((programId): programId is string => Boolean(programId)),
        ));
        const enrichment: HeliusParsedEnrichment = {
          ...(transaction.type ? { type: transaction.type } : {}),
          ...(balanceChanges ? { balanceChanges } : {}),
          ...(transaction.source ? { source: transaction.source } : {}),
          ...(programIds.length > 0 ? { programIds } : {}),
          ...(normalizedFlows.normalization
            ? { solWsolNormalization: normalizedFlows.normalization }
            : {}),
          ...(transaction.type === "TRANSFER" || original?.type === "TRANSFER" ||
            (!transaction.type && (transaction.tokenTransfers?.length ?? 0) > 0) ? {
            tokenTransfers: transaction.tokenTransfers ?? [],
            transferInstructions: transaction.instructions ?? [],
            ...(transaction.preTokenBalances ? { preTokenBalances: transaction.preTokenBalances } : {}),
            ...(transaction.postTokenBalances ? { postTokenBalances: transaction.postTokenBalances } : {}),
          } : {}),
        };
        enrichments.set(transaction.signature, enrichment);
        writeParsedEnrichment(address, transaction.signature, enrichment);
      }
    }
  });
  return enrichments;
}

async function fetchAllBalances(address: string, signal?: AbortSignal): Promise<HeliusBalance[]> {
  const balances: HeliusBalance[] = [];

  for (let page = 1; page <= MAX_BALANCE_PAGES; page += 1) {
    if (signal?.aborted) throw new HeliusError("PROVIDER_ERROR", "History fetch was cancelled.");
    const result = await heliusGet<HeliusBalancesPage>(
      `/v1/wallet/${encodeURIComponent(address)}/balances`,
      new URLSearchParams({
        page: String(page),
        limit: String(PAGE_SIZE),
        showZeroBalance: "false",
        showNative: "true",
        showNfts: "false",
      }),
      signal,
    );

    if (!Array.isArray(result.balances)) {
      throw new HeliusError("PROVIDER_ERROR", "Helius balances response is missing balances.");
    }

    balances.push(...result.balances);
    if (!result.pagination?.hasMore) return balances;
  }

  throw new HeliusError("PROVIDER_ERROR", "Wallet holdings exceeded the supported pagination guard.");
}

function historyBound(name: string, end = false): number | null {
  const value = process.env[name]?.trim();
  if (!value) return null;
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(date.valueOf())
    || date.toISOString().slice(0, 10) !== value) {
    throw new HeliusError("PROVIDER_ERROR", `${name} must be a valid UTC date (YYYY-MM-DD).`);
  }
  return date.valueOf() / 1000 + (end ? 86_399 : 0);
}

function historyLimit(value: number, fallback: number, hardLimit: number) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, hardLimit) : fallback;
}

export async function fetchTransactionHistory(
  address: string, requestedMax?: number, options: { signal?: AbortSignal } = {},
): Promise<Pick<HeliusWalletData, "transactions" | "historyComplete" | "historyLimit" | "historyPagination">> {
  const maxTransactions = historyLimit(requestedMax ?? Number(process.env.ANALYSIS_HISTORY_MAX_TRANSACTIONS),
    MAX_TRANSACTIONS, HARD_TRANSACTION_LIMIT);
  const maxPages = historyLimit(Number(process.env.ANALYSIS_HISTORY_MAX_PAGES), DEFAULT_HISTORY_PAGES, HARD_PAGE_LIMIT);
  const start = historyBound("ANALYSIS_HISTORY_START_DATE");
  const end = historyBound("ANALYSIS_HISTORY_END_DATE", true);
  if (start !== null && end !== null && start > end) {
    throw new HeliusError("PROVIDER_ERROR", "Wallet history start date is after the end date.");
  }
  const saved = await readHistoryCheckpoint(address, start, end);
  const transactions: HeliusHistoryTransaction[] = saved ? [...saved.transactions] : [];
  const signatures = new Set(transactions.map(item => item.signature));
  const cursors = new Set(saved?.seenCursors ?? []);
  let totalTransactionsFetched = saved?.totalTransactionsFetched ?? 0;
  let totalPagesFetched = saved?.totalPagesFetched ?? 0;
  let duplicateTransactions = saved?.duplicateTransactions ?? 0;
  let failedTransactionFetches = saved?.failedTransactionFetches ?? 0;
  let missingTransactionData = saved?.missingTransactionData ?? 0;
  let oldest: number | null = saved?.oldest ?? null;
  let newest: number | null = saved?.newest ?? null;
  let before: string | undefined = saved?.nextCursor ?? undefined;
  let stop: HistoryStopReason = "MAX_PAGES";
  let paginationComplete = false;
  const pageSize = historyLimit(Number(process.env.ANALYSIS_HISTORY_PAGE_SIZE), PAGE_SIZE, PAGE_SIZE);
  let headRefreshBlocked = false;

  async function checkpoint() {
    await writeHistoryCheckpoint({
      version: 1, address, start, end, transactions: [...transactions],
      seenCursors: [...cursors], nextCursor: before ?? null,
      totalTransactionsFetched, totalPagesFetched, duplicateTransactions,
      failedTransactionFetches, missingTransactionData, oldest, newest,
    });
  }

  // A checkpoint's older cursor does not include transactions that arrived
  // after the interrupted fetch. Bridge from the live head to the saved head
  // before following the old cursor; never merge an unbridged segment.
  if (saved?.transactions.length && transactions.length < maxTransactions && totalPagesFetched < maxPages) {
    const anchor = saved.transactions[0].signature;
    const fresh: HeliusHistoryTransaction[] = [];
    const freshSignatures = new Set<string>();
    const headCursors = new Set<string>();
    let headBefore: string | undefined;
    let headPages = 0;
    let headRows = 0;
    let bridged = false;
    while (totalPagesFetched + headPages < maxPages) {
      if (options.signal?.aborted) { stop = "CANCELLED"; headRefreshBlocked = true; break; }
      const params = new URLSearchParams({ limit: String(pageSize), tokenAccounts: "balanceChanged" });
      if (headBefore) params.set("before", headBefore);
      let result: HeliusHistoryPage;
      try {
        result = await heliusGet<HeliusHistoryPage>(`/v1/wallet/${encodeURIComponent(address)}/history`, params, options.signal);
        if (!Array.isArray(result?.data)) throw new HeliusError("PROVIDER_ERROR", "Helius history response is missing transaction data.");
      } catch (error) {
        failedTransactionFetches++;
        stop = options.signal?.aborted ? "CANCELLED" : error instanceof HeliusError && error.kind === "RATE_LIMITED"
          ? "PROVIDER_RATE_LIMITED" : "PROVIDER_ERROR";
        headRefreshBlocked = true;
        break;
      }
      headPages++;
      headRows += result.data!.length;
      for (const transaction of result.data!) {
        if (transaction?.signature === anchor) { bridged = true; break; }
        if (!transaction || typeof transaction.signature !== "string" || !transaction.signature.trim()
          || typeof transaction.timestamp !== "number" || !Number.isFinite(transaction.timestamp)) {
          missingTransactionData++;
          continue;
        }
        if (freshSignatures.has(transaction.signature)) continue;
        freshSignatures.add(transaction.signature);
        if (signatures.has(transaction.signature)) continue;
        if ((start !== null && transaction.timestamp < start) || (end !== null && transaction.timestamp > end)) continue;
        fresh.push(transaction);
      }
      if (bridged) break;
      if (fresh.length + transactions.length >= maxTransactions) {
        stop = "MAX_TRANSACTIONS"; headRefreshBlocked = true; break;
      }
      if (typeof result.pagination?.hasMore !== "boolean") {
        stop = "INVALID_PAGINATION"; headRefreshBlocked = true; break;
      }
      if (!result.pagination.hasMore || result.data!.length === 0) {
        stop = "MISSING_TRANSACTION_DATA"; headRefreshBlocked = true; break;
      }
      const next = result.pagination.nextCursor;
      if (typeof next !== "string" || !next.trim() || headCursors.has(next)) {
        stop = "CURSOR_STALLED"; headRefreshBlocked = true; break;
      }
      headCursors.add(next);
      headBefore = next;
    }
    totalPagesFetched += headPages;
    totalTransactionsFetched += headRows;
    if (!headRefreshBlocked && bridged && fresh.length + transactions.length <= maxTransactions) {
      transactions.unshift(...fresh);
      for (const transaction of fresh) {
        signatures.add(transaction.signature);
        oldest = oldest === null ? transaction.timestamp : Math.min(oldest, transaction.timestamp!);
        newest = newest === null ? transaction.timestamp : Math.max(newest, transaction.timestamp!);
      }
      await checkpoint();
    } else if (!headRefreshBlocked) {
      stop = fresh.length + transactions.length > maxTransactions ? "MAX_TRANSACTIONS" : "MAX_PAGES";
      headRefreshBlocked = true;
    }
  }

  while (!headRefreshBlocked && totalPagesFetched < maxPages) {
    if (options.signal?.aborted) { stop = "CANCELLED"; break; }
    if (transactions.length >= maxTransactions) { stop = "MAX_TRANSACTIONS"; break; }
    const limit = Math.min(pageSize, maxTransactions - transactions.length);
    const params = new URLSearchParams({
      limit: String(limit),
      tokenAccounts: "balanceChanged",
    });
    if (before) params.set("before", before);

    let result: HeliusHistoryPage;
    try {
      result = await heliusGet<HeliusHistoryPage>(`/v1/wallet/${encodeURIComponent(address)}/history`, params, options.signal);
      if (!Array.isArray(result?.data)) {
        throw new HeliusError("PROVIDER_ERROR", "Helius history response is missing transaction data.");
      }
    } catch (error) {
      if (options.signal?.aborted) { stop = "CANCELLED"; break; }
      if (transactions.length === 0) throw error;
      failedTransactionFetches++;
      stop = error instanceof HeliusError && error.kind === "RATE_LIMITED"
        ? "PROVIDER_RATE_LIMITED" : "PROVIDER_ERROR";
      break;
    }
    const page = result.data!;
    totalPagesFetched++;
    totalTransactionsFetched += page.length;
    const hasMore = result.pagination?.hasMore;
    let discardedInWindow = false;
    let allBeforeWindow = start !== null && page.length > 0;
    for (const transaction of page) {
      const timestamp = transaction?.timestamp;
      const dated = typeof timestamp === "number" && Number.isFinite(timestamp);
      if (!dated || start === null || timestamp >= start) allBeforeWindow = false;
      if (!transaction || typeof transaction.signature !== "string" || !transaction.signature.trim()) {
        missingTransactionData++;
        continue;
      }
      if (signatures.has(transaction.signature)) {
        duplicateTransactions++;
        continue;
      }
      if (!dated) {
        missingTransactionData++;
        if (start !== null || end !== null) continue;
      } else if ((start !== null && timestamp < start) || (end !== null && timestamp > end)) continue;
      if (transactions.length >= maxTransactions) {
        discardedInWindow = true;
        continue;
      }
      signatures.add(transaction.signature);
      transactions.push(transaction);
      if (dated) {
        oldest = oldest === null ? timestamp : Math.min(oldest, timestamp);
        newest = newest === null ? timestamp : Math.max(newest, timestamp);
      }
    }

    if (typeof hasMore !== "boolean") {
      stop = "INVALID_PAGINATION";
      break;
    }
    if (page.length === 0 && (hasMore || before !== undefined)) {
      stop = "EMPTY_PAGE";
      break;
    }
    if (discardedInWindow) {
      stop = "MAX_TRANSACTIONS";
      break;
    }
    if (!hasMore || allBeforeWindow) {
      paginationComplete = missingTransactionData === 0;
      stop = paginationComplete ? (!hasMore ? "PROVIDER_EXHAUSTED" : "WINDOW_START_REACHED") : "MISSING_TRANSACTION_DATA";
      break;
    }
    if (transactions.length >= maxTransactions) {
      stop = "MAX_TRANSACTIONS";
      if (!discardedInWindow && typeof result.pagination?.nextCursor === "string") {
        before = result.pagination.nextCursor;
      }
      break;
    }
    const next = result.pagination?.nextCursor;
    if (typeof next !== "string" || !next.trim() || cursors.has(next)) {
      stop = "CURSOR_STALLED";
      break;
    }
    cursors.add(next);
    before = next;
    await checkpoint();
  }

  if (paginationComplete) await clearHistoryCheckpoint(address, start, end);
  else await checkpoint();
  const sorted = [...transactions].sort((a, b) => (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity)
    || (a.slot ?? Infinity) - (b.slot ?? Infinity) || a.signature.localeCompare(b.signature));
  // A larger saved checkpoint can serve a smaller audit window, but never let
  // its retained row count silently override the caller's requested cap.
  const selected = sorted.length > maxTransactions ? sorted.slice(-maxTransactions) : sorted;
  const selectedFromLargerCheckpoint = selected.length < sorted.length;
  if (selectedFromLargerCheckpoint) stop = "MAX_TRANSACTIONS";
  const datedSelected = selected.flatMap(item => typeof item.timestamp === "number" && Number.isFinite(item.timestamp)
    ? [item.timestamp] : []);
  return {
    transactions: selected,
    historyLimit: maxTransactions,
    historyComplete: !selectedFromLargerCheckpoint && paginationComplete && stop === "PROVIDER_EXHAUSTED" && start === null && end === null,
    historyPagination: {
      totalSignaturesAvailable: stop === "PROVIDER_EXHAUSTED" ? signatures.size : null,
      totalTransactionsFetched, totalPagesFetched, paginationComplete, paginationStopReason: stop,
      oldestTransactionTimestamp: datedSelected.length ? Math.min(...datedSelected) : oldest,
      newestTransactionTimestamp: datedSelected.length ? Math.max(...datedSelected) : newest,
      duplicateTransactions,
      failedTransactionFetches, historyWindowStart: start, historyWindowEnd: end, missingTransactionData,
      nextCursor: paginationComplete || selectedFromLargerCheckpoint ? null : before ?? null,
      isTruncated: stop === "MAX_TRANSACTIONS" || stop === "MAX_PAGES",
      hasGaps: paginationComplete ? false : missingTransactionData > 0 || failedTransactionFetches > 0
        || ["EMPTY_PAGE", "INVALID_PAGINATION", "CURSOR_STALLED", "MISSING_TRANSACTION_DATA"].includes(stop) ? true : null,
      fetchStatus: stop === "CANCELLED" ? "cancelled" : paginationComplete ? "complete" : "partial",
    },
  };
}

export async function fetchHeliusWalletData(
  address: string,
  maxTransactions?: number,
  options: { signal?: AbortSignal } = {},
): Promise<HeliusWalletData> {
  const history = await fetchTransactionHistory(address, maxTransactions, options);
  if (options.signal?.aborted) throw new HeliusError("PROVIDER_ERROR", "History fetch was cancelled.");

  // Most active wallets are already unambiguously above the threshold in the
  // history response. Keep their balance load concurrent with parsed
  // enrichment; only defer balances when enrichment could still prove the
  // wallet is low-activity and make that request unnecessary.
  const preliminaryQualifyingSwaps = countQualifyingSwaps(history.transactions);
  let balances: HeliusBalance[] | undefined;
  let parsedEnrichments: Map<string, HeliusParsedEnrichment>;
  if (preliminaryQualifyingSwaps >= LOW_ACTIVITY_BALANCE_SKIP_THRESHOLD) {
    [parsedEnrichments, balances] = await Promise.all([
      fetchParsedTransactionEnrichments(history.transactions, address, options.signal),
      fetchAllBalances(address, options.signal),
    ]);
  } else {
    parsedEnrichments = await fetchParsedTransactionEnrichments(history.transactions, address, options.signal);
  }
  const transactions = history.transactions.map((transaction) => {
    const enrichment = parsedEnrichments.get(transaction.signature);
    // Enhanced parsing classifies the whole transaction. Only call it this
    // wallet's SWAP when the provider's parsed swap event explicitly includes
    // the analyzed address as an input/output participant.
    const enrichedType = enrichment?.type === "SWAP" && !enrichment.balanceChanges
      ? undefined
      : enrichment?.type;
    return {
      ...transaction,
      type: transaction.type ?? enrichedType,
      balanceChanges: enrichment?.balanceChanges ?? transaction.balanceChanges,
      source: enrichment?.source ?? transaction.source,
      programIds: enrichment?.programIds ?? transaction.programIds,
      solWsolNormalization: enrichment?.solWsolNormalization ?? transaction.solWsolNormalization,
      tokenTransfers: enrichment?.tokenTransfers ?? transaction.tokenTransfers,
      transferInstructions: enrichment?.transferInstructions ?? transaction.transferInstructions,
      preTokenBalances: enrichment?.preTokenBalances ?? transaction.preTokenBalances,
      postTokenBalances: enrichment?.postTokenBalances ?? transaction.postTokenBalances,
    };
  });

  // Conditional enrichment (full window already classified here): with fewer
  // qualifying swaps than the general history minimum, no Persona can become
  // eligible and the Diogenes card needs only the swap count — current
  // balances cannot change any outcome, so the (heavily paginated) balance
  // request is skipped.
  const qualifyingSwapCount = countQualifyingSwaps(transactions);
  if (options.signal?.aborted) throw new HeliusError("PROVIDER_ERROR", "History fetch was cancelled.");
  if (qualifyingSwapCount < LOW_ACTIVITY_BALANCE_SKIP_THRESHOLD) {
    return {
      ...history,
      balances: [],
      transactions,
      balancesSkippedForLowActivity: true,
    };
  }
  return {
    ...history,
    balances: balances ?? await fetchAllBalances(address, options.signal),
    transactions,
  };
}
