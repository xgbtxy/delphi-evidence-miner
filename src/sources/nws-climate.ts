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

interface NwsCliStation {
  cliCode: string;
  label: string;
  gridpoint: string; // e.g. "OKX/33,37"
  matchRe: RegExp;
}

const US_NWS_CLI_STATIONS: readonly NwsCliStation[] = [
  { cliCode: "NYC", label: "Central Park NYC", gridpoint: "OKX/33,37", matchRe: /\bcentral park\b|issuedby=nyc\b/i },
  { cliCode: "ORD", label: "Chicago O'Hare", gridpoint: "LOT/65,76", matchRe: /\bchicago\b|\bkord\b|issuedby=ord\b/i },
  { cliCode: "MIA", label: "Miami International", gridpoint: "MFL/109,50", matchRe: /\bmiami\b|\bkmia\b|issuedby=mia\b/i },
  { cliCode: "AUS", label: "Austin Bergstrom", gridpoint: "EWX/156,91", matchRe: /\baustin\b|\bkaus\b|issuedby=aus\b/i },
  { cliCode: "DEN", label: "Denver International", gridpoint: "BOU/62,60", matchRe: /\bdenver\b|\bkden\b|issuedby=den\b/i },
  { cliCode: "LAX", label: "Los Angeles", gridpoint: "LOX/154,44", matchRe: /\blos angeles\b|\bklax\b|issuedby=lax\b/i },
  { cliCode: "BOS", label: "Boston Logan", gridpoint: "BOX/71,90", matchRe: /\bboston\b|\bkbos\b|issuedby=bos\b/i },
  { cliCode: "ATL", label: "Atlanta Hartsfield", gridpoint: "FFC/50,86", matchRe: /\batlanta\b|\bkatl\b|issuedby=atl\b/i },
  { cliCode: "DFW", label: "Dallas/Fort Worth", gridpoint: "FWD/80,108", matchRe: /\bdallas\b|\bkdfw\b|issuedby=dfw\b/i },
  { cliCode: "PHX", label: "Phoenix Sky Harbor", gridpoint: "PSR/159,57", matchRe: /\bphoenix\b|\bkphx\b|issuedby=phx\b/i },
  { cliCode: "SEA", label: "Seattle-Tacoma", gridpoint: "SEW/124,67", matchRe: /\bseattle\b|\bksea\b|issuedby=sea\b/i },
  { cliCode: "DCA", label: "Washington Reagan National", gridpoint: "LWX/97,71", matchRe: /\bwashington\b|\bkdca\b|issuedby=dca\b/i },
  { cliCode: "PHL", label: "Philadelphia", gridpoint: "PHI/49,75", matchRe: /\bphiladelphia\b|\bkphl\b|issuedby=phl\b/i },
  { cliCode: "IAH", label: "Houston Intercontinental", gridpoint: "HGX/65,97", matchRe: /\bhouston\b|\bkiah\b|issuedby=iah\b/i },
];

export function matchNwsCliStation(market: CompetitionMarket): NwsCliStation | null {
  const combined = `${market.question} ${market.dataSources.join(" ")}`;
  return US_NWS_CLI_STATIONS.find((s) => s.matchRe.test(combined)) ?? null;
}

export function matchesNwsClimateOrVolcano(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  const isNwsStation =
    matchNwsCliStation(market) !== null &&
    (combined.includes("weather.gov") || combined.includes("nws") || TEMP_F_RE.test(market.question));
  return (
    isNwsStation ||
    ((combined.includes("kīlauea") || combined.includes("kilauea")) && combined.includes("usgs.gov"))
  );
}

async function mineNwsStationClimate(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
  station: NwsCliStation,
): Promise<EvidenceCandidate | null> {
  const forecastUrl = `https://api.weather.gov/gridpoints/${station.gridpoint}/forecast`;
  const cliUrl = `https://forecast.weather.gov/product.php?site=NWS&product=CLI&issuedby=${station.cliCode}`;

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
  const isMaxQuestion = /\b(high|maximum|max temp)\b/i.test(market.question) && !/\b(low|minimum|min temp)\b/i.test(market.question);

  // Match all NWS forecast periods touching the target calendar date
  const targetPeriods = targetDate
    ? periods.filter((p) => p.startTime.startsWith(targetDate) || p.endTime.startsWith(targetDate))
    : periods.slice(0, 4);
  if (targetPeriods.length === 0) return null;

  const minPeriod = targetPeriods.reduce((best, p) => (p.temperature < best.temperature ? p : best), targetPeriods[0]!);
  const maxPeriod = targetPeriods.reduce((best, p) => (p.temperature > best.temperature ? p : best), targetPeriods[0]!);
  const evalPeriod = isMaxQuestion ? maxPeriod : minPeriod;

  const observedAt = body.properties?.generatedAt ?? new Date(ctx.nowMs).toISOString();
  const factDate = observedAt.slice(0, 10);

  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = 0.78;
  if (thresholdF !== undefined) {
    const margin = evalPeriod.temperature - thresholdF;
    const meetsYes = isBelow ? margin < 0 : margin >= 0;
    direction = meetsYes ? "YES" : "NO";
    const probYes = isBelow
      ? 1 / (1 + Math.exp(margin * 0.35))
      : 1 / (1 + Math.exp(-margin * 0.35));
    impliedYesProbability = Number(Math.min(0.92, Math.max(0.08, probYes)).toFixed(3));
    confidence = Number(Math.min(0.88, 0.7 + Math.min(0.18, Math.abs(margin) * 0.025)).toFixed(3));
  }

  const metricWord = isMaxQuestion ? "maximum" : "minimum";
  const [wfo, grid] = station.gridpoint.split("/");
  const dataPoints: QuantDataPoint[] = [
    {
      label: `NWS ${wfo} official forecast ${isMaxQuestion ? "high" : "low"} for ${station.label} (${evalPeriod.name})`,
      value: evalPeriod.temperature,
      unit: `°${evalPeriod.temperatureUnit}`,
      threshold: thresholdF,
      observedAt,
      sourceUrl: forecastUrl,
    },
    {
      label: `NWS ${wfo} official forecast ${isMaxQuestion ? "low" : "high"} (${(isMaxQuestion ? minPeriod : maxPeriod).name})`,
      value: (isMaxQuestion ? minPeriod : maxPeriod).temperature,
      unit: `°${(isMaxQuestion ? minPeriod : maxPeriod).temperatureUnit}`,
      observedAt,
      sourceUrl: forecastUrl,
    },
  ];

  const summary = `Official NWS ${wfo} forecast for ${station.label} on ${targetDate ?? evalPeriod.startTime.slice(0, 10)} projects ${metricWord} temperature ${evalPeriod.temperature}°${evalPeriod.temperatureUnit} (${evalPeriod.name}, ${evalPeriod.shortForecast ?? "NWS gridpoint"}).`;
  const note =
    `As of ${factDate} (${observedAt}): Official NOAA National Weather Service (${wfo} gridpoint ${grid} — ${station.label}) ` +
    `forecasts a ${metricWord} temperature of ${evalPeriod.temperature}°${evalPeriod.temperatureUnit} during "${evalPeriod.name}" ` +
    `(${evalPeriod.startTime} to ${evalPeriod.endTime}, conditions: ${evalPeriod.shortForecast ?? "n/a"})` +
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

  // WARNING/RED indicates active fountaining/eruption; ADVISORY/NORMAL indicates low/stepped-down activity; WATCH/ORANGE indicates elevated unrest/pause
  const isErupting = alert === "WARNING" || color === "RED";
  const isQuiet =
    alert === "NORMAL" || alert === "ADVISORY" || color === "GREEN" || color === "YELLOW";
  const direction: EvidenceDirection = isErupting ? "YES" : isQuiet ? "NO" : "NEUTRAL";
  const impliedYesProbability = isErupting ? 0.88 : isQuiet ? 0.14 : undefined;
  const confidence = isErupting ? 0.88 : isQuiet ? 0.8 : 0.72;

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

export async function mineNwsClimateOrVolcanoEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const station = matchNwsCliStation(market);
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  if (station && (combined.includes("weather.gov") || combined.includes("nws") || TEMP_F_RE.test(market.question))) {
    return mineNwsStationClimate(market, ctx, station);
  }
  if ((combined.includes("kīlauea") || combined.includes("kilauea")) && combined.includes("usgs.gov")) {
    return mineUsgsKilaueaStatus(market, ctx);
  }
  return null;
}
