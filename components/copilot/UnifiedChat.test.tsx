import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { InlineAgentChat, AgentChat } from "./AgentChat";
import { KnowledgeSources, PersistentWalletChat } from "./PersistentWalletChat";
import { WalletReportPanel } from "./WalletReportPanel";
import { buildTradingProfiles } from "@/lib/analysis/tradingProfile";
import { reconstructPositions } from "@/lib/analysis/reconstructPositions";
import type { PersonaResult } from "@/lib/persona/personaResult";
import type { NormalizedTransaction } from "@/lib/analysis/types";

const wallet = "11111111111111111111111111111111";
const persona: PersonaResult = {
  kind: "NORMAL_PERSONA", id: "caesar", personaId: "caesar", name: "CAESAR", subtitle: "TEST",
  artwork: "/personas/caesar.png", match: 80, rarity: "EPIC", confidence: 80,
  metrics: [], quote: [], evidence: [{ label: "交易依据", value: "已观察" }],
  story: ["独立故事证据"],
};

test("embedded and standalone chat entry points render the same persistent chat panel", () => {
  const inline = renderToStaticMarkup(<InlineAgentChat wallet={wallet} persona={persona} />);
  const embedded = renderToStaticMarkup(<PersistentWalletChat wallet={wallet} persona={persona} embedded />);
  const legacyExport = renderToStaticMarkup(<AgentChat wallet={wallet} persona={persona} embedded />);
  assert.equal(inline, embedded);
  assert.equal(legacyExport, embedded);
  for (const html of [inline, renderToStaticMarkup(<PersistentWalletChat wallet={wallet} persona={persona} />)]) {
    assert.match(html, /历史对话/);
    assert.match(html, /正在恢复对话/);
    assert.match(html, /新对话/);
  }
});

test("verified knowledge sources render separately from the answer", () => {
  const html = renderToStaticMarkup(<KnowledgeSources sources={[{
    content: "FIFO rule", source: "lib/analysis/fifoCostLedger.ts", section: "FIFO Cost Basis",
    category: "trading_methodology", document_id: "trading-methodology", chunk_id: "ck_verified", score: 0.61,
  }]} />);
  assert.match(html, /检索到的知识来源/);
  assert.match(html, /FIFO Cost Basis/);
  assert.match(html, /lib\/analysis\/fifoCostLedger.ts/);
  assert.equal(renderToStaticMarkup(<KnowledgeSources sources={[]} />), "");
});

test("split report reuses complete persona and metric components with partial and unavailable states", () => {
  const now = 1_800_000_000;
  const transactions: NormalizedTransaction[] = [
    { signature: "buy", timestamp: now - 10 * 86_400, type: "SWAP", tokenChanges: [
      { mint: "SOL", direction: "OUT", amount: 1 },
      { mint: "token", direction: "IN", amount: 10, usdValue: 100 },
    ] },
    { signature: "sell", timestamp: now - 5 * 86_400, type: "SWAP", tokenChanges: [
      { mint: "SOL", direction: "IN", amount: 1 },
      { mint: "token", direction: "OUT", amount: 10, usdValue: 110 },
    ] },
  ];
  const profiles = buildTradingProfiles({
    address: wallet, transactionCount: 2, analyzedTransactionCount: 2,
    transactions, holdings: [],
    dataQuality: { historyComplete: false, pricingCoverage: 0, confidence: "LOW",
      historicalPricingStatus: "OK", degradedReasons: [] },
  }, reconstructPositions(transactions, { historyComplete: false }), now);
  const html = renderToStaticMarkup(<WalletReportPanel wallet={wallet} persona={persona}
    tradingProfiles={profiles} partialHistory />);
  assert.match(html, /独立故事证据/);
  assert.match(html, /表现指标/);
  assert.match(html, /数据质量/);
  assert.match(html, /交易历史不完整/);
  assert.match(html, /trading-status-partial/);
  assert.match(html, /trading-status-unavailable/);
  assert.match(html, /计算口径与状态原因/);
});
