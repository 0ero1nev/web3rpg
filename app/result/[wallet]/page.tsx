"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { PersonaResultView } from "@/components/PersonaResultView";
import { TradingProfileView } from "@/components/TradingProfileView";
import { InlineAgentChat } from "@/components/copilot/AgentChat";
import type { WalletProfile } from "@/lib/analysis/types";
import type { TradingProfiles } from "@/lib/analysis/tradingProfileTypes";
import type { PersonaResult } from "@/lib/persona/personaResult";
import { personaText } from "@/lib/persona/zhDisplay";
import { readCachedPersonaResult, writeCachedPersonaResult } from "@/lib/persona/personaResultCache";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function isValidSolanaPublicKey(value: string) {
  if (value.length > 44) return false;
  let number = BigInt(0);
  for (const character of value) {
    const digit = BASE58_ALPHABET.indexOf(character);
    if (digit < 0) return false;
    number = number * BigInt(58) + BigInt(digit);
  }
  const bytes: number[] = [];
  while (number > BigInt(0)) {
    bytes.push(Number(number % BigInt(256)));
    number /= BigInt(256);
  }
  for (const character of value) {
    if (character !== "1") break;
    bytes.push(0);
  }
  return bytes.length === 32;
}

type State =
  | { status: "LOADING" }
  | { status: "ERROR"; message: string }
  | { status: "DONE"; result: PersonaResult; partialHistory: boolean; tradingProfiles?: TradingProfiles };

/**
 * Shareable wallet result. Analysis is requested from the browser against the
 * proven /api/analyze-wallet route (owner of the 10-minute profile cache);
 * rendering uses the exact production PersonaResultView chain.
 */
export default function WalletResultPage() {
  const params = useParams<{ wallet: string }>();
  const wallet = decodeURIComponent(Array.isArray(params.wallet) ? params.wallet[0] : params.wallet);
  const [state, setState] = useState<State>({ status: "LOADING" });
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    if (!isValidSolanaPublicKey(wallet)) {
      setState({ status: "ERROR", message: "请输入有效的 Solana 钱包地址。" });
      return;
    }
    let cancelled = false;
    const cached = readCachedPersonaResult(wallet);
    if (cached) {
      setState({ status: "DONE", ...cached });
      return;
    }
    setState({ status: "LOADING" });
    (async () => {
      try {
        const response = await fetch("/api/analyze-wallet", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ address: wallet }),
        });
        type AnalyzePayload = Partial<WalletProfile> & { message?: string; profile?: WalletProfile };
        const payload = await response.json() as AnalyzePayload;
        if (!response.ok && response.status !== 206) {
          if (!cancelled) setState({ status: "ERROR", message: payload.message ?? `HTTP ${response.status}` });
          return;
        }
        const profile = payload.profile ?? payload;
        const result = profile.personaResult;
        if (!result) {
          if (!cancelled) setState({ status: "ERROR", message: "分析未返回人格结果。" });
          return;
        }
        if (!cancelled) {
          writeCachedPersonaResult(wallet, result, response.status === 206, profile.tradingProfiles);
          setState({ status: "DONE", result, partialHistory: response.status === 206, tradingProfiles: profile.tradingProfiles });
        }
      } catch (error) {
        if (!cancelled) setState({ status: "ERROR", message: error instanceof Error ? error.message : "请求失败。" });
      }
    })();
    return () => { cancelled = true; };
  }, [wallet, retryKey]);

  return <main className="result-shell">
    <p className="result-meta">{wallet}</p>
    {state.status === "LOADING" && <section className="result-loading">
      <p>正在分析钱包</p>
      <h1>正在读取交易历史</h1>
      <p className="result-loading-note">首次分析需要读取交易历史和价格，通常约 1–2 分钟。结果会缓存 10 分钟。</p>
    </section>}
    {state.status === "ERROR" && <section className="result-error">
      <p>{isValidSolanaPublicKey(wallet) ? "分析失败" : "钱包地址无效"}</p>
      <h1>{personaText(state.message)}</h1>
      <Link className="result-cta" href="/dev/persona-results">换一个钱包</Link>
    </section>}
    {state.status === "DONE" && <>
      <p className="result-meta">
        {personaText(state.result.kind)}{state.partialHistory ? " · 交易历史不完整，仅覆盖已读取的记录" : ""}
      </p>
      <PersonaResultView
        result={state.result}
        onRetry={() => setRetryKey((value) => value + 1)}
      />
      <InlineAgentChat wallet={wallet} persona={state.result} tradingProfiles={state.tradingProfiles} />
      <p className="result-links"><Link href={`/copilot/${encodeURIComponent(wallet)}`}>打开完整 AI 对话与分析报告 →</Link></p>
      <TradingProfileView profiles={state.tradingProfiles} />
      <p className="result-links"><Link href="/dev/persona-results">分析另一个钱包</Link></p>
    </>}
  </main>;
}
