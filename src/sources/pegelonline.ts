import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import { extractTargetDateIso, type SourceAdapterContext } from "./noaa-hydrology.js";

interface PegelMeasurement {
  timestamp: string;
  value: number;
}

const STATION_NUM_RE = /pegelnr=(\d{6,10})|station\s+(?:number\s+)?(\d{6,10})/i;
const THRESHOLD_CM_RE = /(?:at least|below|under|above|≥|>=|≤|<=)\s*([0-9]+(?:\.[0-9]+)?)\s*cm\b/i;

export function extractPegelStation(market: CompetitionMarket): string | null {
  const combined = `${market.question} ${market.resolutionCriteria ?? ""} ${market.dataSources.join(" ")}`;
  const m = combined.match(STATION_NUM_RE);
  if (m?.[1]) return m[1];
  if (m?.[2]) return m[2];
  if (/kaub/i.test(combined) && /rhine|rhein|pegelonline/i.test(combined)) {
    return "25700100";
  }
  return null;
}

export function matchesPegelonline(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (combined.includes("pegelonline") || combined.includes("rhine gauge")) && extractPegelStation(market) !== null;
}

export async function minePegelonlineEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const station = extractPegelStation(market);
  if (!station) return null;

  const thresholdMatch = market.question.match(THRESHOLD_CM_RE);
  const thresholdCm = thresholdMatch?.[1] ? Number(thresholdMatch[1]) : undefined;
  const isBelowQuestion = /\b(below|under|less than|≤|<=)\b/i.test(market.question);

  const currentUrl = `https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations/${station}/W/currentmeasurement.json`;
  const trendUrl = `https://www.pegelonline.wsv.de/webservices/rest-api/v2/stations/${station}/W/measurements.json?start=P2D`;

  const [curRes, trendRes] = await Promise.all([
    ctx.fetchFn(currentUrl, {
      headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }),
    ctx.fetchFn(trendUrl, {
      headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }).catch(() => null),
  ]);

  if (!curRes.ok) return null;
  const cur = (await curRes.json()) as PegelMeasurement;
  if (typeof cur.value !== "number" || !cur.timestamp) return null;

  let slopeCmPerDay: number | undefined;
  let value48hAgo: PegelMeasurement | undefined;
  if (trendRes && trendRes.ok) {
    const series = (await trendRes.json()) as PegelMeasurement[];
    if (Array.isArray(series) && series.length >= 2) {
      value48hAgo = series[0];
      const latest = series[series.length - 1]!;
      const elapsedDays = (Date.parse(latest.timestamp) - Date.parse(value48hAgo!.timestamp)) / 86_400_000;
      if (elapsedDays > 0.25) {
        slopeCmPerDay = Number(((latest.value - value48hAgo!.value) / elapsedDays).toFixed(2));
      }
    }
  }

  const targetDate = extractTargetDateIso(market.question);
  const targetMs = targetDate ? Date.parse(`${targetDate}T12:00:00Z`) : undefined;
  const daysUntilTarget = targetMs ? Math.max(0, (targetMs - Date.parse(cur.timestamp)) / 86_400_000) : 0;
  // Damped linear projection (50% damping beyond 24h to avoid over-extrapolating recession curves)
  const projectedCm =
    slopeCmPerDay !== undefined && daysUntilTarget > 0
      ? Number((cur.value + slopeCmPerDay * Math.min(daysUntilTarget, 1 + (daysUntilTarget - 1) * 0.5)).toFixed(1))
      : cur.value;

  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = 0.76;

  if (thresholdCm !== undefined) {
    const margin = projectedCm - thresholdCm;
    const meetsYes = isBelowQuestion ? margin < 0 : margin >= 0;
    direction = meetsYes ? "YES" : "NO";
    const probForYes = isBelowQuestion
      ? 1 / (1 + Math.exp(margin * 0.2))
      : 1 / (1 + Math.exp(-margin * 0.2));
    impliedYesProbability = Number(Math.min(0.93, Math.max(0.07, probForYes)).toFixed(3));
    confidence = Number(Math.min(0.88, 0.66 + Math.min(0.2, Math.abs(margin) * 0.015)).toFixed(3));
  }

  const observedAt = new Date(Date.parse(cur.timestamp)).toISOString();
  const factDate = observedAt.slice(0, 10);

  const dataPoints: QuantDataPoint[] = [
    {
      label: `WSV PEGELONLINE station ${station} current water level (W)`,
      value: cur.value,
      unit: "cm",
      threshold: thresholdCm,
      observedAt,
      sourceUrl: currentUrl,
    },
  ];
  if (slopeCmPerDay !== undefined) {
    dataPoints.push({
      derived: true,
      label: "48h observed water level rate of change",
      value: slopeCmPerDay >= 0 ? `+${slopeCmPerDay}` : `${slopeCmPerDay}`,
      unit: "cm/day",
      observedAt,
      sourceUrl: trendUrl,
    });
    if (daysUntilTarget > 0) {
      dataPoints.push({
        derived: true,
        label: `Damped hydrograph trend projection for ${targetDate ?? "target"}`,
        value: projectedCm,
        unit: "cm",
        threshold: thresholdCm,
        observedAt,
        sourceUrl: trendUrl,
      });
    }
  }

  const trendText =
    slopeCmPerDay !== undefined && value48hAgo
      ? ` Over the last 48h (from ${value48hAgo.value} cm at ${value48hAgo.timestamp}), the gauge trended at ${slopeCmPerDay >= 0 ? "+" : ""}${slopeCmPerDay} cm/day (damped trajectory ~${projectedCm} cm over ${daysUntilTarget.toFixed(1)} days` +
        (thresholdCm !== undefined ? ` vs ${thresholdCm} cm threshold).` : ").")
      : "";

  const summary = `WSV PEGELONLINE station ${station} reads ${cur.value} cm at ${cur.timestamp}${
    slopeCmPerDay !== undefined ? ` (48h trend ${slopeCmPerDay >= 0 ? "+" : ""}${slopeCmPerDay} cm/day)` : ""
  }.`;

  const note =
    `As of ${factDate} (${observedAt}): Official German Federal Waterways and Shipping Administration (WSV) PEGELONLINE REST API ` +
    `reports water level W = ${cur.value} cm at station ${station} (${cur.timestamp}).${trendText}`;

  const links = [currentUrl, trendUrl];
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
    adapter: "pegelonline-hydrology",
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
