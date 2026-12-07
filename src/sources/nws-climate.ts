import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import { extractTargetDateIso, type SourceAdapterContext } from "./noaa-hydrology.js";

interface NwsPeriod {
  name: string;
  startTime: string;
  endTime: string;
  isDaytime: boolean;
  temperature: number;
  temperatureUnit: string;
  shortForecast?: string;
}

interface NwsForecastResponse {
  properties?: {
    generatedAt?: string;
    periods?: NwsPeriod[];
  };
}

interface UsgsVolcanoRow {
  volcano_name: string;
  vnum: string;
  sent_utc?: string;
  alert_level?: string;
  color_code?: string;
  notice_url?: string;
}

const TEMP_F_RE = /(\d+(?:\.\d+)?)\s*°?\s*F\b/i;

export function matchesNwsClimateOrVolcano(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (
    (combined.includes("central park") && combined.includes("weather.gov")) ||
    (combined.includes("kīlauea") || combined.includes("kilauea")) && combined.includes("usgs.gov")
  );
}

async function mineNycCentralParkClimate(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const forecastUrl = "https://api.weather.gov/gridpoints/OKX/33,37/forecast";
  const cliUrl = "https://forecast.weather.gov/product.php?site=NWS&product=CLI&issuedby=NYC";

  const res = await ctx.fetchFn(forecastUrl, {
    headers: {
      Accept: "application/geo+json, application/json",
      "User-Agent": "delphi-evidence-miner/0.1.0 (https://github.com/xgbtxy/delphi-evidence-miner)",
    },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as NwsForecastResponse;
  const periods = body.properties?.periods ?? [];
  if (periods.length === 0) return null;

  const targetDate = extractTargetDateIso(market.question);
  const thresholdMatch = market.question.match(TEMP_F_RE);
  const thresholdF = thresholdMatch?.[1] ? Number(thresholdMatch[1]) : undefined;
  const isBelow = /\b(below|under|or lower|≤|<=)\b/i.test(market.question);

  // Match all NWS forecast periods touching the target calendar date
  const targetPeriods = targetDate
    ? periods.filter((p) => p.startTime.startsWith(targetDate) || p.endTime.startsWith(targetDate))
    : periods.slice(0, 4);
  if (targetPeriods.length === 0) return null;

  const minPeriod = targetPeriods.reduce((best, p) => (p.temperature < best.temperature ? p : best), targetPeriods[0]!);
  const maxPeriod = targetPeriods.reduce((best, p) => (p.temperature > best.temperature ? p : best), targetPeriods[0]!);

  const observedAt = body.properties?.generatedAt ?? new Date(ctx.nowMs).toISOString();
  const factDate = observedAt.slice(0, 10);

  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = 0.78;
  if (thresholdF !== undefined) {
    const margin = minPeriod.temperature - thresholdF;
    const meetsYes = isBelow ? margin < 0 : margin >= 0;
    direction = meetsYes ? "YES" : "NO";
    const probYes = isBelow
      ? 1 / (1 + Math.exp(margin * 0.35))
      : 1 / (1 + Math.exp(-margin * 0.35));
    impliedYesProbability = Number(Math.min(0.92, Math.max(0.08, probYes)).toFixed(3));
    confidence = Number(Math.min(0.88, 0.7 + Math.min(0.18, Math.abs(margin) * 0.025)).toFixed(3));
  }

  const dataPoints: QuantDataPoint[] = [
    {
      label: `NWS OKX official forecast low for Central Park (${minPeriod.name})`,
      value: minPeriod.temperature,
      unit: `°${minPeriod.temperatureUnit}`,
      threshold: thresholdF,
      observedAt,
      sourceUrl: forecastUrl,
    },
    {
      label: `NWS OKX official forecast high (${maxPeriod.name})`,
      value: maxPeriod.temperature,
      unit: `°${maxPeriod.temperatureUnit}`,
      observedAt,
      sourceUrl: forecastUrl,
    },
  ];

  const summary = `Official NWS OKX forecast for Central Park NYC on ${targetDate ?? minPeriod.startTime.slice(0, 10)} projects minimum temperature ${minPeriod.temperature}°${minPeriod.temperatureUnit} (${minPeriod.name}, ${minPeriod.shortForecast ?? "NWS gridpoint"}).`;
  const note =
    `As of ${factDate} (${observedAt}): Official NOAA National Weather Service (OKX gridpoint 33,37 — Central Park NYC) ` +
    `forecasts a minimum temperature of ${minPeriod.temperature}°${minPeriod.temperatureUnit} during "${minPeriod.name}" ` +
    `(${minPeriod.startTime} to ${minPeriod.endTime}, conditions: ${minPeriod.shortForecast ?? "n/a"})` +
    (thresholdF !== undefined ? ` compared to the ${thresholdF}°F market threshold.` : ".");

  const links = [forecastUrl, cliUrl];
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "nws-climate",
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
    factFingerprint: computeFactFingerprint({
      marketAddress: market.address,
      direction,
      factDate,
      summary,
      links,
    }),
  };
}

async function mineUsgsKilaueaStatus(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const apiUrl = "https://volcanoes.usgs.gov/hans-public/api/volcano/getMonitoredVolcanoes";
  const updatesUrl = "https://www.usgs.gov/volcanoes/kilauea/volcano-updates";

  const res = await ctx.fetchFn(apiUrl, {
    headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const rows = (await res.json()) as UsgsVolcanoRow[];
  const kilauea = Array.isArray(rows)
    ? rows.find((r) => r.vnum === "332010" || /kilauea/i.test(r.volcano_name ?? ""))
    : undefined;
  if (!kilauea) return null;

  const nowIso = new Date(ctx.nowMs).toISOString();
  const observedAt = kilauea.sent_utc
    ? new Date(Date.parse(kilauea.sent_utc.replace(" ", "T") + "Z")).toISOString()
    : nowIso;
  const factDate = nowIso.slice(0, 10);
  const alert = (kilauea.alert_level ?? "UNKNOWN").toUpperCase();
  const color = (kilauea.color_code ?? "UNKNOWN").toUpperCase();

  // WARNING/RED indicates active fountaining/eruption; WATCH/ORANGE indicates elevated unrest/pause
  const direction: EvidenceDirection = alert === "WARNING" || color === "RED" ? "YES" : "NEUTRAL";
  const confidence = alert === "WARNING" ? 0.85 : 0.72;

  const summary = `USGS HVO official status for Kilauea (vnum 332010): alert_level=${alert}, color_code=${color}, last notice ${kilauea.sent_utc ?? observedAt}.`;
  const note =
    `As of ${factDate} (${nowIso}): Official USGS Volcano Hazards Program (HANS API, station vnum=332010 Kilauea) ` +
    `reports Alert Level ${alert} and Aviation Color Code ${color} (last HVO notice timestamp: ${kilauea.sent_utc ?? observedAt}).`;

  const links = [apiUrl];
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "usgs-volcano",
    direction,
    observedAt,
    factDate,
    summary,
    note,
    links,
    dataPoints: [
      {
        label: "USGS Kilauea Alert Level",
        value: alert,
        observedAt,
        sourceUrl: apiUrl,
      },
      {
        label: "USGS Kilauea Aviation Color Code",
        value: color,
        observedAt,
        sourceUrl: apiUrl,
      },
    ],
    sourceAuthority: "primary_official",
    confidence,
    factFingerprint: computeFactFingerprint({
      marketAddress: market.address,
      direction,
      factDate,
      summary,
      links,
    }),
  };
}

export async function mineNwsClimateOrVolcanoEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  if (combined.includes("central park") && combined.includes("weather.gov")) {
    return mineNycCentralParkClimate(market, ctx);
  }
  if ((combined.includes("kīlauea") || combined.includes("kilauea")) && combined.includes("usgs.gov")) {
    return mineUsgsKilaueaStatus(market, ctx);
  }
  return null;
}
