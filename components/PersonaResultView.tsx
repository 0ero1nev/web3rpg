"use client";

import { useState } from "react";
import { NewtonStoryReport } from "@/components/NewtonStoryReport";
import { PersonaCard } from "@/components/PersonaCard";
import { buildDiogenesWhyCopy } from "@/data/specialPersonas";
import type { PersonaResult } from "@/lib/persona/personaResult";
import { getInconclusivePresentation } from "@/lib/persona/inconclusivePresentation";
import { personaText } from "@/lib/persona/zhDisplay";
import "./PersonaCard.css";
import "./PersonaResultView.css";

type PersonaResultViewProps = {
  result: PersonaResult;
  onTryAnother?: () => void;
  onRetry?: () => void;
  autoOpenStory?: boolean;
};

/**
 * The single production result surface: the exact same component renders
 * normal personas, the Diogenes special persona, and the inconclusive state.
 * Normal results separate the historical story from wallet behavior evidence.
 */
export function PersonaResultView({ result, onTryAnother, onRetry, autoOpenStory = true }: PersonaResultViewProps) {
  const personaStory = result.kind === "NORMAL_PERSONA"
    ? result.newtonStory ?? result.icarusStory ?? result.donQuixoteStory
    : undefined;
  const opensWithPersonaStory = Boolean(personaStory);
  const [storyClosedFor, setStoryClosedFor] = useState<PersonaResult | null>(null);
  const [storyRequestedFor, setStoryRequestedFor] = useState<PersonaResult | null>(null);
  const showStory = opensWithPersonaStory && storyClosedFor !== result
    && (autoOpenStory || storyRequestedFor === result);

  if (result.kind === "INCONCLUSIVE") {
    const presentation = getInconclusivePresentation(result.reason);
    const action = result.reason === "HISTORICAL_PRICING_UNAVAILABLE" ? onRetry ?? onTryAnother : onTryAnother;
    return <section className="persona-result persona-result--inconclusive" aria-label={result.reason === "HISTORICAL_PRICING_UNAVAILABLE" ? "分析中断" : "人格暂未匹配"}>
      <header>
        <p className="persona-result__eyebrow">{personaText(presentation.eyebrow)}</p>
        <h1>{personaText(presentation.title).split("\n").map((line, index) => <span key={line}>{index > 0 && <br />}{line}</span>)}</h1>
      </header>
      <p className="persona-result__body">{personaText(presentation.body)}</p>
      {presentation.result && <dl className="persona-result__facts">
        <div>
          <dt>有效交易</dt>
          <dd>{result.qualifyingSwaps}</dd>
        </div>
        <div>
          <dt>结果</dt>
          <dd>{personaText(presentation.result)}</dd>
        </div>
      </dl>}
      {action && <button className="persona-result__cta" type="button" onClick={action}>{personaText(presentation.cta)}</button>}
    </section>;
  }

  if (result.kind === "SPECIAL_PERSONA") {
    const why = buildDiogenesWhyCopy(result.qualifyingSwaps);
    return <section className="persona-result" aria-label="特殊人格结果">
      <div className="persona-result__card"><PersonaCard data={result} /></div>
      <div className="persona-result__why">
        <h2>{personaText(why.title)}</h2>
        {why.body.map((line) => <p key={line}>{personaText(line)}</p>)}
        {why.punchline.map((line) => <p key={line}><strong>{personaText(line)}</strong></p>)}
        {why.zeroTrade && <>
          <p><strong>{personaText(why.zeroTrade.title)}</strong></p>
          <p>{personaText(why.zeroTrade.subtitle)}</p>
          {why.zeroTrade.lines.map((line) => <p key={line}>{personaText(line)}</p>)}
        </>}
      </div>
    </section>;
  }

  return <section className="persona-result" aria-label="人格结果">
    <div className="persona-result__card"><PersonaCard data={result} /></div>
    <div className="persona-result__why">
      <h2>为什么是{personaText(result.name)}？</h2>
      <div className="persona-result__story">
        {result.story.map((line) => <p key={line}>{personaText(line)}</p>)}
      </div>
      <div className="persona-result__evidence" aria-label="钱包行为依据">
        <p>钱包证据</p>
        <ul>
          {result.evidence.map((item) => <li key={item.label}>
            <span>{personaText(item.label)}</span>
            <b>{personaText(item.value)}</b>
          </li>)}
        </ul>
      </div>
      {personaStory && <button
        className="persona-result__story-cta"
        type="button"
        onClick={() => { setStoryClosedFor(null); setStoryRequestedFor(result); }}
      >查看我的故事 <span aria-hidden="true">→</span></button>}
    </div>
    {showStory && personaStory
      ? <NewtonStoryReport
          story={personaStory}
          onExit={() => setStoryClosedFor(result)}
          scrollNavigation={result.personaId === "don_quixote"}
          personaName={result.personaId === "don_quixote" ? "堂吉诃德" : result.personaId === "icarus" ? "伊卡洛斯" : "艾萨克·牛顿"}
          shareTagline={result.personaId === "don_quixote"
            ? "别人看到风车，你却看到巨人。"
            : result.personaId === "icarus"
            ? "坠落是真的，飞升也是真的。"
            : "Smart enough to leave. Human enough to come back."}
        />
      : null}
  </section>;
}
