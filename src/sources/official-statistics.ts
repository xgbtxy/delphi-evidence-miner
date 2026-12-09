import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import type { SourceAdapterContext } from "./noaa-hydrology.js";

const USER_AGENT = "delphi-evidence-miner/0.1.0";
const CLEVELAND_FED_NOWCAST_URL =
  "https://www.clevelandfed.org/indicators-and-data/inflation-nowcasting";

const MONTH_NUM_MAP: Readonly<Record<string, { num: number; mCode: string; full: string }>> = {
  jan: { num: 1, mCode: "M01", full: "January" },
  january: { num: 1, mCode: "M01", full: "January" },
  feb: { num: 2, mCode: "M02", full: "February" },
  february: { num: 2, mCode: "M02", full: "February" },
  mar: { num: 3, mCode: "M03", full: "March" },
  march: { num: 3, mCode: "M03", full: "March" },
  apr: { num: 4, mCode: "M04", full: "April" },
  april: { num: 4, mCode: "M04", full: "April" },
  may: { num: 5, mCode: "M05", full: "May" },
  jun: { num: 6, mCode: "M06", full: "June" },
  june: { num: 6, mCode: "M06", full: "June" },
  jul: { num: 7, mCode: "M07", full: "July" },
  july: { num: 7, mCode: "M07", full: "July" },
  aug: { num: 8, mCode: "M08", full: "August" },
  august: { num: 8, mCode: "M08", full: "August" },
  sep: { num: 9, mCode: "M09", full: "September" },
  sept: { num: 9, mCode: "M09", full: "September" },
  september: { num: 9, mCode: "M09", full: "September" },
  oct: { num: 10, mCode: "M10", full: "October" },
  october: { num: 10, mCode: "M10", full: "October" },
  nov: { num: 11, mCode: "M11", full: "November" },
  november: { num: 11, mCode: "M11", full: "November" },
  dec: { num: 12, mCode: "M12", full: "December" },
  december: { num: 12, mCode: "M12", full: "December" },
};

interface FredMonthlyRow {
  year: number;
  monthNum: number;
  mCode: string;
  periodName: string;
  value: string;
}

const MONTH_FULL_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

export function parseFredMonthlyCsv(csv: string): FredMonthlyRow[] {
  const rows: FredMonthlyRow[] = [];
  for (const line of csv.trim().split(/\r?\n/)) {
    const [rawDate, rawVal] = line.split(",");
    const dm = rawDate?.match(/^(20\d{2})-(\d{2})-\d{2}$/);
    if (!dm?.[1] || !dm[2] || !rawVal || !/^-?\d+(?:\.\d+)?$/.test(rawVal.trim())) continue;
    const year = Number(dm[1]);
    const monthNum = Number(dm[2]);
    if (monthNum < 1 || monthNum > 12) continue;
    rows.push({
      year,
      monthNum,
      mCode: `M${String(monthNum).padStart(2, "0")}`,
      periodName: MONTH_FULL_NAMES[monthNum - 1]!,
      value: rawVal.trim(),
    });
  }
  return rows.sort((a, b) => b.year - a.year || b.monthNum - a.monthNum);
}

interface EurostatResponse {
  updated?: string;
  value?: Record<string, number>;
  id?: string[];
  size?: number[];
  dimension?: Record<
    string,
    {
      category?: {
        index?: Record<string, number>;
        label?: Record<string, string>;
      };
    }
  >;
}

interface SidraRow {
  V?: string;
  D2C?: string;
  D2N?: string;
  D3C?: string;
  D3N?: string;
}

interface BcbExpectativaResponse {
  value?: Array<{
    Indicador?: string;
    Data?: string;
    DataReferencia?: string;
    Media?: number;
    Mediana?: number;
    DesvioPadrao?: number;
  }>;
}

export function extractTargetMonthYear(
  question: string,
): { year: number; monthNum: number; mCode: string; fullMonth: string } | null {
  const m = question.match(
    /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(20\d{2})\b/i,
  );
  if (!m?.[1] || !m[2]) return null;
  const info = MONTH_NUM_MAP[m[1].toLowerCase()];
  if (!info) return null;
  return { year: Number(m[2]), monthNum: info.num, mCode: info.mCode, fullMonth: info.full };
}

function extractPercentThreshold(question: string): { threshold: number; isBelow: boolean } | undefined {
  const m = question.match(/(-?\d+(?:\.\d+)?)\s*%/);
  if (!m?.[1]) return undefined;
  const threshold = Number(m[1]);
  if (!Number.isFinite(threshold)) return undefined;
  const isBelow =
    /\b(below|under|less than|at most|or lower|stay under|fall below|≤|<=)\b/i.test(question) &&
    !/\b(or more|or higher|at least|above|≥|>=)\b/i.test(question);
  return { threshold, isBelow };
}

function isBlsMarket(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  if (combined.includes("bls.gov")) return true;
  if (
    /\b(us|u\.s\.)\b/i.test(combined) &&
    /\b(cpi|cpi-u|core cpi|nonfarm payroll|unemployment rate|ppi)\b/i.test(combined)
  ) {
    return true;
  }
  return /\bcpi-u\b/i.test(combined);
}

function selectFredBlsSeries(question: string): {
  fredId: string;
  blsId: string;
  label: string;
  kind: "pct_yoy" | "pct_mom" | "level";
} {
  const q = question.toLowerCase();
  if (q.includes("unemployment")) {
    return { fredId: "UNRATE", blsId: "LNS14000000", label: "US Unemployment Rate (SA)", kind: "level" };
  }
  if (q.includes("nonfarm payroll")) {
    return { fredId: "PAYEMS", blsId: "CES0000000001", label: "US Total Nonfarm Payrolls (thousands)", kind: "level" };
  }
  if (q.includes("ppi")) {
    return {
      fredId: "PPIFID",
      blsId: "WPSFD4",
      label: "US PPI Final Demand",
      kind: q.includes("12-month") || q.includes("yoy") ? "pct_yoy" : "pct_mom",
    };
  }
  const isMom = /\b(m\/m|mom|month-over-month|monthly)\b/i.test(q) && !/\b12-month|yoy|year-over-year\b/i.test(q);
  if (q.includes("core cpi") || q.includes("less food and energy")) {
    return { fredId: "CPILFENS", blsId: "CUUR0000SA0L1E", label: "US Core CPI-U (NSA)", kind: isMom ? "pct_mom" : "pct_yoy" };
  }
  if (q.includes("seasonally adjusted") && !q.includes("not seasonally adjusted")) {
    return { fredId: "CPIAUCSL", blsId: "CUSR0000SA0", label: "US All-Items CPI-U (SA)", kind: isMom ? "pct_mom" : "pct_yoy" };
  }
  return { fredId: "CPIAUCNS", blsId: "CUUR0000SA0", label: "US All-Items CPI-U (NSA)", kind: isMom ? "pct_mom" : "pct_yoy" };
}

export function parseClevelandFedCpiNowcast(
  html: string,
  monthFull: string,
  year: number,
): { mom?: number; yoy?: number } | null {
  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ");
  const rowRe = new RegExp(
    `${monthFull}\\s+${year}\\s+(-?\\d+\\.\\d+)\\s+(-?\\d+\\.\\d+)\\s+(-?\\d+\\.\\d+)\\s+(-?\\d+\\.\\d+)`,
    "gi",
  );
  const matches = [...text.matchAll(rowRe)];
  if (matches.length === 0) return null;
  // First table is month-over-month (CPI, Core CPI, PCE, Core PCE); second table is year-over-year.
  const mom = matches[0]?.[1] ? Number(matches[0][1]) : undefined;
  const yoy = matches[1]?.[1] ? Number(matches[1][1]) : undefined;
  if (mom === undefined && yoy === undefined) return null;
  return { mom, yoy };
}

async function mineBlsStatistics(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const series = selectFredBlsSeries(market.question);
  const target = extractTargetMonthYear(market.question);
  const threshold = extractPercentThreshold(market.question);
  const startYear = target ? Math.min(target.year - 2, 2024) : 2024;
  // Use compact FRED CSV (mirrored BLS data, ~600 B, HTTP 200 without Akamai crawler blocking).
  const apiUrl = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${series.fredId}&cosd=${startYear}-01-01`;

  const res = await ctx.fetchFn(apiUrl, {
    headers: { Accept: "text/csv, text/plain;q=0.9", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const rows = parseFredMonthlyCsv(await res.text());
  if (rows.length === 0) return null;

  const findRow = (yr: number, mCode: string): FredMonthlyRow | undefined =>
    rows.find((r) => r.year === yr && r.mCode === mCode);

  const latest = rows[0]!;
  const latestVal = Number(latest.value);
  const targetRow = target ? findRow(target.year, target.mCode) : undefined;
  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);

  let measuredValue: number | undefined;
  let targetPublished = false;
  let nowcastNote = "";
  let nowcastVal: number | undefined;

  if (targetRow && target) {
    targetPublished = true;
    const val = Number(targetRow.value);
    if (series.kind === "level") {
      measuredValue = val;
    } else if (series.kind === "pct_yoy") {
      const prevYr = findRow(target.year - 1, target.mCode);
      if (prevYr) measuredValue = Number((((val / Number(prevYr.value)) - 1) * 100).toFixed(1));
    } else {
      const prevM = target.monthNum === 1 ? findRow(target.year - 1, "M12") : findRow(target.year, `M${String(target.monthNum - 1).padStart(2, "0")}`);
      if (prevM) measuredValue = Number((((val / Number(prevM.value)) - 1) * 100).toFixed(1));
    }
  } else if (series.fredId.includes("CPI") && target) {
    // Check Cleveland Fed Inflation Nowcast for unpublished US CPI target month
    try {
      const cfRes = await ctx.fetchFn(CLEVELAND_FED_NOWCAST_URL, {
        headers: { Accept: "text/html", "User-Agent": USER_AGENT },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, 5500)),
      });
      if (cfRes.ok) {
        const cfHtml = await cfRes.text();
        const nc = parseClevelandFedCpiNowcast(cfHtml, target.fullMonth, target.year);
        if (nc) {
          nowcastVal = series.kind === "pct_mom" ? nc.mom : nc.yoy;
          if (nowcastVal !== undefined) {
            nowcastNote = ` Cleveland Fed Inflation Nowcasting places ${target.fullMonth} ${target.year} headline CPI at ${nowcastVal.toFixed(2)}% ${series.kind === "pct_mom" ? "MoM" : "YoY"}.`;
          }
        }
      }
    } catch {
      // Optional cross-source enrichment
    }
  }

  // Carry-over comparison: e.g. latest published CPI vs prior-year target month
  let preCarryoverYoy: number | undefined;
  if (!targetPublished && target && series.kind === "pct_yoy") {
    const baseYrRow = findRow(target.year - 1, target.mCode);
    if (baseYrRow) {
      preCarryoverYoy = Number((((latestVal / Number(baseYrRow.value)) - 1) * 100).toFixed(2));
    }
  }

  const evalVal = measuredValue ?? nowcastVal;
  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = targetPublished ? 0.98 : 0.72;

  if (threshold !== undefined && evalVal !== undefined) {
    const margin = evalVal - threshold.threshold;
    const meetsYes = threshold.isBelow ? margin < 0 : margin >= 0;
    direction = meetsYes ? "YES" : "NO";
    if (targetPublished) {
      impliedYesProbability = meetsYes ? 0.98 : 0.02;
    } else {
      const probYes = threshold.isBelow
        ? 1 / (1 + Math.exp(margin * 3.5))
        : 1 / (1 + Math.exp(-margin * 3.5));
      impliedYesProbability = Number(Math.min(0.92, Math.max(0.08, probYes)).toFixed(3));
      confidence = Number(Math.min(0.86, 0.65 + Math.min(0.2, Math.abs(margin) * 0.4)).toFixed(3));
    }
  }

  const dataPoints: QuantDataPoint[] = [
    {
      label: `${series.label} (${targetPublished && targetRow ? `${targetRow.periodName} ${targetRow.year}` : `${latest.periodName} ${latest.year}`})`,
      value: targetPublished && targetRow ? Number(targetRow.value) : latestVal,
      observedAt: nowIso,
      sourceUrl: apiUrl,
    },
  ];
  if (preCarryoverYoy !== undefined) {
    dataPoints.push({
      derived: true,
      label: `Pre-release carry-over vs ${target!.fullMonth} ${target!.year - 1}`,
      value: preCarryoverYoy,
      unit: "%",
      threshold: threshold?.threshold,
      observedAt: nowIso,
      sourceUrl: apiUrl,
    });
  }
  if (nowcastVal !== undefined) {
    dataPoints.push({
      label: `Cleveland Fed ${target?.fullMonth ?? "target"} CPI nowcast`,
      value: Number(nowcastVal.toFixed(2)),
      unit: "%",
      threshold: threshold?.threshold,
      observedAt: nowIso,
      sourceUrl: CLEVELAND_FED_NOWCAST_URL,
    });
  }

  const summary = targetPublished && measuredValue !== undefined
    ? `FRED/BLS ${series.fredId} (${series.blsId}) reports ${target!.fullMonth} ${target!.year} ${series.label} at ${measuredValue}${series.kind === "level" ? "" : "%"}.`
    : `FRED/BLS ${series.fredId} (${series.blsId}) latest index is ${latestVal} (${latest.periodName} ${latest.year})${
        preCarryoverYoy !== undefined ? `, ${preCarryoverYoy.toFixed(2)}% vs ${target!.fullMonth} ${target!.year - 1}` : ""
      }.${nowcastNote}`;

  const note =
    `As of ${factDate} (${nowIso}): Official St. Louis Fed FRED mirror of BLS series ${series.blsId} (${series.fredId}) ` +
    `reports ${latest.periodName} ${latest.year} value=${latest.value}` +
    (targetPublished && measuredValue !== undefined
      ? ` and target ${target!.fullMonth} ${target!.year} published reading=${measuredValue}${series.kind === "level" ? "" : "%"} (threshold: ${threshold?.threshold ?? "n/a"}%).`
      : `.${
          preCarryoverYoy !== undefined && target
            ? ` Relative to ${target.fullMonth} ${target.year - 1} (${findRow(target.year - 1, target.mCode)?.value}), pre-release carry-over stands at ${preCarryoverYoy.toFixed(2)}%.`
            : ""
        }${nowcastNote}`);

  const links =
    nowcastVal !== undefined ? [apiUrl, CLEVELAND_FED_NOWCAST_URL] : [apiUrl];
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "official-statistics",
    direction,
    observedAt: nowIso,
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

function isEurostatMarket(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (
    combined.includes("ec.europa.eu/eurostat") ||
    combined.includes("eurostat") ||
    (/\b(euro area|eurozone|eu)\b/i.test(combined) && /\b(hicp|inflation|unemployment)\b/i.test(combined))
  );
}

function extractEuroGeo(question: string): string {
  const q = question.toLowerCase();
  if (q.includes("germany")) return "DE";
  if (q.includes("france")) return "FR";
  if (q.includes("italy")) return "IT";
  if (q.includes("spain")) return "ES";
  if (q.includes("eu27") || q.includes("european union")) return "EU27_2020";
  return "EA20";
}

async function mineEurostatStatistics(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const geo = extractEuroGeo(market.question);
  const isUnemp = /unemployment/i.test(market.question);
  const isMom = /\b(m\/m|mom|monthly)\b/i.test(market.question) && !/\bannual|yoy|12-month\b/i.test(market.question);
  const unit = isUnemp ? "PC_ACT" : isMom ? "PCH_M1" : "PCH_M12";
  const apiUrl = isUnemp
    ? `https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/une_rt_m?geo=${geo}&sex=T&age=TOTAL&unit=PC_ACT&s_adj=SA&lastTimePeriod=3`
    : `https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/teicp000?geo=${geo}&unit=${unit}&lastTimePeriod=3`;

  const res = await ctx.fetchFn(apiUrl, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as EurostatResponse;
  const timeIdx = body.dimension?.time?.category?.index;
  const vals = body.value;
  if (!timeIdx || !vals) return null;

  const series = Object.entries(timeIdx)
    .map(([period, idx]) => ({ period, value: vals[String(idx)] }))
    .filter((x): x is { period: string; value: number } => typeof x.value === "number" && Number.isFinite(x.value))
    .sort((a, b) => a.period.localeCompare(b.period));
  if (series.length === 0) return null;

  const latest = series[series.length - 1]!;
  const target = extractTargetMonthYear(market.question);
  const targetPeriod = target ? `${target.year}-${String(target.monthNum).padStart(2, "0")}` : undefined;
  const targetPoint = targetPeriod ? series.find((s) => s.period === targetPeriod) : undefined;
  const threshold = extractPercentThreshold(market.question);
  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);

  const evalPoint = targetPoint ?? latest;
  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = targetPoint ? 0.98 : 0.72;
  if (threshold) {
    const margin = evalPoint.value - threshold.threshold;
    const meetsYes = threshold.isBelow ? margin < 0 : margin >= 0;
    direction = meetsYes ? "YES" : "NO";
    if (targetPoint) {
      impliedYesProbability = meetsYes ? 0.98 : 0.02;
    } else {
      const probYes = threshold.isBelow
        ? 1 / (1 + Math.exp(margin * 2.5))
        : 1 / (1 + Math.exp(-margin * 2.5));
      impliedYesProbability = Number(Math.min(0.88, Math.max(0.12, probYes)).toFixed(3));
    }
  }

  const labelName = isUnemp ? "Unemployment Rate (SA)" : "HICP All-Items";
  const summary = `Eurostat ${geo} ${labelName} (${unit}) reports ${evalPoint.value}% for ${evalPoint.period}.`;
  const note =
    `As of ${factDate} (${nowIso}): Official Eurostat Dissemination API (${isUnemp ? "une_rt_m" : "teicp000"}, geo=${geo}, unit=${unit}) ` +
    `reports ${evalPoint.period} = ${evalPoint.value}% (updated ${body.updated ?? "latest"})` +
    (threshold ? ` vs ${threshold.threshold}% threshold.` : ".");
  const links = [apiUrl];
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "official-statistics",
    direction,
    observedAt: nowIso,
    factDate,
    summary,
    note,
    links,
    dataPoints: [
      {
        label: `Eurostat ${geo} ${labelName} (${evalPoint.period})`,
        value: evalPoint.value,
        unit: "%",
        threshold: threshold?.threshold,
        observedAt: nowIso,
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

function isBrazilMacroMarket(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (
    /\bipca\b/i.test(combined) &&
    (combined.includes("ibge.gov.br") ||
      combined.includes("apisidra.ibge.gov.br") ||
      combined.includes("brazil"))
  );
}

async function mineBrazilIpca(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  if (!/\bipca\b/i.test(market.question)) return null;
  const target = extractTargetMonthYear(market.question);
  const threshold = extractPercentThreshold(market.question);
  const sidraUrl = "https://apisidra.ibge.gov.br/values/t/1737/n1/all/v/63/p/last%203";
  const refParam = target ? `${String(target.monthNum).padStart(2, "0")}/${target.year}` : undefined;
  const bcbUrl = refParam
    ? `https://olinda.bcb.gov.br/olinda/servico/Expectativas/versao/v1/odata/ExpectativaMercadoMensais?$filter=Indicador%20eq%20%27IPCA%27%20and%20DataReferencia%20eq%20%27${encodeURIComponent(refParam)}%27%20and%20baseCalculo%20eq%201&$orderby=Data%20desc&$top=3&$format=json`
    : undefined;

  const [sidraRes, bcbRes] = await Promise.all([
    ctx.fetchFn(sidraUrl, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }),
    bcbUrl
      ? ctx.fetchFn(bcbUrl, {
          headers: { Accept: "application/json", "User-Agent": USER_AGENT },
          signal: AbortSignal.timeout(ctx.timeoutMs),
        }).catch(() => null)
      : Promise.resolve(null),
  ]);
  if (!sidraRes.ok) return null;
  const sidraRows = (await sidraRes.json()) as SidraRow[];
  const dataRows = Array.isArray(sidraRows)
    ? sidraRows.filter((r) => r.D3C && /^\d{6}$/.test(r.D3C) && r.V && /^-?\d+(?:\.\d+)?$/.test(r.V))
    : [];
  if (dataRows.length === 0) return null;

  const latest = dataRows[dataRows.length - 1]!;
  const targetCode = target ? `${target.year}${String(target.monthNum).padStart(2, "0")}` : undefined;
  const publishedTarget = targetCode ? dataRows.find((r) => r.D3C === targetCode) : undefined;

  let bcbMedian: number | undefined;
  let bcbDate: string | undefined;
  if (bcbRes && bcbRes.ok) {
    try {
      const bcb = (await bcbRes.json()) as BcbExpectativaResponse;
      const row = bcb.value?.[0];
      if (row && typeof row.Mediana === "number" && Number.isFinite(row.Mediana)) {
        bcbMedian = row.Mediana;
        bcbDate = row.Data;
      }
    } catch {
      // Optional BCB Focus median
    }
  }

  const evalVal = publishedTarget ? Number(publishedTarget.V) : bcbMedian;
  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = publishedTarget ? 0.98 : 0.76;

  if (threshold && evalVal !== undefined) {
    const margin = evalVal - threshold.threshold;
    const meetsYes = threshold.isBelow ? margin < 0 : margin >= 0;
    direction = meetsYes ? "YES" : "NO";
    if (publishedTarget) {
      impliedYesProbability = meetsYes ? 0.98 : 0.02;
    } else {
      const probYes = threshold.isBelow
        ? 1 / (1 + Math.exp(margin * 8))
        : 1 / (1 + Math.exp(-margin * 8));
      impliedYesProbability = Number(Math.min(0.9, Math.max(0.1, probYes)).toFixed(3));
    }
  }

  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);
  const links = bcbUrl && bcbMedian !== undefined ? [sidraUrl, bcbUrl] : [sidraUrl];

  const dataPoints: QuantDataPoint[] = [
    {
      label: `IBGE SIDRA IPCA monthly % (${publishedTarget ? publishedTarget.D3N : latest.D3N})`,
      value: publishedTarget ? Number(publishedTarget.V) : Number(latest.V),
      unit: "%",
      threshold: threshold?.threshold,
      observedAt: nowIso,
      sourceUrl: sidraUrl,
    },
  ];
  if (bcbMedian !== undefined && bcbUrl) {
    dataPoints.push({
      label: `BCB Focus IPCA median expectation (${refParam})`,
      value: bcbMedian,
      unit: "%",
      threshold: threshold?.threshold,
      observedAt: bcbDate ? `${bcbDate}T00:00:00Z` : nowIso,
      sourceUrl: bcbUrl,
    });
  }

  const summary = publishedTarget
    ? `IBGE SIDRA t/1737 published ${publishedTarget.D3N} IPCA monthly change at ${publishedTarget.V}%.`
    : `IBGE SIDRA latest IPCA is ${latest.V}% (${latest.D3N})${
        bcbMedian !== undefined ? `; BCB Focus median for ${refParam} is ${bcbMedian}%` : ""
      }.`;
  const note =
    `As of ${factDate} (${nowIso}): Official IBGE SIDRA API (Table 1737, Variable 63 monthly IPCA %) reports ` +
    `${latest.D3N}=${latest.V}%` +
    (publishedTarget ? ` and target ${publishedTarget.D3N}=${publishedTarget.V}%` : "") +
    (bcbMedian !== undefined ? `. Official Banco Central do Brasil Focus API (${bcbDate}) reports median expectation=${bcbMedian}% for ${refParam}` : "") +
    (threshold ? ` (threshold: ${threshold.threshold}%).` : ".");

  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "official-statistics",
    direction,
    observedAt: nowIso,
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

export function matchesOfficialStatistics(market: CompetitionMarket): boolean {
  return isBlsMarket(market) || isEurostatMarket(market) || isBrazilMacroMarket(market);
}

export async function mineOfficialStatisticsEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  if (isBlsMarket(market)) return mineBlsStatistics(market, ctx);
  if (isEurostatMarket(market)) return mineEurostatStatistics(market, ctx);
  if (isBrazilMacroMarket(market)) return mineBrazilIpca(market, ctx);
  return null;
}
