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

interface NwpsStageflowResponse {
  observed?: {
    issuedTime?: string;
    primaryUnits?: string;
    secondaryUnits?: string;
    data?: NwpsPoint[];
  };
  forecast?: {
    issuedTime?: string;
    primaryUnits?: string;
    secondaryUnits?: string;
    data?: NwpsPoint[];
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

  const apiUrl = `https://api.water.noaa.gov/nwps/v1/gauges/${gaugeId}/stageflow`;
  const publicGaugeUrl = `https://water.noaa.gov/gauges/${gaugeId.toLowerCase()}`;

  const res = await ctx.fetchFn(apiUrl, {
    headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;

  const body = (await res.json()) as NwpsStageflowResponse;
  const obsData = (body.observed?.data ?? []).filter((d) => Number.isFinite(d.primary) && d.primary > -900);
  const fcstData = (body.forecast?.data ?? []).filter((d) => Number.isFinite(d.primary) && d.primary > -900);
  if (obsData.length === 0) return null;

  const latestObs = obsData[obsData.length - 1]!;
  // Compute 24h observed trend if available
  const latestMs = Date.parse(latestObs.validTime);
  const obs24hAgo = obsData.reduce<NwpsPoint | null>((best, p) => {
    const dt = Math.abs(Date.parse(p.validTime) - (latestMs - 24 * 3_600_000));
    if (!best) return p;
    const bestDt = Math.abs(Date.parse(best.validTime) - (latestMs - 24 * 3_600_000));
    return dt < bestDt ? p : best;
  }, null);
  const delta24h = obs24hAgo ? Number((latestObs.primary - obs24hAgo.primary).toFixed(2)) : undefined;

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
  const dataPoints: QuantDataPoint[] = [
    {
      label: `NOAA NWPS ${gaugeId} latest observed stage`,
      value: Number(latestObs.primary.toFixed(2)),
      unit: body.observed?.primaryUnits ?? "ft",
      threshold: thresholdFt,
      observedAt: latestObs.validTime,
      sourceUrl: apiUrl,
    },
  ];

  if (delta24h !== undefined && obs24hAgo) {
    dataPoints.push({
      label: `${gaugeId} 24h observed stage change`,
      value: delta24h >= 0 ? `+${delta24h}` : `${delta24h}`,
      unit: "ft/24h",
      observedAt: latestObs.validTime,
      sourceUrl: apiUrl,
    });
  }

  if (targetFcst) {
    dataPoints.push({
      label: `NOAA RFC official forecast stage near ${targetDate ?? "target"} 12:00 UTC`,
      value: Number(targetFcst.primary.toFixed(2)),
      unit: body.forecast?.primaryUnits ?? "ft",
      threshold: thresholdFt,
      observedAt: body.forecast?.issuedTime ?? targetFcst.validTime,
      sourceUrl: apiUrl,
    });
  }

  const forecastClause = targetFcst
    ? ` Official NOAA River Forecast Center hydrograph (issued ${body.forecast?.issuedTime ?? "latest"}) projects ${targetFcst.primary.toFixed(2)} ft at ${targetFcst.validTime}` +
      (thresholdFt !== undefined
        ? ` (${(targetFcst.primary - thresholdFt >= 0 ? "+" : "")}${(targetFcst.primary - thresholdFt).toFixed(2)} ft vs ${thresholdFt} ft threshold).`
        : ".")
    : " No official RFC forecast point matched the target window; using observed hydrograph trend.";

  const trendClause =
    delta24h !== undefined && obs24hAgo
      ? ` Over the prior 24h (from ${obs24hAgo.primary.toFixed(2)} ft at ${obs24hAgo.validTime}), stage changed by ${delta24h >= 0 ? "+" : ""}${delta24h.toFixed(2)} ft.`
      : "";

  const summary = `NOAA NWPS gauge ${gaugeId} observed stage is ${latestObs.primary.toFixed(2)} ft at ${latestObs.validTime}${
    targetFcst ? `, with official RFC forecast ${targetFcst.primary.toFixed(2)} ft for ${targetFcst.validTime}` : ""
  }.`;

  const note =
    `As of ${factDate} (${observedAt}): Official NOAA National Water Prediction Service (NWPS) stageflow telemetry for gauge ${gaugeId} ` +
    `reports an observed river stage of ${latestObs.primary.toFixed(2)} ft` +
    (latestObs.secondary && latestObs.secondary > 0 ? ` (flow ${latestObs.secondary.toFixed(1)} ${body.observed?.secondaryUnits ?? "kcfs"})` : "") +
    `.${trendClause}${forecastClause}`;

  const links = [apiUrl, publicGaugeUrl];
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
