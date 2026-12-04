import Decimal from "decimal.js";
import type { NormalizedTransaction } from "./types";
import type { TradingEvent } from "./normalizeTradingEvents";

export type TransferEvent = {
  signature: string;
  timestamp: number;
  slot: number | null;
  tokenAddress: string;
  sourceTokenAccount: string | null;
  destinationTokenAccount: string | null;
  sourceOwner: string | null;
  destinationOwner: string | null;
  amount: string;
  transferType: "internal" | "external_in" | "external_out" | "unknown";
  confidence: "high" | "medium" | "low";
  /** Array position is retained, but v0 does not prove execution order. */
  parsedTransferIndex: number;
  instructionOrderVerified: false;
  innerInstructionCount: number;
  balanceChangeMatched: boolean;
};

export type InventoryProvenance = {
  tokenAddress: string;
  sourceType: "swap_buy" | "internal_transfer" | "external_transfer" | "airdrop" | "unknown";
  sourceWallet: string | null;
  sourceSignature: string | null;
  amount: string;
  costBasisUsd: string | null;
  costStatus: "verified" | "unknown" | "partial";
};

export type OpeningInventory = {
  tokenAddress: string;
  amount: string | null;
  costBasisUsd: string | null;
  status: "verified_zero" | "verified" | "unknown" | "partial";
  earliestEvidenceTimestamp: number | null;
  earliestBuyTimestamp: number | null;
  earliestTransferInTimestamp: number | null;
  earliestSellTimestamp: number | null;
  unexplainedSoldAmount: string | null;
  reason: string | null;
};

const validText = (value: unknown): string | null => typeof value === "string" && value.length > 0 ? value : null;
const validAmount = (value: unknown): Decimal | null => {
  if (typeof value !== "number" && typeof value !== "string") return null;
  try { const amount = new Decimal(value); return amount.isFinite() && amount.gt(0) ? amount : null; }
  catch { return null; }
};

function innerCount(instructions: NormalizedTransaction["transferInstructions"]): number {
  return (instructions ?? []).reduce((count, instruction) => count + (instruction.innerInstructions?.length ?? 0), 0);
}

/** Preserve physical transfer counterparty without inferring owner from token-account address. */
export function normalizeTransferEvents(
  transactions: NormalizedTransaction[], walletAddress: string,
  verifiedControlledOwners: ReadonlySet<string> = new Set(),
): TransferEvent[] {
  const result: TransferEvent[] = [];
  const seen = new Set<string>();
  for (const transaction of transactions) {
    if (!Number.isFinite(transaction.timestamp) || transaction.timestamp <= 0 || !transaction.signature) continue;
    const transfers = transaction.tokenTransfers ?? [];
    const walletMovements = transfers.flatMap((transfer, index) => {
      const amount = validAmount(transfer.tokenAmount);
      if (!amount || !validText(transfer.mint)) return [];
      const from = transfer.fromUserAccount === walletAddress;
      const to = transfer.toUserAccount === walletAddress;
      if (!from && !to) return [];
      return [{ transfer, index, amount, from, to }];
    });
    const netByMint = new Map<string, Decimal>();
    for (const change of transaction.tokenChanges) {
      netByMint.set(change.mint, (netByMint.get(change.mint) ?? new Decimal(0)).plus(
        new Decimal(change.amount).times(change.direction === "IN" ? 1 : -1)));
    }
    const parsedByMint = new Map<string, Decimal>();
    for (const movement of walletMovements) {
      const mint = movement.transfer.mint!;
      parsedByMint.set(mint, (parsedByMint.get(mint) ?? new Decimal(0)).plus(
        movement.amount.times(Number(movement.to) - Number(movement.from))));
    }
    for (const movement of walletMovements) {
      const transfer = movement.transfer;
      const tokenAddress = transfer.mint!;
      const id = `${transaction.signature}:${movement.index}`;
      if (seen.has(id)) continue;
      seen.add(id);
      const sourceOwner = validText(transfer.fromUserAccount);
      const destinationOwner = validText(transfer.toUserAccount);
      const balanceChangeMatched = parsedByMint.get(tokenAddress)?.eq(netByMint.get(tokenAddress) ?? 0) ?? false;
      const accountEvidence = validText(transfer.fromTokenAccount) && validText(transfer.toTokenAccount);
      const sourceControlled = sourceOwner === walletAddress || sourceOwner !== null && verifiedControlledOwners.has(sourceOwner);
      const destinationControlled = destinationOwner === walletAddress || destinationOwner !== null && verifiedControlledOwners.has(destinationOwner);
      const transferType: TransferEvent["transferType"] = !balanceChangeMatched || !accountEvidence || !sourceOwner || !destinationOwner ? "unknown"
        : sourceControlled && destinationControlled ? "internal"
          : movement.to && !sourceControlled ? "external_in"
            : movement.from && !destinationControlled ? "external_out" : "unknown";
      result.push({
        signature: transaction.signature, timestamp: transaction.timestamp, slot: transaction.slot ?? null,
        tokenAddress, sourceTokenAccount: validText(transfer.fromTokenAccount),
        destinationTokenAccount: validText(transfer.toTokenAccount), sourceOwner, destinationOwner,
        amount: movement.amount.toString(), transferType,
        confidence: transferType === "unknown" ? "low" : "high",
        parsedTransferIndex: movement.index, instructionOrderVerified: false,
        innerInstructionCount: innerCount(transaction.transferInstructions), balanceChangeMatched,
      });
    }
  }
  return result;
}

/** A known sender is a counterparty, not proof that its acquisition cost is known. */
export function buildInventoryProvenance(events: TradingEvent[], transfers: TransferEvent[]): InventoryProvenance[] {
  const byLeg = new Map<string, TransferEvent[]>();
  for (const transfer of transfers) {
    const direction = transfer.transferType === "external_in" || transfer.transferType === "internal"
      && transfer.destinationOwner !== transfer.sourceOwner ? "IN"
      : transfer.transferType === "external_out" ? "OUT" : null;
    if (!direction) continue;
    const key = `${transfer.signature}:${transfer.tokenAddress}:${direction}`;
    byLeg.set(key, [...(byLeg.get(key) ?? []), transfer]);
  }
  return events.flatMap((event): InventoryProvenance[] => {
    if (event.action === "BUY") return [{
      tokenAddress: event.mint, sourceType: "swap_buy" as const, sourceWallet: null,
      sourceSignature: event.signature, amount: event.amount, costBasisUsd: event.usdValue,
      costStatus: event.usdValue === null ? "unknown" as const : "verified" as const,
    }];
    if (event.action !== "TRANSFER_IN" && !(event.action === "UNKNOWN_FLOW"
      && event.raw.tokenChanges.some(change => change.mint === event.mint && change.direction === "IN"))) return [];
    const candidates = byLeg.get(`${event.signature}:${event.mint}:IN`) ?? [];
    const amount = candidates.reduce((total, item) => total.plus(item.amount), new Decimal(0));
    const oneSource = candidates.length === 1 && amount.eq(event.amount) ? candidates[0] : null;
    return [{
      tokenAddress: event.mint,
      sourceType: oneSource?.transferType === "internal" ? "internal_transfer" as const
        : oneSource ? "external_transfer" as const : "unknown" as const,
      sourceWallet: oneSource?.sourceOwner ?? null,
      sourceSignature: event.signature,
      amount: event.amount, costBasisUsd: null,
      costStatus: oneSource ? "unknown" as const : "partial" as const,
    }];
  });
}

/** Complete source exhaustion is needed to claim zero opening inventory. */
export function buildOpeningInventory(events: TradingEvent[], historyComplete: boolean): OpeningInventory[] {
  const byMint = new Map<string, TradingEvent[]>();
  for (const event of events) byMint.set(event.mint, [...(byMint.get(event.mint) ?? []), event]);
  return [...byMint].map(([tokenAddress, tokenEvents]) => {
    const sorted = [...tokenEvents].sort((a, b) => a.timestamp - b.timestamp
      || (a.raw.slot ?? Infinity) - (b.raw.slot ?? Infinity) || a.signature.localeCompare(b.signature));
    const first = sorted[0];
    const firstOf = (action: TradingEvent["action"]) => sorted.find(event => event.action === action)?.timestamp ?? null;
    let inventory = new Decimal(0);
    let unexplained = new Decimal(0);
    for (const event of sorted) {
      const amount = new Decimal(event.amount);
      const inbound = event.action === "BUY" || event.action === "TRANSFER_IN"
        || event.action === "UNKNOWN_FLOW" && event.raw.tokenChanges.some(change => change.mint === tokenAddress && change.direction === "IN");
      if (inbound) inventory = inventory.plus(amount);
      else if (amount.gt(inventory)) { unexplained = unexplained.plus(amount.minus(inventory)); inventory = new Decimal(0); }
      else inventory = inventory.minus(amount);
    }
    const verifiedZero = historyComplete && unexplained.isZero();
    return {
      tokenAddress, amount: verifiedZero ? "0" : null, costBasisUsd: null,
      status: verifiedZero ? "verified_zero" as const : "unknown" as const,
      earliestEvidenceTimestamp: first?.timestamp ?? null,
      earliestBuyTimestamp: firstOf("BUY"), earliestTransferInTimestamp: firstOf("TRANSFER_IN"),
      earliestSellTimestamp: firstOf("SELL"),
      unexplainedSoldAmount: unexplained.gt(0) ? unexplained.toString() : null,
      reason: verifiedZero ? null : !historyComplete
        ? "历史尚未证实从该币种首次出现前连续覆盖；窗口起点库存和成本未知。"
        : "完整历史中仍有无法由已识别流入解释的卖出数量。",
    };
  }).sort((a, b) => a.tokenAddress.localeCompare(b.tokenAddress));
}
