"use client";

import { useMemo, useSyncExternalStore } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { Sparkles } from "lucide-react";
import { PersistentWalletChat } from "@/components/copilot/PersistentWalletChat";
import { personaResultCacheKey, readCachedPersonaResult } from "@/lib/persona/personaResultCache";
import type { PersonaResult } from "@/lib/persona/personaResult";
import type { TradingProfiles } from "@/lib/analysis/tradingProfileTypes";

function subscribeCache(callback: () => void) {
  window.addEventListener("storage", callback);
  return () => window.removeEventListener("storage", callback);
}
function serverSnapshot() { return null; }
function WalletCopilot({ wallet }: { wallet: string }) {
  const validShape = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(wallet);
  const raw = useSyncExternalStore(subscribeCache, () => {
    try { return window.localStorage.getItem(personaResultCacheKey(wallet)); }
    catch { return null; }
  }, serverSnapshot);
  const context: { result: PersonaResult; tradingProfiles?: TradingProfiles; partialHistory: boolean } | null = useMemo(() => {
    const cached = validShape && raw ? readCachedPersonaResult(wallet, { allowExpired: true }) : null;
    return cached ? { result: cached.result, tradingProfiles: cached.tradingProfiles,
      partialHistory: cached.partialHistory } : null;
  }, [wallet, validShape, raw]);
  if (context) return <PersistentWalletChat wallet={wallet} persona={context.result}
    tradingProfiles={context.tradingProfiles} partialHistory={context.partialHistory} />;
  return <main className="cp-shell cp-page cp-gate">
    <div><span className="cp-logo"><Sparkles size={25} /></span>
      <h1>AI 交易助手</h1>
      <p>{validShape ? "请先打开人格结果页，加载钱包分析。" : "钱包地址无效。请先输入有效的 Solana 钱包地址。"}</p>
      <Link className="cp-new" href={validShape ? `/result/${encodeURIComponent(wallet)}` : "/"}>
        {validShape ? "打开人格结果" : "分析钱包"}
      </Link>
    </div>
  </main>;
}

export default function CopilotPage() {
  const { wallet } = useParams<{ wallet: string }>();
  return <WalletCopilot key={wallet} wallet={wallet} />;
}
