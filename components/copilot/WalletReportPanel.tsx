import { PersonaResultView } from "@/components/PersonaResultView";
import { TradingProfileView } from "@/components/TradingProfileView";
import type { TradingProfiles } from "@/lib/analysis/tradingProfileTypes";
import type { PersonaResult } from "@/lib/persona/personaResult";

/** The same report components and metric states rendered on the wallet result page. */
export function WalletReportPanel({ wallet, persona, tradingProfiles, partialHistory = false }: {
  wallet: string; persona: PersonaResult; tradingProfiles?: TradingProfiles; partialHistory?: boolean;
}) {
  return <section className="cp-report" aria-label="钱包分析报告">
    <header className="cp-report-header">
      <span className="cp-report-kicker">WALLET RESEARCH · 已保存的分析快照</span>
      <h1>钱包分析报告</h1>
      <code>{wallet}</code>
      {partialHistory && <p>交易历史不完整，仅覆盖已读取的记录。</p>}
    </header>
    <div className="cp-report-scroll">
      <PersonaResultView result={persona} autoOpenStory={false} />
      <TradingProfileView profiles={tradingProfiles} />
    </div>
  </section>;
}
