import "server-only";

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { HeliusHistoryTransaction } from "./helius";

/** A fetched page is committed before the next cursor is requested. */
export type HistoryCheckpoint = {
  version: 1;
  address: string;
  start: number | null;
  end: number | null;
  transactions: HeliusHistoryTransaction[];
  seenCursors: string[];
  nextCursor: string | null;
  totalTransactionsFetched: number;
  totalPagesFetched: number;
  duplicateTransactions: number;
  failedTransactionFetches: number;
  missingTransactionData: number;
  oldest: number | null;
  newest: number | null;
};

const memory = new Map<string, HistoryCheckpoint>();

function key(address: string, start: number | null, end: number | null) {
  return createHash("sha256").update(JSON.stringify([address, start, end])).digest("hex");
}

function pathFor(id: string) {
  const root = process.env.ANALYSIS_HISTORY_CHECKPOINT_DIR?.trim();
  return root ? join(root, `${id}.json`) : null;
}

export async function readHistoryCheckpoint(address: string, start: number | null, end: number | null) {
  const id = key(address, start, end);
  const path = pathFor(id);
  try {
    const state = path ? JSON.parse(await readFile(path, "utf8")) as HistoryCheckpoint : memory.get(id);
    return state?.version === 1 && state.address === address && state.start === start && state.end === end
      && Array.isArray(state.transactions) && Array.isArray(state.seenCursors) ? state : null;
  } catch { return null; }
}

export async function writeHistoryCheckpoint(state: HistoryCheckpoint) {
  const id = key(state.address, state.start, state.end);
  memory.set(id, state);
  const path = pathFor(id);
  if (!path) return;
  const root = process.env.ANALYSIS_HISTORY_CHECKPOINT_DIR!.trim();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
  await rename(temporary, path);
}

export async function clearHistoryCheckpoint(address: string, start: number | null, end: number | null) {
  const id = key(address, start, end);
  memory.delete(id);
  const path = pathFor(id);
  if (path) await rm(path, { force: true });
}

export const __historyCheckpointTestHooks = { clearMemory() { memory.clear(); } };
