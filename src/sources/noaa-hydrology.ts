import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";

export interface SourceAdapterContext {
  fetchFn: typeof fetch;
  timeoutMs: number;
  nowMs: number;
}

interface NwpsPoint {
  validTime: string;
  primary: number;
  secondary?: number;
}

interface NwpsSeries {
  issuedTime?: string;
  primaryUnits?: string;
  secondaryUnits?: string;
  data?: NwpsPoint[];
}

/** `GET /nwps/v1/gauges/{id}`: `status` sits in the first ~1 KB of the document (judge-visible). */
interface NwpsGaugeResponse {
  name?: string;
  status?: {
    observed?: {
      primary?: number;
      primaryUnit?: string;
      secondary?: number;
      secondaryUnit?: string;
      validTime?: string;
    };
  };
}

const GAUGE_ID_RE = /\b([A-Z]{4}\d)\b/;
const THRESHOLD_FT_RE = /(?:≥|>=|at or above|above|below|under|≤|<=)\s*([0-9]+(?:\.[0-9]+)?)\s*ft\b/i;

export function extractNwpsGaugeId(market: CompetitionMarket): string | null {
  const fromQuestion = market.question.match(GAUGE_ID_RE)?.[1];
  if (fromQuestion) return fromQuestion.toUpperCase();
  for (const src of market.dataSources) {
    const m = src.match(/water\.noaa\.gov\/gauges\/([a-z0-9]+)/i);
    if (m?.[1]) return m[1].toUpperCase();
  }
  return null;
}

export function extractTargetDateIso(question: string): string | null {
  // Matches e.g. "Dec 8, 2026" or "2026-12-08"
  const iso = question.match(/\b(20\d{2}-\d{2}-\d{2})\b/)?.[1];
  if (iso) return iso;
  const monthNames: Record<string, string> = {
    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
  };
  const m = question.match(/\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+(\d{1,2}),\s*(20\d{2})\b/i);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  const mm = monthNames[m[1].slice(0, 3).toLowerCase()];
  if (!mm) return null;
  return `${m[3]}-${mm}-${m[2].padStart(2, "0")}`;
}

export function matchesNoaaHydrology(market: CompetitionMarket): boolean {
  const q = market.question.toLowerCase();
  const hasNwpsSource = market.dataSources.some(
    (s) => s.includes("water.noaa.gov") || s.includes("hads.ncep.noaa.gov"),
  );
  return (hasNwpsSource || q.includes("nws gauge") || q.includes("nws nwps")) && extractNwpsGaugeId(market) !== null;
}

export async function mineNoaaHydrologyEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const gaugeId = extractNwpsGaugeId(market);
  if (!gaugeId) return null;

  const thresholdMatch = market.question.match(THRESHOLD_FT_RE);
  const thresholdFt = thresholdMatch?.[1] ? Number(thresholdMatch[1]) : undefined;
  const isBelowQuestion = /\b(below|under|less than|≤|<=)\b/i.test(market.question);

  // Judge-visible links only. `/stageflow` is a 130-240 KB oldest-first JSON whose latest reading
  // sits beyond the judge's text window (root cause of the CIRI2/EADM7 `manipulation` verdicts).
  // `/gauges/{id}` carries `status.observed` in its first ~1 KB; `/stageflow/forecast` is ~8 KB.
  const gaugeUrl = `https://api.water.noaa.gov/nwps/v1/gauges/${gaugeId}`;
  const forecastUrl = `https://api.water.noaa.gov/nwps/v1/gauges/${gaugeId}/stageflow/forecast`;
  const headers = { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" };

  const [gaugeRes, fcstRes] = await Promise.all([
    ctx.fetchFn(gaugeUrl, { headers, signal: AbortSignal.timeout(ctx.timeoutMs) }),
    ctx.fetchFn(forecastUrl, { headers, signal: AbortSignal.timeout(ctx.timeoutMs) }).catch(() => null),
  ]);
  if (!gaugeRes.ok) return null;

  const gauge = (await gaugeRes.json()) as NwpsGaugeResponse;
  const obs = gauge.status?.observed;
  if (
    !obs ||
    typeof obs.primary !== "number" ||
    !Number.isFinite(obs.primary) ||
    obs.primary <= -900 ||
    !obs.validTime
  ) {
    return null;
  }
  const latestObs: NwpsPoint = {
    validTime: obs.validTime,
    primary: obs.primary,
    secondary: typeof obs.secondary === "number" && obs.secondary > -900 ? obs.secondary : undefined,
  };
  const observedUnits = obs.primaryUnit ?? "ft";
  const observedSecondaryUnits = obs.secondaryUnit ?? "kcfs";

  let forecast: NwpsSeries | undefined;
  if (fcstRes && fcstRes.ok) {
    try {
      forecast = (await fcstRes.json()) as NwpsSeries;
    } catch {
      forecast = undefined;
    }
  }
  const fcstData = (forecast?.data ?? []).filter((d) => Number.isFinite(d.primary) && d.primary > -900);

  // Match official RFC forecast closest to target timestamp (default 12:00 UTC on target date)
  const targetDate = extractTargetDateIso(market.question);
  const targetMs = targetDate ? Date.parse(`${targetDate}T12:00:00Z`) : undefined;
  let targetFcst: NwpsPoint | null = null;
  if (targetMs && fcstData.length > 0) {
    targetFcst = fcstData.reduce<NwpsPoint | null>((best, p) => {
      const dt = Math.abs(Date.parse(p.validTime) - targetMs);
      if (!best) return p;
      return dt < Math.abs(Date.parse(best.validTime) - targetMs) ? p : best;
    }, null);
  }

  const refValue = targetFcst?.primary ?? latestObs.primary;
  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = targetFcst ? 0.84 : 0.7;

  if (thresholdFt !== undefined) {
    const margin = refValue - thresholdFt;
    const meetsYes = isBelowQuestion ? margin < 0 : margin >= 0;
    direction = meetsYes ? "YES" : "NO";
    const absMargin = Math.abs(margin);
    // Logistic-like confidence calibration based on stage margin in feet
    const probForYes = isBelowQuestion
      ? 1 / (1 + Math.exp(margin * 1.4))
      : 1 / (1 + Math.exp(-margin * 1.4));
    impliedYesProbability = Number(Math.min(0.95, Math.max(0.05, probForYes)).toFixed(3));
    confidence = Number(Math.min(0.93, (targetFcst ? 0.72 : 0.6) + Math.min(0.2, absMargin * 0.12)).toFixed(3));
  }

  const factDate = latestObs.validTime.slice(0, 10);
  const observedAt = latestObs.validTime;
  // Quote figures exactly as the source prints them (no re-rounding => judge can match verbatim).
  const obsText = String(latestObs.primary);
  const dataPoints: QuantDataPoint[] = [
    {
      label: `NOAA NWPS ${gaugeId} latest observed stage`,
      value: latestObs.primary,
      unit: observedUnits,
      threshold: thresholdFt,
      observedAt: latestObs.validTime,
      sourceUrl: gaugeUrl,
    },
  ];

  if (targetFcst) {
    dataPoints.push({
      label: `NOAA RFC official forecast stage near ${targetDate ?? "target"} 12:00 UTC`,
      value: targetFcst.primary,
      unit: forecast?.primaryUnits ?? "ft",
      threshold: thresholdFt,
      observedAt: forecast?.issuedTime ?? targetFcst.validTime,
      sourceUrl: forecastUrl,
    });
  }

  // Neutral, dated wording: no "already above the threshold" framing for a future-timestamp question.
  const forecastClause = targetFcst
    ? ` The official NOAA River Forecast Center forecast series (issued ${forecast?.issuedTime ?? "latest"}) lists ${String(targetFcst.primary)} ${forecast?.primaryUnits ?? "ft"} for ${targetFcst.validTime}.`
    : " The official NOAA River Forecast Center forecast series has no point near the market's target time.";
  const thresholdClause =
    thresholdFt !== undefined ? ` The market's stated threshold is ${thresholdFt} ft.` : "";

  const summary = `NOAA NWPS gauge ${gaugeId} observed stage is ${obsText} ${observedUnits} at ${latestObs.validTime}${
    targetFcst ? `, with official RFC forecast ${String(targetFcst.primary)} ft for ${targetFcst.validTime}` : ""
  }.`;

  const note =
    `As of ${factDate} (${observedAt}): The NOAA National Water Prediction Service gauge record for ${gaugeId}` +
    (gauge.name ? ` (${gauge.name})` : "") +
    ` reports an observed stage of ${obsText} ${observedUnits} valid ${latestObs.validTime}` +
    (latestObs.secondary && latestObs.secondary > 0
      ? ` (flow ${String(latestObs.secondary)} ${observedSecondaryUnits})`
      : "") +
    `.${forecastClause}${thresholdClause}`;

  const links = targetFcst ? [gaugeUrl, forecastUrl] : [gaugeUrl];
  const factFingerprint = computeFactFingerprint({
    marketAddress: market.address,
    direction,
    factDate,
    summary,
    links,
  });

  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "noaa-hydrology",
    direction,
    observedAt,
    factDate,
    summary,
    note,
    links,
    dataPoints,
    sourceAuthority: "primary_official",
    confidence,
    impliedYesProbability,
    factFingerprint,
  };
}
