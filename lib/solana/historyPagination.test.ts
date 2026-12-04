import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { HeliusError, fetchTransactionHistory } from "./helius";
import { __historyCheckpointTestHooks } from "./historyCheckpoint";
import { traceTokenHistory } from "./tokenHistory";

function provider(t: TestContext, pages: Map<string, unknown> = new Map()) {
  const settings = [
    "HELIUS_API_KEY", "ANALYSIS_HISTORY_MAX_TRANSACTIONS", "ANALYSIS_HISTORY_MAX_PAGES",
    "ANALYSIS_HISTORY_START_DATE", "ANALYSIS_HISTORY_END_DATE",
    "ANALYSIS_HISTORY_PAGE_SIZE", "ANALYSIS_HISTORY_CHECKPOINT_DIR",
  ];
  const original = settings.map(name => process.env[name]);
  t.after(() => {
    settings.forEach((name, i) => {
      if (original[i] === undefined) delete process.env[name];
      else process.env[name] = original[i];
    });
  });
  for (const name of settings) delete process.env[name];
  __historyCheckpointTestHooks.clearMemory();
  t.after(() => __historyCheckpointTestHooks.clearMemory());
  process.env.HELIUS_API_KEY = "fixture";
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    const cursor = input.searchParams.get("before") ?? "";
    calls.push(cursor);
    assert.equal(input.searchParams.get("tokenAccounts"), "balanceChanged");
    assert.ok(pages.has(cursor), `Unexpected cursor: ${cursor}`);
    const data = pages.get(cursor);
    if (typeof data === "function") return data(calls.length);
    return Response.json(data);
  });
  return calls;
}

const row = (signature: string, timestamp: number | null, slot?: number) => ({ signature, timestamp, slot });
const page = (data: unknown[], hasMore = false, nextCursor?: string) => ({ data, pagination: { hasMore, nextCursor } });
const wallet = "11111111111111111111111111111111";

test("follows provider cursors, deduplicates and sorts chronologically with slot ties", async t => {
  const calls = provider(t, new Map([
    ["", page([row("new", 30), row("z", 20, 1)], true, "opaque-next")],
    ["opaque-next", page([row("z", 20, 1), row("a", 20, 2), row("old", 10)])],
  ]));
  const result = await fetchTransactionHistory(wallet);
  assert.deepEqual(calls, ["", "opaque-next"]);
  assert.deepEqual(result.transactions.map(tx => tx.signature), ["old", "z", "a", "new"]);
  assert.equal(result.historyComplete, true);
  assert.deepEqual(result.historyPagination, {
    totalSignaturesAvailable: 4, totalTransactionsFetched: 5, totalPagesFetched: 2,
    paginationComplete: true, paginationStopReason: "PROVIDER_EXHAUSTED",
    oldestTransactionTimestamp: 10, newestTransactionTimestamp: 30, duplicateTransactions: 1,
    failedTransactionFetches: 0, historyWindowStart: null, historyWindowEnd: null, missingTransactionData: 0,
    nextCursor: null, isTruncated: false, hasGaps: false, fetchStatus: "complete",
  });
});

test("exact count cap is incomplete only if provider has more records", async t => {
  const pages = new Map([["", page([row("one", 10)], true, "older")]]);
  provider(t, pages);
  process.env.ANALYSIS_HISTORY_MAX_TRANSACTIONS = "1";
  const capped = await fetchTransactionHistory(wallet);
  assert.equal(capped.historyPagination.paginationStopReason, "MAX_TRANSACTIONS");
  assert.equal(capped.historyPagination.totalSignaturesAvailable, null);
  assert.equal(capped.historyComplete, false);
  pages.set("older", page([row("zero", 9)]));
  assert.equal((await fetchTransactionHistory(wallet, 2)).historyComplete, true);
});

test("a smaller request never inherits a larger persisted checkpoint's row count", async t => {
  const calls = provider(t, new Map([["", page([
    row("newest", 30), row("middle", 20), row("oldest", 10),
  ], true, "older")]]));
  const larger = await fetchTransactionHistory(wallet, 3);
  assert.equal(larger.transactions.length, 3);
  const smaller = await fetchTransactionHistory(wallet, 2);
  assert.deepEqual(smaller.transactions.map(tx => tx.signature), ["middle", "newest"]);
  assert.equal(smaller.historyPagination.paginationStopReason, "MAX_TRANSACTIONS");
  assert.equal(smaller.historyPagination.oldestTransactionTimestamp, 20);
  assert.equal(smaller.historyPagination.nextCursor, null);
  assert.deepEqual(calls, [""]);
});

test("page limit yields an explicit partial result", async t => {
  const calls = provider(t, new Map([["", page([row("one", 10)], true, "older")]]));
  process.env.ANALYSIS_HISTORY_MAX_PAGES = "1";
  const result = await fetchTransactionHistory(wallet);
  assert.deepEqual(calls, [""]);
  assert.equal(result.historyPagination.paginationStopReason, "MAX_PAGES");
  assert.equal(result.historyPagination.paginationComplete, false);
});

test("empty first terminal page is complete but an unexpected empty page cannot prove completeness", async t => {
  const pages = new Map([["", page([])]]);
  provider(t, pages);
  assert.equal((await fetchTransactionHistory(wallet)).historyComplete, true);
  pages.set("", page([row("one", 10)], true, "older"));
  pages.set("older", page([]));
  const result = await fetchTransactionHistory(wallet);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.historyPagination.paginationStopReason, "EMPTY_PAGE");
  assert.equal(result.historyComplete, false);
});

test("missing pagination metadata, looping cursors and undated rows stay partial", async t => {
  const pages = new Map<string, unknown>([["", { data: [row("one", 20)] }]]);
  provider(t, pages);
  assert.equal((await fetchTransactionHistory(wallet)).historyPagination.paginationStopReason, "INVALID_PAGINATION");
  pages.set("", page([row("one", 20)], true, "again"));
  pages.set("again", page([row("one", 20)], true, "again"));
  __historyCheckpointTestHooks.clearMemory();
  assert.equal((await fetchTransactionHistory(wallet)).historyPagination.paginationStopReason, "CURSOR_STALLED");
  pages.set("", page([row("one", null), row("", 10), row("two", 15)]));
  __historyCheckpointTestHooks.clearMemory();
  const result = await fetchTransactionHistory(wallet);
  assert.equal(result.historyPagination.paginationStopReason, "MISSING_TRANSACTION_DATA");
  assert.equal(result.historyPagination.missingTransactionData, 2);
  assert.equal(result.historyComplete, false);
});

test("date boundaries are inclusive UTC and completing a bounded window is not full history", async t => {
  const start = Date.parse("2026-10-01T00:00:00Z") / 1000;
  const end = start + 86_399;
  const calls = provider(t, new Map([
    ["", page([row("too-new", end + 1), row("last", end), row("first", start)], true, "older")],
    ["older", page([row("too-old", start - 1)], true, "unneeded")],
  ]));
  process.env.ANALYSIS_HISTORY_START_DATE = "2026-10-01";
  process.env.ANALYSIS_HISTORY_END_DATE = "2026-10-01";
  const result = await fetchTransactionHistory(wallet);
  assert.deepEqual(calls, ["", "older"]);
  assert.deepEqual(result.transactions.map(tx => tx.signature), ["first", "last"]);
  assert.equal(result.historyPagination.paginationStopReason, "WINDOW_START_REACHED");
  assert.equal(result.historyPagination.historyWindowStart, start);
  assert.equal(result.historyPagination.historyWindowEnd, end);
  assert.equal(result.historyPagination.paginationComplete, true);
  assert.equal(result.historyComplete, false);
});

test("exhausted rate limits retain successful pages and first-page failure remains an error", async t => {
  const limited = () => new Response(null, { status: 429, headers: { "Retry-After": "0.001" } });
  const pages = new Map<string, unknown>([["", page([row("one", 10)], true, "older")], ["older", limited]]);
  const calls = provider(t, pages);
  const result = await fetchTransactionHistory(wallet);
  assert.deepEqual(calls, ["", "older", "older", "older", "older"]);
  assert.equal(result.historyPagination.paginationStopReason, "PROVIDER_RATE_LIMITED");
  assert.equal(result.historyPagination.failedTransactionFetches, 1);
  assert.equal(result.transactions.length, 1);
  assert.equal(result.historyComplete, false);
  pages.set("", limited);
  __historyCheckpointTestHooks.clearMemory();
  await assert.rejects(fetchTransactionHistory(wallet), (error: unknown) =>
    error instanceof HeliusError && error.kind === "RATE_LIMITED");
});

test("reads more than 2000 distinct records without duplicate counting", async t => {
  const pages = new Map<string, unknown>();
  for (let index = 0; index < 21; index++) {
    const start = index * 100;
    const data = Array.from({ length: index === 20 ? 51 : 100 }, (_, offset) =>
      row(`sig-${start + offset}`, 3000 - start - offset));
    if (index === 20) data.push(row("sig-1900", 1100));
    pages.set(index === 0 ? "" : `cursor-${index}`, page(data, index < 20, `cursor-${index + 1}`));
  }
  const calls = provider(t, pages);
  const result = await fetchTransactionHistory(wallet);
  assert.equal(calls.length, 21);
  assert.equal(result.transactions.length, 2051);
  assert.equal(result.historyPagination.duplicateTransactions, 1);
  assert.equal(result.historyComplete, true);
});

test("resumes after an interrupted page using a persisted cursor", async t => {
  const directory = await mkdtemp(join(tmpdir(), "wallet-history-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pages = new Map<string, unknown>([
    ["", page([row("one", 20)], true, "older")],
    ["older", () => new Response(null, { status: 500 })],
  ]);
  const calls = provider(t, pages);
  process.env.ANALYSIS_HISTORY_CHECKPOINT_DIR = directory;
  const partial = await fetchTransactionHistory(wallet);
  assert.equal(partial.historyPagination.paginationStopReason, "PROVIDER_ERROR");
  __historyCheckpointTestHooks.clearMemory();
  pages.set("older", page([row("two", 10)]));
  const resumed = await fetchTransactionHistory(wallet);
  assert.equal(resumed.historyComplete, true);
  assert.deepEqual(resumed.transactions.map(item => item.signature), ["two", "one"]);
  assert.equal(resumed.historyPagination.totalPagesFetched, 3);
  assert.equal(calls.filter(cursor => cursor === "").length, 2);
});

test("resuming an older cursor first merges newly arrived head transactions", async t => {
  const pages = new Map<string, unknown>([
    ["", page([row("one", 20)], true, "older")],
    ["older", page([row("old", 10)])],
  ]);
  const calls = provider(t, pages);
  const first = await fetchTransactionHistory(wallet, 1);
  assert.equal(first.historyPagination.paginationStopReason, "MAX_TRANSACTIONS");
  pages.set("", page([row("new", 30), row("one", 20)], true, "older"));
  const resumed = await fetchTransactionHistory(wallet, 3);
  assert.deepEqual(resumed.transactions.map(tx => tx.signature), ["old", "one", "new"]);
  assert.equal(resumed.historyComplete, true);
  assert.deepEqual(calls, ["", "", "older"]);
});

test("an unbridged incremental head is not merged into a misleading history", async t => {
  const pages = new Map<string, unknown>([["", page([row("one", 20)], true, "older")]]);
  provider(t, pages);
  await fetchTransactionHistory(wallet, 1);
  pages.set("", page([row("new", 30)]));
  const result = await fetchTransactionHistory(wallet, 3);
  assert.deepEqual(result.transactions.map(tx => tx.signature), ["one"]);
  assert.equal(result.historyPagination.paginationStopReason, "MISSING_TRANSACTION_DATA");
  assert.equal(result.historyPagination.hasGaps, true);
});

test("user cancellation preserves fetched pages and records cancelled status", async t => {
  const controller = new AbortController();
  provider(t, new Map([["", () => {
    controller.abort();
    return Response.json(page([row("one", 10)], true, "older"));
  }]]));
  const result = await fetchTransactionHistory(wallet, undefined, { signal: controller.signal });
  assert.equal(result.transactions.length, 1);
  assert.equal(result.historyPagination.fetchStatus, "cancelled");
  assert.equal(result.historyPagination.paginationStopReason, "CANCELLED");
  assert.equal(result.historyComplete, false);
});

test("token trace distinguishes provider exhaustion from a configured cap", async t => {
  provider(t, new Map([
    ["", page([{ ...row("new", 20), balanceChanges: [{ mint: "OTHER", amount: 1 }] }], true, "older")],
    ["older", page([{ ...row("old", 10), balanceChanges: [{ mint: "TARGET", amount: 5 }] }])],
  ]));
  const partial = await traceTokenHistory(wallet, "TARGET", { maxWalletTransactions: 1 });
  assert.equal(partial.termination, "truncated");
  assert.equal(partial.transactions.length, 0);
  const complete = await traceTokenHistory(wallet, "TARGET", { maxWalletTransactions: 3 });
  assert.equal(complete.termination, "source_exhausted");
  assert.deepEqual(complete.transactions.map(item => item.signature), ["old"]);
  assert.equal(complete.oldestTokenTimestamp, 10);
});
