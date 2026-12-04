import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

const { chromium } = createRequire(import.meta.url)(process.env.COPILOT_PLAYWRIGHT_PATH || "playwright");
const browser = await chromium.launch({ executablePath: process.env.COPILOT_CHROME_PATH || undefined });
const origin = process.env.COPILOT_TEST_ORIGIN || "http://127.0.0.1:3001";
const out = process.env.COPILOT_SCREENSHOT_DIR || "outputs/copilot";
const wallet = "2dAPqfwfhVXKzFxq9sVAQcKTg1vsopkJVyXnR2XqcDCu";
const other = "11111111111111111111111111111111";
const persona = {
  kind: "NORMAL_PERSONA", id: "don-quixote", personaId: "don_quixote",
  name: "DON QUIXOTE", subtitle: "THE BAG BELIEVER", artwork: "/personas/don-quixote.png",
  match: 77, rarity: "RARE", confidence: 84, metrics: [], quote: ["Others see a dead token."], story: [],
  evidence: [{ label: "长期持有亏损仓位", value: "120 days" }],
};

async function mockLabel(page) {
  await page.evaluate(() => {
    const label = document.createElement("p");
    label.textContent = "本地测试 · 模拟回复";
    label.style.cssText = "color:#d8c9fc;font:700 10px system-ui;letter-spacing:.1em;margin-top:4px";
    document.querySelector(".cp-brand > div").append(label);
  });
}

try {
  await mkdir(out, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 920 } });
  const requests = [];
  const sessions = new Map();
  const exceptions = [];
  let failure;
  let release;
  let hold;
  page.on("pageerror", error => exceptions.push(error.message));
  await page.addInitScript(({ wallets, result }) => {
    for (const address of wallets) {
      const seeded = { ...result, name: address === wallets[0] ? result.name : "ISAAC NEWTON", artwork: address === wallets[0] ? result.artwork : "/personas/newton.png" };
      localStorage.setItem(`web3rpg:persona-result:v1:${address}`, JSON.stringify({
        expiresAt: Date.now() + 600_000, result: seeded, partialHistory: true,
      }));
    }
  }, { wallets: [wallet, other], result: persona });
  await page.route("**/api/v1/agent/chat", async route => {
    const body = route.request().postDataJSON();
    requests.push(body);
    if (hold) await hold;
    if (failure) {
      const error = failure;
      failure = undefined;
      await route.fulfill({ status: error.status, json: { detail: { code: error.code } } });
      return;
    }
    assert.ok(!body.sessionId || sessions.get(body.sessionId) === body.walletAddress);
    const sessionId = body.sessionId ?? randomUUID();
    sessions.set(sessionId, body.walletAddress);
    const period = { id: "30D", startAt: "2026-10-01T00:00:00Z", endAt: "2026-10-31T00:00:00Z", covered: true };
    const analysis = requests.length > 1;
    await route.fulfill({ json: {
      requestId: randomUUID(), walletAddress: body.walletAddress, sessionId,
      answer: analysis
        ? "**近期交易表现**\n\n在可估值的卖出记录中，42% 实现盈利。已完成仓位的平均持仓时长是 3.2 天。\n\n单个代币占可估值买入额的 72%。历史价格缺失限制了覆盖范围。"
        : "**为什么是堂吉诃德？**\n\n分析发现有一个亏损仓位持有了 120 天。这段长期持仓是人格判定的依据。",
      analysisUsed: true, toolCalls: 1, toolsUsed: [analysis ? "get_trading_profile" : "analyze_wallet"],
      personaResult: analysis ? null : persona,
      dataQuality: { historyComplete: false, pricingCoverage: .78, confidence: "LOW", historicalPricingStatus: "PARTIAL" },
      tradingProfile: analysis ? {
        walletAddress: body.walletAddress, period, tradingStyle: { label: "Mixed activity" },
        evidence: [
          { id: "winRate", label: "Win rate", value: .42, unit: "fraction" },
          { id: "profitFactor", label: "Profit factor", value: .86, unit: "multiple" },
          { id: "averageHoldingTime", label: "Average holding time", value: 3.2 * 86400, unit: "seconds" },
          { id: "tokenConcentration", label: "Token concentration", value: .72, unit: "fraction" },
        ],
        metrics: {
          winRate: { value: .42, availability: "PARTIAL", sampleSize: 25 },
          profitFactor: { value: .86, availability: "PARTIAL", sampleSize: 25 },
          averageHoldingTime: { value: 3.2 * 86400, availability: "AVAILABLE", sampleSize: 12 },
          maximumDrawdown: { value: null, availability: "UNAVAILABLE", sampleSize: 0 },
          tokenConcentration: { value: .72, availability: "AVAILABLE", sampleSize: 30 },
        },
        dataQuality: { historyComplete: false, missingDatedTransactions: 0, historicalPricingStatus: "PARTIAL", swapPricingCoverage: .78, feeTreatment: "GROSS_ONLY", limitations: ["Historical prices are missing for some swaps."] },
      } : null,
      limitations: ["Historical prices are missing for some swaps."],
    } });
  });

  await page.goto(`${origin}/copilot/${wallet}`);
  const suggested = page.getByRole("button", { name: /为什么是这个人格/ });
  await suggested.waitFor();
  await mockLabel(page);
  await page.screenshot({ path: join(out, "desktop-empty.png") });
  const input = page.getByRole("textbox", { name: "消息" });
  const send = page.getByRole("button", { name: "发送消息" });
  hold = new Promise(resolve => { release = resolve; });
  await Promise.all([page.waitForRequest("**/api/v1/agent/chat"), suggested.click()]);
  await page.getByRole("status").getByText("正在等待助手回复…").waitFor();
  assert.equal(await send.isDisabled(), true);
  await input.fill("Should not be sent");
  await input.press("Enter");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].sessionId, undefined);
  release();
  hold = undefined;
  await page.getByText("交易助手 · AI 解读", { exact: true }).waitFor();
  await page.getByText("长期持有亏损仓位", { exact: true }).waitFor();

  await input.fill("What are my trading weaknesses?");
  await send.click();
  await page.getByText("交易画像", { exact: false }).last().waitFor();
  await page.getByText("42%", { exact: true }).waitFor();
  assert.equal(requests[1].sessionId, [...sessions.keys()][0]);
  assert.equal(await page.getByText("最大回撤", { exact: true }).count(), 0);
  await page.screenshot({ path: join(out, "desktop-evidence.png") });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  const composer = await input.boundingBox();
  assert.ok(composer && composer.y + composer.height <= 844);
  await page.locator(".cp-log").evaluate(element => { element.scrollTop = element.scrollHeight; });
  await page.screenshot({ path: join(out, "mobile-chat.png") });
  await page.getByRole("button", { name: "钱包与依据" }).click();
  await page.getByText("42%", { exact: true }).waitFor();
  await page.screenshot({ path: join(out, "mobile-evidence.png") });
  await page.getByRole("button", { name: "对话", exact: true }).click();
  await page.setViewportSize({ width: 1440, height: 920 });

  failure = { status: 503, code: "AI_QUOTA_EXHAUSTED" };
  await input.fill("Explain that again.");
  await send.click();
  await page.getByRole("alert").getByText(/额度已用完/).waitFor();
  await page.getByRole("button", { name: "重试" }).click();
  await page.getByRole("alert").waitFor({ state: "hidden" });
  await page.getByRole("status").waitFor({ state: "hidden" });
  assert.deepEqual(requests[2], requests[3]);
  assert.equal(await page.locator(".cp-question").filter({ hasText: "Explain that again." }).count(), 1);

  failure = { status: 409, code: "SESSION_EXPIRED" };
  await input.fill("How long did positions stay open?");
  await send.click();
  await page.getByRole("button", { name: "新建对话并重发" }).click();
  await page.getByRole("status").waitFor({ state: "hidden" });
  assert.equal(requests[5].sessionId, undefined);
  assert.equal(await page.locator(".cp-question").filter({ hasText: "Explain that again." }).count(), 0);
  await page.getByRole("button", { name: "新建对话", exact: true }).click();
  await suggested.waitFor();
  await page.goto(`${origin}/copilot/${other}`);
  await page.locator(".cp-wallet-card").getByText("艾萨克·牛顿", { exact: true }).waitFor();
  assert.equal(await page.getByText("Why Don Quixote?", { exact: true }).count(), 0);
  await suggested.click();
  await page.getByText("42%", { exact: true }).waitFor();
  assert.equal(requests.at(-1).walletAddress, other);
  assert.equal(requests.at(-1).sessionId, undefined);
  await page.goto(`${origin}/copilot/not-a-wallet`);
  await page.getByText(/钱包地址无效/).waitFor();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/result/${wallet}`);
  const embedded = page.getByRole("region", { name: "AI 交易助手" });
  await embedded.getByRole("textbox", { name: "消息" }).waitFor();
  assert.ok(await page.evaluate(() => {
    const chat = document.querySelector(".cp-inline");
    const profile = document.querySelector(".trading-profile");
    return !!chat && !!profile && chat.getBoundingClientRect().right <= innerWidth
      && Boolean(chat.compareDocumentPosition(profile) & Node.DOCUMENT_POSITION_FOLLOWING);
  }));
  await embedded.getByRole("textbox", { name: "消息" }).fill("Why this Persona?");
  await embedded.getByRole("button", { name: "发送消息" }).click();
  await embedded.getByText("钱包分析摘要").waitFor();
  assert.equal(requests.at(-1).walletAddress, wallet);
  assert.equal(requests.at(-1).sessionId, undefined);
  await embedded.getByRole("button", { name: "查看买入集中度" }).waitFor({ state: "hidden" });
  await embedded.getByRole("textbox", { name: "消息" }).fill("Explain that result.");
  await embedded.getByRole("textbox", { name: "消息" }).press("Enter");
  await embedded.getByText("钱包分析摘要").nth(1).waitFor();
  assert.equal(sessions.get(requests.at(-1).sessionId), wallet);
  assert.equal(new URL(page.url()).pathname, `/result/${wallet}`);
  await embedded.getByText("查看分析依据").click();
  await embedded.getByText("42%", { exact: true }).waitFor();
  await embedded.getByRole("button", { name: "新建对话" }).click();
  await embedded.getByRole("button", { name: "为什么是这个人格？" }).waitFor();
  await embedded.getByRole("button", { name: "为什么是这个人格？" }).click();
  await embedded.getByText("钱包分析摘要").waitFor();
  assert.equal(requests.at(-1).sessionId, undefined);
  assert.deepEqual(exceptions, []);
  console.log("Copilot browser checks passed. Screenshots in " + out);
} finally {
  await browser.close();
}
