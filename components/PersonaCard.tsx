"use client";

import { useState } from "react";
import { PersonaFlavorText } from "@/components/PersonaFlavorText";
import { PersonaMetricIcon } from "@/components/PersonaMetricIcon";
import { personaText } from "@/lib/persona/zhDisplay";
import type { PersonaCardData } from "@/types/persona";
import "./PersonaCard.css";

type PersonaCardProps = {
  data: PersonaCardData;
  className?: string;
};

function MetricMeter({ value }: { value?: number }) {
  if (value === undefined) return <span className="persona-card__meter persona-card__meter--raw" aria-hidden="true" />;
  const filled = Math.max(0, Math.min(10, Math.round(value / 10)));
  return <span className="persona-card__meter" aria-hidden="true">
    {Array.from({ length: 10 }, (_, index) => <i className={index < filled ? "is-filled" : ""} key={index} />)}
  </span>;
}

export function PersonaCard({ data, className = "" }: PersonaCardProps) {
  const [failedArtwork, setFailedArtwork] = useState<string | null>(null);
  const artFailed = failedArtwork === data.artwork;
  const special = data.special === true;

  return <article
    className={`persona-card ${className}`}
    data-rarity={special ? "special" : (data.rarity ?? "common").toLowerCase()}
    aria-label={special ? `${personaText(data.name)}，特殊人格` : `${personaText(data.name)}, ${personaText(data.rarity ?? "COMMON")}, ${data.match}% match`}
  >
    <div className="persona-card__print" aria-hidden="true" />
    <header className="persona-card__header">
      <span className="persona-card__brand"><b>✦</b> 链上人格</span>
      <span className="persona-card__rarity">{special ? <><span>特殊</span><b>✦</b><span>人格</span></> : <>{personaText(data.rarity ?? "COMMON")}<b>✦</b></>}</span>
    </header>

    <div className="persona-card__artwork">
      <div className="persona-card__placeholder" aria-hidden="true">
        <span className="persona-card__placeholder-star">✦</span>
        <span className="persona-card__placeholder-figure"><i /><b /><em /></span>
        <strong>{personaText(data.name)}</strong>
        <small>画像暂不可用</small>
      </div>
      {!artFailed && <img className="is-loaded" src={data.artwork} alt={`${personaText(data.name)}的人格画像`} onError={() => setFailedArtwork(data.artwork)} />}
      <span className="persona-card__art-spark persona-card__art-spark--one" aria-hidden="true">✦</span>
      <span className="persona-card__art-spark persona-card__art-spark--two" aria-hidden="true">✦</span>
    </div>

    <section className="persona-card__identity">
      <div className="persona-card__name-block">
        <h2>{personaText(data.name)}</h2>
        <p>{personaText(data.subtitle)}</p>
      </div>
      {special
        ? <div className="persona-card__match persona-card__match--special"><small>特殊</small><strong>人格</strong></div>
        : <div className="persona-card__match"><small>匹配度</small><strong>{data.match}<i>%</i></strong></div>}
    </section>

    <section className="persona-card__metrics" aria-label="人格指标">
      {data.metrics.slice(0, 4).map((metric) => <div className="persona-card__metric" key={metric.label}>
        <PersonaMetricIcon label={metric.label} />
        <span className="persona-card__metric-label">{personaText(metric.label)}</span>
        <MetricMeter value={metric.normalizedValue} />
        <strong>{personaText(metric.displayValue)}</strong>
      </div>)}
    </section>

    <PersonaFlavorText lines={data.quote} />
  </article>;
}
