import { computeUncertaintyLeverage } from "./discovery.js";
import type {
  CompetitionMarket,
  EvidenceCandidate,
  QualityScoreBreakdown,
  SourceAuthorityTier,
} from "./types.js";

const AUTHORITY_WEIGHTS: Record<SourceAuthorityTier, number> = {
  primary_official: 0.28,
  primary_api: 0.24,
  secondary_verified: 0.16,
  cross_market_context: 0.02,
};

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function scoreEvidenceCandidate(
  candidate: EvidenceCandidate,
  market: CompetitionMarket,
  opts: { nowMs?: number; minThreshold: number },
): QualityScoreBreakdown {
  const now = opts.nowMs ?? Date.now();
  const reasons: string[] = [];

  // 1. Source authority (0..0.28)
  const authorityScore = AUTHORITY_WEIGHTS[candidate.sourceAuthority];
  reasons.push(`authority=${candidate.sourceAuthority}(+${authorityScore.toFixed(2)})`);

  // 2. Quantitative density & threshold comparison (0..0.24)
  const dpCount = candidate.dataPoints.length;
  const hasThresholdComparison = candidate.dataPoints.some((d) => d.threshold !== undefined);
  const hasNumericValue = candidate.dataPoints.some(
    (d) => typeof d.value === "number" || /\d/.test(String(d.value)),
  );
  let quantitativeScore = 0;
  if (dpCount >= 3) quantitativeScore += 0.14;
  else if (dpCount === 2) quantitativeScore += 0.11;
  else if (dpCount === 1) quantitativeScore += 0.07;
  if (hasThresholdComparison) quantitativeScore += 0.06;
  if (hasNumericValue) quantitativeScore += 0.04;
  quantitativeScore = clamp(quantitativeScore, 0, 0.24);
  reasons.push(`quant=${dpCount}pts(+${quantitativeScore.toFixed(2)})`);

  // 3. Observation recency (0..0.16)
  const obsMs = Date.parse(candidate.observedAt);
  const ageHours = Number.isFinite(obsMs) ? Math.max(0, (now - obsMs) / 3_600_000) : 999;
  let recencyScore = 0.03;
  if (ageHours <= 6) recencyScore = 0.16;
  else if (ageHours <= 24) recencyScore = 0.13;
  else if (ageHours <= 72) recencyScore = 0.08;
  reasons.push(`age=${ageHours.toFixed(1)}h(+${recencyScore.toFixed(2)})`);

  // 4. Market uncertainty leverage (0..0.14) — moving uncertain markets yields highest nats
  const leverage = computeUncertaintyLeverage(market.odds.yes);
  const uncertaintyScore = Number((leverage * 0.14).toFixed(4));
  reasons.push(`odds=${(market.odds.yes * 100).toFixed(1)}%(+${uncertaintyScore.toFixed(2)})`);

  // 5. Estimated forecast edge & confidence (0..0.10)
  const conf = clamp(candidate.confidence, 0, 1);
  let edgeScore: number;
  if (typeof candidate.impliedYesProbability === "number") {
    const delta = Math.abs(candidate.impliedYesProbability - market.odds.yes);
    // Larger disagreement between primary physical/API data and Delphi prior implies higher info gain.
    edgeScore = clamp((0.35 + Math.min(1, delta / 0.35) * 0.65) * conf * 0.1, 0, 0.1);
  } else {
    edgeScore = clamp(conf * 0.07, 0, 0.1);
  }
  reasons.push(`edge/conf=${conf.toFixed(2)}(+${edgeScore.toFixed(2)})`);

  // 6. Specificity & corroboration (0..0.08)
  let specificityScore = 0;
  if (candidate.links.length >= 1) specificityScore += 0.03;
  if (candidate.note.length >= 120 && candidate.note.length <= 2500) specificityScore += 0.03;
  if (candidate.direction !== "NEUTRAL") specificityScore += 0.02;
  specificityScore = clamp(specificityScore, 0, 0.08);

  const total = Number(
    clamp(
      authorityScore +
        quantitativeScore +
        recencyScore +
        uncertaintyScore +
        edgeScore +
        specificityScore,
      0,
      1,
    ).toFixed(4),
  );

  // Never pass standalone cross_market_context regardless of numeric score.
  const passedThreshold =
    candidate.sourceAuthority !== "cross_market_context" && total >= opts.minThreshold;

  return {
    total,
    authorityScore: Number(authorityScore.toFixed(4)),
    quantitativeScore: Number(quantitativeScore.toFixed(4)),
    recencyScore: Number(recencyScore.toFixed(4)),
    uncertaintyScore: Number(uncertaintyScore.toFixed(4)),
    edgeScore: Number(edgeScore.toFixed(4)),
    specificityScore: Number(specificityScore.toFixed(4)),
    passedThreshold,
    threshold: opts.minThreshold,
    reasons,
  };
}
