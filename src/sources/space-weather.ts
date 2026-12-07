import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import type { SourceAdapterContext } from "./noaa-hydrology.js";

interface SwpcKpRow {
  time_tag: string;
  Kp: number;
  a_running?: number;
  station_count?: number;
}

const KP_THRESHOLD_RE = /k-?index.*?(?:reach|at least|>=|≥|above)\s*([0-9]+(?:\.[0-9]+)?)/i;

export function matchesSpaceWeather(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return combined.includes("swpc.noaa.gov") || combined.includes("planetary k-index");
}

export function parseMaxForecastKp(forecastText: string): { maxForecastKp: number; issuedLine?: string } {
  const issuedMatch = forecastText.match(/^:Issued:\s*(.+)$/m);
  const kpValues: number[] = [];
  // Matches table rows like "00-03UT        2.33         3.67         4.67 (G1)"
  for (const line of forecastText.split(/\r?\n/)) {
    if (/^\d{2}-\d{2}UT\b/.test(line.trim())) {
      const nums = line.match(/\b\d+\.\d{2}\b/g);
      if (nums) {
        for (const n of nums) {
          const val = Number(n);
          if (Number.isFinite(val)) kpValues.push(val);
        }
      }
    }
  }
  return {
    maxForecastKp: kpValues.length > 0 ? Math.max(...kpValues) : 0,
    issuedLine: issuedMatch?.[1]?.trim(),
  };
}

export async function mineSpaceWeatherEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const kpUrl = "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json";
  const forecastUrl = "https://services.swpc.noaa.gov/text/3-day-forecast.txt";

  const [kpRes, fcstRes] = await Promise.all([
    ctx.fetchFn(kpUrl, {
      headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }),
    ctx.fetchFn(forecastUrl, {
      headers: { Accept: "text/plain", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }).catch(() => null),
  ]);

  if (!kpRes.ok) return null;
  const raw = (await kpRes.json()) as unknown;

  // SWPC serves either array of objects [{time_tag, Kp, ...}] or header-row matrix [["time_tag","Kp",...], ...]
  const rows: SwpcKpRow[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        const kp = Number(obj.Kp ?? obj.kp);
        if (typeof obj.time_tag === "string" && Number.isFinite(kp)) {
          rows.push({
            time_tag: obj.time_tag,
            Kp: kp,
            a_running: Number(obj.a_running) || undefined,
            station_count: Number(obj.station_count) || undefined,
          });
        }
      } else if (Array.isArray(item) && item.length >= 2 && item[0] !== "time_tag") {
        const kp = Number(item[1]);
        if (typeof item[0] === "string" && Number.isFinite(kp)) {
          rows.push({ time_tag: item[0], Kp: kp });
        }
      }
    }
  }
  if (rows.length === 0) return null;

  const thresholdKp = Number(market.question.match(KP_THRESHOLD_RE)?.[1] ?? "5.0");
  // Filter to recent window (last 72h / Dec 5+ if present)
  const windowRows = rows.slice(-24);
  const latest = windowRows[windowRows.length - 1]!;
  const maxObsRow = windowRows.reduce((best, r) => (r.Kp > best.Kp ? r : best), windowRows[0]!);

  let maxForecastKp = 0;
  let forecastIssued: string | undefined;
  let hasForecast = false;
  if (fcstRes && fcstRes.ok) {
    const txt = await fcstRes.text();
    const parsed = parseMaxForecastKp(txt);
    maxForecastKp = parsed.maxForecastKp;
    forecastIssued = parsed.issuedLine;
    hasForecast = maxForecastKp > 0;
  }

  const alreadyHit = maxObsRow.Kp >= thresholdKp;
  const forecastHits = maxForecastKp >= thresholdKp;
  const direction: EvidenceDirection = alreadyHit || forecastHits ? "YES" : "NO";
  const impliedYesProbability = alreadyHit
    ? 0.96
    : forecastHits
      ? 0.72
      : maxForecastKp >= thresholdKp - 0.7
        ? 0.35
        : 0.16;
  const confidence = alreadyHit ? 0.96 : hasForecast ? 0.8 : 0.68;

  const observedAt = latest.time_tag.endsWith("Z")
    ? latest.time_tag
    : `${latest.time_tag.replace(" ", "T")}Z`;
  const factDate = observedAt.slice(0, 10);

  const dataPoints: QuantDataPoint[] = [
    {
      label: "NOAA SWPC latest 3h Planetary K-index",
      value: Number(latest.Kp.toFixed(2)),
      unit: "Kp",
      threshold: thresholdKp,
      observedAt,
      sourceUrl: kpUrl,
    },
    {
      label: "NOAA SWPC peak observed 3h Kp in recent 72h window",
      value: Number(maxObsRow.Kp.toFixed(2)),
      unit: "Kp",
      threshold: thresholdKp,
      observedAt: maxObsRow.time_tag,
      sourceUrl: kpUrl,
    },
  ];
  if (hasForecast) {
    dataPoints.push({
      label: "NOAA SWPC 3-Day Forecast maximum predicted 3h Kp",
      value: Number(maxForecastKp.toFixed(2)),
      unit: "Kp",
      threshold: thresholdKp,
      observedAt: new Date(ctx.nowMs).toISOString(),
      sourceUrl: forecastUrl,
    });
  }

  const summary = `NOAA SWPC Planetary K-index latest 3h reading is Kp=${latest.Kp.toFixed(2)} (72h peak Kp=${maxObsRow.Kp.toFixed(2)} at ${maxObsRow.time_tag})${
    hasForecast ? `; 3-day forecast peaks at Kp=${maxForecastKp.toFixed(2)}` : ""
  }.`;

  const note =
    `As of ${factDate} (${observedAt}): Official NOAA Space Weather Prediction Center (SWPC) 3-hour Planetary K-index product ` +
    `reports latest Kp=${latest.Kp.toFixed(2)} and a 72-hour observed peak of Kp=${maxObsRow.Kp.toFixed(2)} at ${maxObsRow.time_tag} ` +
    `(market threshold: Kp >= ${thresholdKp.toFixed(2)}).` +
    (hasForecast
      ? ` Official NOAA SWPC 3-Day Forecast (issued ${forecastIssued ?? "latest"}) projects a maximum 3-hour Kp of ${maxForecastKp.toFixed(2)}.`
      : "");

  const links = hasForecast ? [kpUrl, forecastUrl] : [kpUrl];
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
    adapter: "noaa-space-weather",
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
