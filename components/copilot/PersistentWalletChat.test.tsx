import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { suggestedQuestions, ToolActivity } from "./ChatUiParts";
import type { PersonaResult } from "@/lib/persona/personaResult";

const persona = { kind: "NORMAL_PERSONA", name: "CAESAR" } as PersonaResult;

test("initial suggestions omit unavailable loss claims", () => {
  const items = suggestedQuestions(persona);
  assert.deepEqual(items.map(item => item.label), ["为什么是这个人格？"]);
  assert.ok(!items.some(item => item.question.includes("亏损")));
});

test("tool activity renders backend statuses and call identifiers", () => {
  const html = renderToStaticMarkup(<ToolActivity events={[
    { callId: "call-7", toolName: "get_token_price", status: "running", summary: "正在执行 get_token_price" },
    { callId: "call-7", toolName: "get_token_price", status: "failed", summary: "工具调用失败", error: "MARKET_DATA_UNAVAILABLE" },
  ]} />);
  assert.match(html, /查询代币价格/);
  assert.match(html, /失败/);
  assert.match(html, /call-7/);
  assert.match(html, /MARKET_DATA_UNAVAILABLE/);
  assert.equal((html.match(/<details/g) ?? []).length, 1);
  const completed = renderToStaticMarkup(<ToolActivity events={[
    { callId: "call-8", toolName: "analyze_wallet", status: "running", summary: "分析中" },
    { callId: "call-8", toolName: "analyze_wallet", status: "completed", summary: "已完成" },
  ]} />);
  assert.match(completed, /cp-status-completed/);
  assert.match(completed, /call-8/);
  assert.equal((completed.match(/<details/g) ?? []).length, 1);
});

test("multiple tools retain separate call IDs, skip reasons and safe returned evidence", () => {
  const html = renderToStaticMarkup(<ToolActivity events={[
    { callId: "a", toolName: "get_trading_profile", status: "running", summary: "开始" },
    { callId: "a", toolName: "get_trading_profile", status: "completed", summary: "完成",
      details: { "历史完整": "否", "grossRealizedPnl": "不可用；样本 0" } },
    { callId: "b", toolName: "get_token_price", status: "skipped", summary: "未执行",
      error: "TOKEN_REFERENCE_UNVERIFIED" },
  ]} />);
  assert.equal((html.match(/<details/g) ?? []).length, 2);
  assert.match(html, /工具返回的证据/);
  assert.match(html, /grossRealizedPnl/);
  assert.match(html, /TOKEN_REFERENCE_UNVERIFIED/);
  assert.match(html, /cp-status-skipped/);
  assert.doesNotMatch(html, /ANALYZER_SERVICE_TOKEN|API_KEY/);
});
