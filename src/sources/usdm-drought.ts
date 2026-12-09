import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import type { SourceAdapterContext } from "./noaa-hydrology.js";

const USDM_DATA_TABLES_URL = "https://droughtmonitor.unl.edu/DmData/DataTables.aspx";
const USDM_API_BASE =
  "https://usdmdataservices.unl.edu/api/StateStatistics/GetDroughtSeverityStatisticsByAreaPercent";
const USER_AGENT = "delphi-evidence-miner/0.1.0";
const LOOKBACK_DAYS = 35;

/**
 * Official 2-digit ANSI/Census FIPS codes for all 50 US states + District of Columbia + Puerto Rico.
 */
export const US_STATE_FIPS: Readonly<Record<string, string>> = {
  Alabama: "01",
  Alaska: "02",
  Arizona: "04",
  Arkansas: "05",
  California: "06",
  Colorado: "08",
  Connecticut: "09",
  Delaware: "10",
  "District of Columbia": "11",
  Florida: "12",
  Georgia: "13",
  Hawaii: "15",
  Idaho: "16",
  Illinois: "17",
  Indiana: "18",
  Iowa: "19",
  Kansas: "20",
  Kentucky: "21",
  Louisiana: "22",
  Maine: "23",
  Maryland: "24",
  Massachusetts: "25",
  Michigan: "26",
  Minnesota: "27",
  Mississippi: "28",
  Missouri: "29",
  Montana: "30",
  Nebraska: "31",
  Nevada: "32",
  "New Hampshire": "33",
  "New Jersey": "34",
  "New Mexico": "35",
  "New York": "36",
  "North Carolina": "37",
  "North Dakota": "38",
  Ohio: "39",
  Oklahoma: "40",
  Oregon: "41",
  Pennsylvania: "42",
  "Rhode Island": "44",
  "South Carolina": "45",
  "South Dakota": "46",
  Tennessee: "47",
  Texas: "48",
  Utah: "49",
  Vermont: "50",
  Virginia: "51",
  Washington: "53",
  "West Virginia": "54",
  Wisconsin: "55",
  Wyoming: "56",
  "Puerto Rico": "72",
};

const STATE_ABBR_TO_NAME: Readonly<Record<string, string>> = {
  AL: "Alabama",
  AK: "Alaska",
  AZ: "Arizona",
  AR: "Arkansas",
  CA: "California",
  CO: "Colorado",
  CT: "Connecticut",
  DE: "Delaware",
  DC: "District of Columbia",
  FL: "Florida",
  GA: "Georgia",
  HI: "Hawaii",
  ID: "Idaho",
  IL: "Illinois",
  IN: "Indiana",
  IA: "Iowa",
  KS: "Kansas",
  KY: "Kentucky",
  LA: "Louisiana",
  ME: "Maine",
  MD: "Maryland",
  MA: "Massachusetts",
  MI: "Michigan",
  MN: "Minnesota",
  MS: "Mississippi",
  MO: "Missouri",
  MT: "Montana",
  NE: "Nebraska",
  NV: "Nevada",
  NH: "New Hampshire",
  NJ: "New Jersey",
  NM: "New Mexico",
  NY: "New York",
  NC: "North Carolina",
  ND: "North Dakota",
  OH: "Ohio",
  OK: "Oklahoma",
  OR: "Oregon",
  PA: "Pennsylvania",
  RI: "Rhode Island",
  SC: "South Carolina",
  SD: "South Dakota",
  TN: "Tennessee",
  TX: "Texas",
  UT: "Utah",
  VT: "Vermont",
  VA: "Virginia",
  WA: "Washington",
  WV: "West Virginia",
  WI: "Wisconsin",
  WY: "Wyoming",
  PR: "Puerto Rico",
};

const FIPS_TO_STATE_NAME: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(US_STATE_FIPS).map(([name, fips]) => [fips, name]),
);

// Longest names first so "West Virginia" matches before "Virginia" and "District of Columbia" before "Columbia"
const STATE_NAME_MATCHERS: ReadonlyArray<{ name: string; fips: string; re: RegExp }> = [
  { name: "District of Columbia", fips: "11", re: /\b(?:washington,?\s*d\.?c\.?|district of columbia|d\.c\.)\b/i },
  ...Object.entries(US_STATE_FIPS)
    .sort((a, b) => b[0].length - a[0].length)
    .map(([name, fips]) => ({
      name,
      fips,
      re: new RegExp(`\\b${name.replace(/\s+/g, "\\s+")}\\b`, "i"),
    })),
];

export type UsdmDroughtLevelKey = "d0" | "d1" | "d2" | "d3" | "d4";

export interface UsdmDroughtLevel {
  key: UsdmDroughtLevelKey;
  label: string;
}

export interface UsdmThreshold {
  thresholdPct: number;
  isBelow: boolean;
}

interface UsdmStatRow {
  mapDateIso: string;
  mapDateMs: number;
  stateAbbreviation?: string;
  none?: number;
  d0: number;
  d1: number;
  d2: number;
  d3: number;
  d4: number;
}

export function formatUsdmDate(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const yyyy = String(d.getUTCFullYear());
  return `${mm}/${dd}/${yyyy}`;
}

export function extractUsdmStateFips(
  market: CompetitionMarket,
): { stateName: string; fips: string } | null {
  const primaryText = `${market.question} ${market.resolutionCriteria ?? ""}`;
  for (const entry of STATE_NAME_MATCHERS) {
    if (entry.re.test(primaryText)) {
      return { stateName: entry.name, fips: entry.fips };
    }
  }

  // Check explicit parenthetical or comma-prefixed 2-letter USPS abbreviation (e.g. "(IL)" or ", IL")
  const abbrMatch = primaryText.match(/(?:\(([A-Z]{2})\)|,\s*([A-Z]{2})\b)/);
  const abbr = abbrMatch?.[1] ?? abbrMatch?.[2];
  if (abbr && STATE_ABBR_TO_NAME[abbr]) {
    const stateName = STATE_ABBR_TO_NAME[abbr]!;
    return { stateName, fips: US_STATE_FIPS[stateName]! };
  }

  // Check dataSources for explicit aoi=<fips> or state name
  for (const src of market.dataSources) {
    const aoi = src.match(/[?&]aoi=(\d{2})\b/i)?.[1];
    if (aoi && FIPS_TO_STATE_NAME[aoi]) {
      return { stateName: FIPS_TO_STATE_NAME[aoi]!, fips: aoi };
    }
    for (const entry of STATE_NAME_MATCHERS) {
      if (entry.re.test(src)) {
        return { stateName: entry.name, fips: entry.fips };
      }
    }
  }

  return null;
}

export function extractUsdmDroughtLevel(question: string): UsdmDroughtLevel {
  const explicit = question.match(/\b(D[0-4])\s*\+?\b/i)?.[1]?.toLowerCase();
  if (explicit === "d0") return { key: "d0", label: "D0+" };
  if (explicit === "d1") return { key: "d1", label: "D1+" };
  if (explicit === "d2") return { key: "d2", label: "D2+" };
  if (explicit === "d3") return { key: "d3", label: "D3+" };
  if (explicit === "d4") return { key: "d4", label: "D4" };

  if (/\bexceptional drought\b/i.test(question)) return { key: "d4", label: "D4" };
  if (/\bextreme drought\b/i.test(question)) return { key: "d3", label: "D3+" };
  if (/\bsevere drought\b/i.test(question)) return { key: "d2", label: "D2+" };
  if (/\bmoderate drought\b/i.test(question)) return { key: "d1", label: "D1+" };
  if (/\babnormally dry\b/i.test(question)) return { key: "d0", label: "D0+" };

  return { key: "d2", label: "D2+" };
}

export function extractUsdmThresholdPct(question: string): UsdmThreshold | undefined {
  const match = question.match(/(\d+(?:\.\d+)?)\s*(?:%|percent)(\+)?/i);
  if (!match?.[1]) return undefined;
  const thresholdPct = Number(match[1]);
  if (!Number.isFinite(thresholdPct) || thresholdPct < 0 || thresholdPct > 100) return undefined;

  const hasPlus = Boolean(match[2]);
  const isBelow =
    !hasPlus &&
    (/\b(below|under|less than|at most|or less|or lower|stay under|fall below|remain below|remain under)\b/i.test(
      question,
    ) ||
      /[≤]|<=/.test(question));

  return { thresholdPct, isBelow };
}

export function matchesUsdmDrought(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  const hasUsdmSignal =
    combined.includes("droughtmonitor.unl.edu") ||
    combined.includes("usdmdataservices.unl.edu") ||
    /\busdm\b/i.test(combined) ||
    combined.includes("u.s. drought monitor") ||
    combined.includes("us drought monitor") ||
    /\bd[0-4]\+?\s+drought\b/i.test(combined);
  return hasUsdmSignal && extractUsdmStateFips(market) !== null;
}

function parseUsdmRows(payload: unknown): UsdmStatRow[] {
  if (!Array.isArray(payload)) return [];
  const rows: UsdmStatRow[] = [];
  for (const item of payload) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawDate = obj.mapDate ?? obj.MapDate;
    if (typeof rawDate !== "string" || !rawDate.trim()) continue;
    const trimmedDate = rawDate.trim();
    const withTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmedDate) ? trimmedDate : `${trimmedDate}Z`;
    const mapDateMs = Date.parse(withTz);
    if (!Number.isFinite(mapDateMs)) continue;

    const d0 = Number(obj.d0 ?? obj.D0);
    const d1 = Number(obj.d1 ?? obj.D1);
    const d2 = Number(obj.d2 ?? obj.D2);
    const d3 = Number(obj.d3 ?? obj.D3);
    const d4 = Number(obj.d4 ?? obj.D4);
    if (![d0, d1, d2, d3, d4].every((v) => Number.isFinite(v))) continue;

    const noneRaw = obj.none ?? obj.None;
    const noneVal = noneRaw !== undefined ? Number(noneRaw) : undefined;
    const abbrRaw = obj.stateAbbreviation ?? obj.StateAbbreviation;

    rows.push({
      mapDateIso: new Date(mapDateMs).toISOString(),
      mapDateMs,
      stateAbbreviation: typeof abbrRaw === "string" ? abbrRaw.toUpperCase() : undefined,
      none: noneVal !== undefined && Number.isFinite(noneVal) ? noneVal : undefined,
      d0,
      d1,
      d2,
      d3,
      d4,
    });
  }

  // Sort strictly descending by mapDate so index 0 is always the latest official map release
  rows.sort((a, b) => b.mapDateMs - a.mapDateMs);
  return rows;
}

function formatSignedPp(val: number): string {
  const fixed = Math.abs(val).toFixed(2);
  return val >= 0 ? `+${fixed}` : `-${fixed}`;
}

export async function mineUsdmDroughtEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const stateInfo = extractUsdmStateFips(market);
  if (!stateInfo) return null;

  const level = extractUsdmDroughtLevel(market.question);
  const threshold = extractUsdmThresholdPct(market.question);

  const startDate = formatUsdmDate(ctx.nowMs - LOOKBACK_DAYS * 86_400_000);
  const endDate = formatUsdmDate(ctx.nowMs);
  const apiUrl =
    `${USDM_API_BASE}?aoi=${stateInfo.fips}&startdate=${startDate}&enddate=${endDate}&statisticsType=1`;

  let payload: unknown;
  try {
    const res = await ctx.fetchFn(apiUrl, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
    if (!res.ok) return null;
    payload = await res.json();
  } catch {
    return null;
  }

  const rows = parseUsdmRows(payload);
  if (rows.length === 0) return null;

  const latest = rows[0]!;
  const prev = rows.length >= 2 ? rows[1]! : undefined;
  // 4-week comparison window (index 4 if 5 weekly releases exist, otherwise oldest available in 35-day window)
  const oldest = rows.length >= 2 ? rows[Math.min(rows.length - 1, 4)]! : undefined;

  const latestPct = Number(latest[level.key].toFixed(2));
  const prevPct = prev ? Number(prev[level.key].toFixed(2)) : undefined;
  const weeklyDelta =
    prevPct !== undefined ? Number((latestPct - prevPct).toFixed(2)) : undefined;

  const oldestPct = oldest ? Number(oldest[level.key].toFixed(2)) : undefined;
  const weeksSpanned =
    oldest && oldest !== latest
      ? Math.max(1, Math.round((latest.mapDateMs - oldest.mapDateMs) / (7 * 86_400_000)))
      : 0;
  const multiWeekDelta =
    oldestPct !== undefined && weeksSpanned > 0
      ? Number((latestPct - oldestPct).toFixed(2))
      : undefined;
  const avgWeeklyDelta =
    multiWeekDelta !== undefined && weeksSpanned > 0
      ? Number((multiWeekDelta / weeksSpanned).toFixed(2))
      : undefined;

  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = prev ? 0.78 : 0.7;

  if (threshold !== undefined) {
    const marginPct = Number((latestPct - threshold.thresholdPct).toFixed(2));
    const meetsYes = threshold.isBelow ? marginPct < 0 : marginPct >= 0;
    direction = meetsYes ? "YES" : "NO";

    const probForYes = threshold.isBelow
      ? 1 / (1 + Math.exp(marginPct * 0.35))
      : 1 / (1 + Math.exp(-marginPct * 0.35));
    impliedYesProbability = Number(Math.min(0.94, Math.max(0.06, probForYes)).toFixed(3));
    confidence = Number(
      Math.min(0.92, (prev ? 0.68 : 0.62) + Math.min(0.24, Math.abs(marginPct) * 0.03)).toFixed(3),
    );
  }

  const observedAt = latest.mapDateIso;
  const factDate = observedAt.slice(0, 10);
  const abbr = latest.stateAbbreviation ?? stateInfo.fips;

  const dataPoints: QuantDataPoint[] = [
    {
      label: `USDM ${stateInfo.stateName} (${abbr}) ${level.label} drought area percent (${factDate})`,
      value: latestPct,
      unit: "%",
      threshold: threshold?.thresholdPct,
      observedAt,
      sourceUrl: apiUrl,
    },
  ];

  if (prev && prevPct !== undefined && weeklyDelta !== undefined) {
    dataPoints.push({
      derived: true,
      label: `USDM ${stateInfo.stateName} ${level.label} 1-week change vs ${prev.mapDateIso.slice(0, 10)}`,
      value: formatSignedPp(weeklyDelta),
      unit: "pp/wk",
      observedAt,
      sourceUrl: apiUrl,
    });
  }

  if (oldest && oldestPct !== undefined && multiWeekDelta !== undefined && weeksSpanned >= 2) {
    dataPoints.push({
      derived: true,
      label: `USDM ${stateInfo.stateName} ${level.label} ${weeksSpanned}-week change since ${oldest.mapDateIso.slice(0, 10)}`,
      value: formatSignedPp(multiWeekDelta),
      unit: "pp",
      observedAt,
      sourceUrl: apiUrl,
    });
  }

  if (threshold !== undefined) {
    const marginPct = Number((latestPct - threshold.thresholdPct).toFixed(2));
    dataPoints.push({
      derived: true,
      label: `USDM ${level.label} gap vs ${threshold.thresholdPct}% threshold`,
      value: formatSignedPp(marginPct),
      unit: "pp",
      threshold: threshold.thresholdPct,
      observedAt,
      sourceUrl: apiUrl,
    });
  }

  const thresholdClause =
    threshold !== undefined
      ? ` (${formatSignedPp(latestPct - threshold.thresholdPct)} pp relative to the ${threshold.thresholdPct}% threshold)`
      : "";

  const prevClause =
    prev && prevPct !== undefined && weeklyDelta !== undefined
      ? ` Prior weekly map (${prev.mapDateIso.slice(0, 10)}) stood at ${prevPct.toFixed(2)}% (1-week delta: ${formatSignedPp(weeklyDelta)} pp).`
      : "";

  const trendClause =
    oldest && oldestPct !== undefined && multiWeekDelta !== undefined && avgWeeklyDelta !== undefined && weeksSpanned >= 2
      ? ` Over the ${weeksSpanned}-week window since ${oldest.mapDateIso.slice(0, 10)} (${oldestPct.toFixed(2)}%), ${level.label} area changed by ${formatSignedPp(multiWeekDelta)} pp (avg ${formatSignedPp(avgWeeklyDelta)} pp/week).`
      : "";

  const summary = `USDM ${stateInfo.stateName} (${abbr}) ${level.label} drought area is ${latestPct.toFixed(2)}% on ${factDate}${
    weeklyDelta !== undefined ? ` (1w ${formatSignedPp(weeklyDelta)} pp` : ""
  }${
    multiWeekDelta !== undefined && weeksSpanned >= 2
      ? `, ${weeksSpanned}w ${formatSignedPp(multiWeekDelta)} pp)`
      : weeklyDelta !== undefined
        ? ")"
        : ""
  }${threshold !== undefined ? ` vs ${threshold.thresholdPct}% threshold` : ""}.`;

  const note =
    `As of ${factDate} (${observedAt}): Official U.S. Drought Monitor (USDM) State Statistics API ` +
    `(statisticsType=1, cumulative area percent) for ${stateInfo.stateName} (${abbr}, FIPS ${stateInfo.fips}) ` +
    `reports ${level.label} drought coverage of ${latestPct.toFixed(2)}% on mapDate ${factDate}${thresholdClause}.` +
    `${prevClause}${trendClause}`;

  const links = [apiUrl, USDM_DATA_TABLES_URL];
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
    adapter: "usdm-drought",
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
