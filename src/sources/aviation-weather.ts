import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import { extractTargetDateIso, type SourceAdapterContext } from "./noaa-hydrology.js";

interface MetarEntry {
  icaoId: string;
  reportTime?: string;
  obsTime?: number;
  temp?: number;
  dewp?: number;
  wspd?: number;
  wxString?: string;
  rawOb?: string;
  lat?: number;
  lon?: number;
}

interface OpenMeteoResponse {
  hourly?: {
    time: string[];
    temperature_2m: number[];
  };
}

const ICAO_RE = /\(([A-Z]{4})\)|\bmetar\b.*\b([A-Z]{4})\b/i;
const TEMP_C_RE = /(-?\d+(?:\.\d+)?)\s*°?\s*C\b/i;

export function extractIcaoCode(market: CompetitionMarket): string | null {
  const m = market.question.match(ICAO_RE);
  const code = (m?.[1] ?? m?.[2])?.toUpperCase();
  if (code && /^[A-Z]{4}$/.test(code) && code !== "METR" && code !== "TIME") {
    return code;
  }
  for (const s of market.dataSources) {
    const qm = s.match(/ids=([a-z]{4})/i);
    if (qm?.[1]) return qm[1].toUpperCase();
  }
  return null;
}

export function matchesAviationWeather(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (combined.includes("metar") || combined.includes("aviationweather.gov")) && extractIcaoCode(market) !== null;
}

export async function mineAviationWeatherEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const icao = extractIcaoCode(market);
  if (!icao) return null;

  const tempMatch = market.question.match(TEMP_C_RE);
  const thresholdC = tempMatch?.[1] !== undefined ? Number(tempMatch[1]) : undefined;
  const isLowerQuestion = /\b(or lower|below|under|≤|<=|at most)\b/i.test(market.question);

  const metarUrl = `https://aviationweather.gov/api/data/metar?ids=${icao}&format=json&hours=12`;
  const metarRes = await ctx.fetchFn(metarUrl, {
    headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!metarRes.ok) return null;

  const metars = (await metarRes.json()) as MetarEntry[];
  if (!Array.isArray(metars) || metars.length === 0) return null;
  const latest = metars[0]!;
  if (typeof latest.temp !== "number") return null;

  const observedAt = latest.reportTime
    ? new Date(Date.parse(latest.reportTime)).toISOString()
    : new Date((latest.obsTime ?? Math.floor(ctx.nowMs / 1000)) * 1000).toISOString();
  const factDate = observedAt.slice(0, 10);

  // Pull NWP hourly temperature forecast at station coordinates for target 12:00 UTC if coordinates are present
  const targetDate = extractTargetDateIso(market.question);
  let forecastTempC: number | undefined;
  let openMeteoUrl: string | undefined;

  if (typeof latest.lat === "number" && typeof latest.lon === "number" && targetDate) {
    openMeteoUrl =
      `https://api.open-meteo.com/v1/forecast?latitude=${latest.lat.toFixed(4)}&longitude=${latest.lon.toFixed(4)}` +
      `&hourly=temperature_2m&timezone=UTC&forecast_days=5`;
    try {
      const omRes = await ctx.fetchFn(openMeteoUrl, {
        headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
        signal: AbortSignal.timeout(ctx.timeoutMs),
      });
      if (omRes.ok) {
        const om = (await omRes.json()) as OpenMeteoResponse;
        const targetStamp = `${targetDate}T12:00`;
        const idx = om.hourly?.time.findIndex((t) => t === targetStamp) ?? -1;
        if (idx >= 0) {
          forecastTempC = om.hourly?.temperature_2m[idx];
        }
      }
    } catch {
      openMeteoUrl = undefined;
    }
  }

  const evalTemp = forecastTempC ?? latest.temp;
  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = forecastTempC !== undefined ? 0.8 : 0.68;

  if (thresholdC !== undefined) {
    const margin = evalTemp - thresholdC;
    const meetsYes = isLowerQuestion ? evalTemp <= thresholdC : evalTemp > thresholdC;
    direction = meetsYes ? "YES" : "NO";
    const probYes = isLowerQuestion
      ? 1 / (1 + Math.exp((evalTemp - thresholdC) * 0.7))
      : 1 / (1 + Math.exp(-(evalTemp - thresholdC) * 0.7));
    impliedYesProbability = Number(Math.min(0.94, Math.max(0.06, probYes)).toFixed(3));
    confidence = Number(
      Math.min(0.9, (forecastTempC !== undefined ? 0.7 : 0.58) + Math.min(0.2, Math.abs(margin) * 0.05)).toFixed(3),
    );
  }

  const dataPoints: QuantDataPoint[] = [
    {
      label: `AviationWeather METAR ${icao} latest temperature`,
      value: latest.temp,
      unit: "°C",
      threshold: thresholdC,
      observedAt,
      sourceUrl: metarUrl,
    },
  ];
  if (typeof latest.dewp === "number") {
    dataPoints.push({
      label: `${icao} latest dewpoint`,
      value: latest.dewp,
      unit: "°C",
      observedAt,
      sourceUrl: metarUrl,
    });
  }
  if (forecastTempC !== undefined && openMeteoUrl && targetDate) {
    dataPoints.push({
      label: `Open-Meteo NWP forecast for ${icao} at ${targetDate} 12:00 UTC`,
      value: forecastTempC,
      unit: "°C",
      threshold: thresholdC,
      observedAt: new Date(ctx.nowMs).toISOString(),
      sourceUrl: openMeteoUrl,
    });
  }

  const fcstSentence =
    forecastTempC !== undefined && targetDate
      ? ` Open-Meteo NWP ensemble gridpoint at station coordinates (${latest.lat?.toFixed(2)}, ${latest.lon?.toFixed(2)}) forecasts ${forecastTempC.toFixed(1)}°C for ${targetDate} 12:00 UTC` +
        (thresholdC !== undefined ? ` (threshold: ${thresholdC}°C).` : ".")
      : "";

  const summary = `AviationWeather METAR for ${icao} reports ${latest.temp}°C at ${observedAt}${
    forecastTempC !== undefined && targetDate ? `; NWP forecast for ${targetDate} 12:00 UTC is ${forecastTempC.toFixed(1)}°C` : ""
  }.`;

  const note =
    `As of ${factDate} (${observedAt}): Official NOAA AviationWeather.gov METAR feed for ${icao} reports temperature ${latest.temp}°C` +
    (typeof latest.dewp === "number" ? `, dewpoint ${latest.dewp}°C` : "") +
    (latest.wxString ? `, weather "${latest.wxString}"` : "") +
    (latest.rawOb ? ` (raw: "${latest.rawOb.slice(0, 120)}").` : ".") +
    fcstSentence;

  const links = openMeteoUrl ? [metarUrl, openMeteoUrl] : [metarUrl];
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
    adapter: "aviation-weather",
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
