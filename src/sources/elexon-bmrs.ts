import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import type { SourceAdapterContext } from "./noaa-hydrology.js";

const ELEXON_NDF_URL = "https://data.elexon.co.uk/bmrs/api/v1/datasets/NDF?format=json";
const ELEXON_INDO_URL = "https://data.elexon.co.uk/bmrs/api/v1/datasets/INDO?format=json";
const ELEXON_ITSDO_URL = "https://data.elexon.co.uk/bmrs/api/v1/datasets/ITSDO?format=json";

const USER_AGENT = "delphi-evidence-miner/0.1.0";

const MONTH_MAP: Readonly<Record<string, string>> = {
  jan: "01",
  feb: "02",
  mar: "03",
  apr: "04",
  may: "05",
  jun: "06",
  jul: "07",
  aug: "08",
  sep: "09",
  oct: "10",
  nov: "11",
  dec: "12",
};

interface ElexonDemandRow {
  dataset?: string;
  demand: number;
  publishTime?: string;
  startTime?: string;
  settlementDate?: string;
  settlementPeriod?: number;
  boundary?: string;
}

export type ElexonMetric = "INDO" | "ITSDO";

export interface ElexonThreshold {
  thresholdMw: number;
  isBelow: boolean;
}

function normalizeIsoTimestamp(raw: string | undefined, fallbackMs: number): string {
  if (!raw || typeof raw !== "string") {
    return new Date(fallbackMs).toISOString();
  }
  const trimmed = raw.trim();
  const withTz = /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed) ? trimmed : `${trimmed}Z`;
  const parsed = Date.parse(withTz);
  if (!Number.isFinite(parsed)) {
    return new Date(fallbackMs).toISOString();
  }
  return new Date(parsed).toISOString();
}

function extractRawRows(payload: unknown): Record<string, unknown>[] {
  if (Array.isArray(payload)) {
    return payload.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"));
  }
  if (payload && typeof payload === "object") {
    const data = (payload as Record<string, unknown>).data;
    if (Array.isArray(data)) {
      return data.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"));
    }
  }
  return [];
}

function parseDemandRows(payload: unknown): ElexonDemandRow[] {
  const rawRows = extractRawRows(payload);
  const rows: ElexonDemandRow[] = [];
  for (const obj of rawRows) {
    const demandVal = Number(
      obj.demand ?? obj.initialDemandOutturn ?? obj.initialTransmissionSystemDemandOutturn,
    );
    if (!Number.isFinite(demandVal)) continue;

    const settlementDate =
      typeof obj.settlementDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(obj.settlementDate)
        ? obj.settlementDate.slice(0, 10)
        : typeof obj.startTime === "string" && /^\d{4}-\d{2}-\d{2}/.test(obj.startTime)
          ? obj.startTime.slice(0, 10)
          : undefined;

    const periodRaw = obj.settlementPeriod;
    const settlementPeriod =
      typeof periodRaw === "number" && Number.isFinite(periodRaw)
        ? periodRaw
        : typeof periodRaw === "string" && /^\d+$/.test(periodRaw)
          ? Number(periodRaw)
          : undefined;

    rows.push({
      dataset: typeof obj.dataset === "string" ? obj.dataset : undefined,
      demand: demandVal,
      publishTime: typeof obj.publishTime === "string" ? obj.publishTime : undefined,
      startTime: typeof obj.startTime === "string" ? obj.startTime : undefined,
      settlementDate,
      settlementPeriod,
      boundary: typeof obj.boundary === "string" ? obj.boundary : undefined,
    });
  }
  return rows;
}

function inferYearForMonth(monthNum: number, nowMs: number): number {
  const now = new Date(nowMs);
  const currentYear = now.getUTCFullYear();
  const currentMonth = now.getUTCMonth() + 1;
  // Handle December -> January year boundary (e.g., on Dec 28 asking about Jan 3)
  if (currentMonth === 12 && monthNum === 1) return currentYear + 1;
  if (currentMonth === 1 && monthNum === 12) return currentYear - 1;
  return currentYear;
}

export function extractElexonTargetDate(question: string, nowMs: number): string | null {
  const iso = question.match(/\b(20\d{2}-\d{2}-\d{2})\b/)?.[1];
  if (iso) return iso;

  // Month Day, Year (e.g. "Dec 10, 2026" or "December 10 2026")
  const mdy = question.match(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(20\d{2})\b/i,
  );
  if (mdy?.[1] && mdy[2] && mdy[3]) {
    const mm = MONTH_MAP[mdy[1].slice(0, 3).toLowerCase()];
    const day = Number(mdy[2]);
    if (mm && day >= 1 && day <= 31) {
      return `${mdy[3]}-${mm}-${String(day).padStart(2, "0")}`;
    }
  }

  // Day Month Year (e.g. "10 Dec 2026")
  const dmy = question.match(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?,?\s+(20\d{2})\b/i,
  );
  if (dmy?.[1] && dmy[2] && dmy[3]) {
    const mm = MONTH_MAP[dmy[2].slice(0, 3).toLowerCase()];
    const day = Number(dmy[1]);
    if (mm && day >= 1 && day <= 31) {
      return `${dmy[3]}-${mm}-${String(day).padStart(2, "0")}`;
    }
  }

  // Month Day without year (e.g. "Dec 9" / "Dec 10")
  const md = question.match(
    /\b(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i,
  );
  if (md?.[1] && md[2]) {
    const mm = MONTH_MAP[md[1].slice(0, 3).toLowerCase()];
    const day = Number(md[2]);
    if (mm && day >= 1 && day <= 31) {
      const year = inferYearForMonth(Number(mm), nowMs);
      return `${year}-${mm}-${String(day).padStart(2, "0")}`;
    }
  }

  // Day Month without year (e.g. "10 Dec")
  const dm = question.match(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\.?\b/i,
  );
  if (dm?.[1] && dm[2]) {
    const mm = MONTH_MAP[dm[2].slice(0, 3).toLowerCase()];
    const day = Number(dm[1]);
    if (mm && day >= 1 && day <= 31) {
      const year = inferYearForMonth(Number(mm), nowMs);
      return `${year}-${mm}-${String(day).padStart(2, "0")}`;
    }
  }

  return null;
}

export function extractElexonMetric(market: CompetitionMarket): ElexonMetric {
  if (/\bitsdo\b/i.test(market.question)) return "ITSDO";
  if (/\bindo\b/i.test(market.question)) return "INDO";
  const rest = `${market.resolutionCriteria ?? ""} ${market.dataSources.join(" ")}`;
  if (/\bitsdo\b/i.test(rest)) return "ITSDO";
  return "INDO";
}

export function extractElexonThresholdMw(question: string): ElexonThreshold | undefined {
  const match = question.match(/\b(\d{1,3}(?:,\d{3})*(?:\.\d+)?|\d+(?:\.\d+)?)\s*mw(\+)?/i);
  if (!match?.[1]) return undefined;
  const parsed = Number(match[1].replace(/,/g, ""));
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;

  const hasPlus = Boolean(match[2]);
  const isBelow =
    !hasPlus &&
    (/\b(below|under|less than|at most|or lower|stay under|fall below|remain below|remain under)\b/i.test(
      question,
    ) ||
      /[≤]|<=/.test(question));

  return { thresholdMw: parsed, isBelow };
}

export function matchesElexonBmrs(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  if (combined.includes("elexon") || combined.includes("bmrs.elexon.co.uk")) {
    return true;
  }
  if (/\bgb\s+indo\b/i.test(combined) || /\bitsdo\b/i.test(combined)) {
    return true;
  }
  if (/\bindo\b/i.test(combined) && /\b(mw|demand|gb|uk|bmrs|national grid)\b/i.test(combined)) {
    return true;
  }
  if (combined.includes("national demand") && /\bmw\b/i.test(combined)) {
    return true;
  }
  return false;
}

function rowTimestampMs(row: ElexonDemandRow): number {
  const primary = row.startTime ?? row.publishTime;
  if (primary) {
    const ms = Date.parse(/([zZ]|[+-]\d{2}:?\d{2})$/.test(primary) ? primary : `${primary}Z`);
    if (Number.isFinite(ms)) return ms;
  }
  if (row.settlementDate) {
    const base = Date.parse(`${row.settlementDate}T00:00:00Z`);
    if (Number.isFinite(base)) {
      return base + ((row.settlementPeriod ?? 1) - 1) * 30 * 60_000;
    }
  }
  return 0;
}

function publishTimestampMs(row: ElexonDemandRow): number {
  if (!row.publishTime) return 0;
  const ts = Date.parse(
    /([zZ]|[+-]\d{2}:?\d{2})$/.test(row.publishTime) ? row.publishTime : `${row.publishTime}Z`,
  );
  return Number.isFinite(ts) ? ts : 0;
}

/**
 * Deduplicates NDF rows by (settlementDate, settlementPeriod) keeping the latest publishTime revision,
 * after filtering strictly to GB national boundary ("N").
 */
function selectLatestNationalNdfRows(rows: ElexonDemandRow[]): ElexonDemandRow[] {
  const nationalRows = rows.filter((r) => r.boundary?.toUpperCase() === "N");
  if (nationalRows.length === 0) return [];

  const latestBySlot = new Map<string, ElexonDemandRow>();
  for (let i = 0; i < nationalRows.length; i++) {
    const row = nationalRows[i]!;
    const key =
      row.settlementDate && row.settlementPeriod !== undefined
        ? `${row.settlementDate}#${row.settlementPeriod}`
        : row.startTime
          ? `t#${row.startTime}`
          : `idx#${i}`;
    const existing = latestBySlot.get(key);
    if (!existing || publishTimestampMs(row) >= publishTimestampMs(existing)) {
      latestBySlot.set(key, row);
    }
  }
  return [...latestBySlot.values()];
}

async function fetchJsonSafe(
  url: string,
  ctx: SourceAdapterContext,
): Promise<{ ok: boolean; payload: unknown }> {
  try {
    const res = await ctx.fetchFn(url, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
    if (!res.ok) return { ok: false, payload: null };
    const payload: unknown = await res.json();
    return { ok: true, payload };
  } catch {
    return { ok: false, payload: null };
  }
}

function formatMw(val: number): string {
  return Math.round(val).toLocaleString("en-US");
}

function formatSignedMw(val: number): string {
  const rounded = Math.round(val);
  const absFormatted = Math.abs(rounded).toLocaleString("en-US");
  return rounded >= 0 ? `+${absFormatted}` : `-${absFormatted}`;
}

export async function mineElexonBmrsEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const metric = extractElexonMetric(market);
  const outturnUrl = metric === "ITSDO" ? ELEXON_ITSDO_URL : ELEXON_INDO_URL;
  const targetDate = extractElexonTargetDate(market.question, ctx.nowMs);
  const threshold = extractElexonThresholdMw(market.question);

  const [ndfResp, outturnResp] = await Promise.all([
    fetchJsonSafe(ELEXON_NDF_URL, ctx),
    fetchJsonSafe(outturnUrl, ctx),
  ]);

  const ndfNationalRows = ndfResp.ok ? selectLatestNationalNdfRows(parseDemandRows(ndfResp.payload)) : [];
  const outturnRows = outturnResp.ok
    ? parseDemandRows(outturnResp.payload).filter(
        (r) => !r.dataset || r.dataset.toUpperCase() === metric,
      )
    : [];

  if (ndfNationalRows.length === 0 && outturnRows.length === 0) {
    return null;
  }

  // Determine target-day NDF rows (falling back to next/latest available settlementDate if targetDate not yet published)
  let ndfMatchedTargetDate = false;
  let ndfScopeRows: ElexonDemandRow[] = [];
  if (ndfNationalRows.length > 0) {
    if (targetDate) {
      const exact = ndfNationalRows.filter((r) => r.settlementDate === targetDate);
      if (exact.length > 0) {
        ndfScopeRows = exact;
        ndfMatchedTargetDate = true;
      } else {
        ndfScopeRows = ndfNationalRows;
      }
    } else {
      ndfScopeRows = ndfNationalRows;
    }
  }

  const ndfPeak =
    ndfScopeRows.length > 0
      ? ndfScopeRows.reduce((best, r) => (r.demand > best.demand ? r : best), ndfScopeRows[0]!)
      : null;

  const latestOutturn =
    outturnRows.length > 0
      ? outturnRows.reduce(
          (best, r) => (rowTimestampMs(r) > rowTimestampMs(best) ? r : best),
          outturnRows[0]!,
        )
      : null;

  const targetOutturnRows =
    targetDate && outturnRows.length > 0
      ? outturnRows.filter((r) => r.settlementDate === targetDate)
      : [];
  const targetOutturnPeak =
    targetOutturnRows.length > 0
      ? targetOutturnRows.reduce((best, r) => (r.demand > best.demand ? r : best), targetOutturnRows[0]!)
      : null;

  // Choose primary reference value for directional assessment
  let refValue: number | undefined;
  let refIsForecast = false;
  if (ndfPeak && targetOutturnPeak && ndfMatchedTargetDate) {
    // On the target date itself, the daily peak cannot be lower than already-observed outturn peak.
    refValue = Math.max(ndfPeak.demand, targetOutturnPeak.demand);
    refIsForecast = ndfPeak.demand >= targetOutturnPeak.demand;
  } else if (ndfPeak) {
    refValue = ndfPeak.demand;
    refIsForecast = true;
  } else if (targetOutturnPeak) {
    refValue = targetOutturnPeak.demand;
    refIsForecast = false;
  } else if (latestOutturn) {
    refValue = latestOutturn.demand;
    refIsForecast = false;
  }

  if (refValue === undefined) return null;

  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = ndfPeak ? (ndfMatchedTargetDate ? 0.8 : 0.72) : 0.65;

  if (threshold !== undefined) {
    const marginMw = refValue - threshold.thresholdMw;
    const meetsYes = threshold.isBelow ? marginMw < 0 : marginMw >= 0;
    direction = meetsYes ? "YES" : "NO";

    const marginGw = marginMw / 1000;
    const probForYes = threshold.isBelow
      ? 1 / (1 + Math.exp(marginGw * 1.1))
      : 1 / (1 + Math.exp(-marginGw * 1.1));
    impliedYesProbability = Number(Math.min(0.94, Math.max(0.06, probForYes)).toFixed(3));
    const baseConf = ndfPeak ? (ndfMatchedTargetDate ? 0.7 : 0.62) : 0.58;
    confidence = Number(Math.min(0.92, baseConf + Math.min(0.22, Math.abs(marginGw) * 0.08)).toFixed(3));
  }

  // Pick the most recent official timestamp across NDF publishTime and outturn startTime/publishTime
  const timestampCandidates: number[] = [];
  if (ndfPeak?.publishTime) {
    const ms = Date.parse(normalizeIsoTimestamp(ndfPeak.publishTime, ctx.nowMs));
    if (Number.isFinite(ms)) timestampCandidates.push(ms);
  }
  if (latestOutturn) {
    const ms = Date.parse(
      normalizeIsoTimestamp(latestOutturn.startTime ?? latestOutturn.publishTime, ctx.nowMs),
    );
    if (Number.isFinite(ms)) timestampCandidates.push(ms);
  }
  const latestTimestampMs =
    timestampCandidates.length > 0 ? Math.max(...timestampCandidates) : ctx.nowMs;
  const observedAt = new Date(latestTimestampMs).toISOString();
  const factDate = observedAt.slice(0, 10);

  const links: string[] = [];
  if (ndfPeak) links.push(ELEXON_NDF_URL);
  if (latestOutturn) links.push(outturnUrl);
  // Keep at most 2 verified official URLs
  const finalLinks = links.slice(0, 2);

  const dataPoints: QuantDataPoint[] = [];
  if (ndfPeak) {
    const ndfDateLabel = ndfPeak.settlementDate ?? targetDate ?? factDate;
    dataPoints.push({
      label: `Elexon BMRS NDF (boundary=N) peak forecast for ${ndfDateLabel}`,
      value: Math.round(ndfPeak.demand),
      unit: "MW",
      threshold: threshold?.thresholdMw,
      observedAt: normalizeIsoTimestamp(ndfPeak.publishTime ?? ndfPeak.startTime, ctx.nowMs),
      sourceUrl: ELEXON_NDF_URL,
    });
  }
  if (latestOutturn) {
    dataPoints.push({
      label: `Elexon BMRS latest ${metric} outturn`,
      value: Math.round(latestOutturn.demand),
      unit: "MW",
      threshold: threshold?.thresholdMw,
      observedAt: normalizeIsoTimestamp(latestOutturn.startTime ?? latestOutturn.publishTime, ctx.nowMs),
      sourceUrl: outturnUrl,
    });
  }
  if (targetOutturnPeak && targetDate) {
    dataPoints.push({
      label: `Elexon BMRS observed ${metric} peak on ${targetDate}`,
      value: Math.round(targetOutturnPeak.demand),
      unit: "MW",
      threshold: threshold?.thresholdMw,
      observedAt: normalizeIsoTimestamp(
        targetOutturnPeak.startTime ?? targetOutturnPeak.publishTime,
        ctx.nowMs,
      ),
      sourceUrl: outturnUrl,
    });
  }
  if (threshold !== undefined) {
    const marginMw = Math.round(refValue - threshold.thresholdMw);
    dataPoints.push({
      derived: true,
      label: `${refIsForecast ? "NDF forecast peak" : `${metric} outturn`} gap vs ${formatMw(threshold.thresholdMw)} MW threshold`,
      value: formatSignedMw(marginMw),
      unit: "MW",
      threshold: threshold.thresholdMw,
      observedAt,
      sourceUrl: finalLinks[0]!,
    });
  }

  const ndfPublishIso = ndfPeak?.publishTime
    ? normalizeIsoTimestamp(ndfPeak.publishTime, ctx.nowMs)
    : undefined;
  const ndfPeakDate = ndfPeak?.settlementDate ?? targetDate ?? factDate;

  const thresholdClause =
    threshold !== undefined
      ? ` (${formatSignedMw(refValue - threshold.thresholdMw)} MW relative to the ${formatMw(threshold.thresholdMw)} MW ${
          threshold.isBelow ? "upper" : "target"
        } threshold)`
      : "";

  const ndfPeakMetaParts: string[] = [];
  if (ndfPeak?.settlementPeriod !== undefined) {
    ndfPeakMetaParts.push(`settlement period ${ndfPeak.settlementPeriod}`);
  }
  if (ndfPeak?.startTime) {
    ndfPeakMetaParts.push(normalizeIsoTimestamp(ndfPeak.startTime, ctx.nowMs));
  }
  const ndfPeakMeta = ndfPeakMetaParts.length > 0 ? ` (${ndfPeakMetaParts.join(", ")})` : "";

  const ndfClause = ndfPeak
    ? ` Official Elexon BMRS National Demand Forecast (NDF, boundary="N"` +
      (ndfPublishIso ? `, published ${ndfPublishIso}` : "") +
      `) projects a peak Great Britain demand of ${formatMw(ndfPeak.demand)} MW for ${ndfPeakDate}${ndfPeakMeta}` +
      (refIsForecast ? `${thresholdClause}.` : ".")
    : "";

  const outturnClause = latestOutturn
    ? ` Latest official BMRS ${metric} outturn records ${formatMw(latestOutturn.demand)} MW at ${normalizeIsoTimestamp(
        latestOutturn.startTime ?? latestOutturn.publishTime,
        ctx.nowMs,
      )}` +
      (latestOutturn.settlementDate
        ? ` (settlement date ${latestOutturn.settlementDate}${
            latestOutturn.settlementPeriod !== undefined ? `, period ${latestOutturn.settlementPeriod}` : ""
          })`
        : "") +
      (targetOutturnPeak && targetDate
        ? `; observed ${metric} peak on ${targetDate} is ${formatMw(targetOutturnPeak.demand)} MW`
        : "") +
      (!refIsForecast ? `${thresholdClause}.` : ".")
    : "";

  const summary = ndfPeak
    ? `Elexon BMRS NDF (boundary=N) peak for ${ndfPeakDate} is ${formatMw(ndfPeak.demand)} MW${
        latestOutturn ? `; latest ${metric} outturn is ${formatMw(latestOutturn.demand)} MW` : ""
      }${threshold !== undefined ? ` (${formatSignedMw(refValue - threshold.thresholdMw)} MW vs ${formatMw(threshold.thresholdMw)} MW)` : ""}.`
    : `Elexon BMRS latest ${metric} outturn is ${formatMw(latestOutturn!.demand)} MW on ${factDate}${
        threshold !== undefined ? ` (${formatSignedMw(refValue - threshold.thresholdMw)} MW vs ${formatMw(threshold.thresholdMw)} MW)` : ""
      }.`;

  const note = `As of ${factDate} (${observedAt}):${ndfClause}${outturnClause}`;

  const factFingerprint = computeFactFingerprint({
    marketAddress: market.address,
    direction,
    factDate,
    summary,
    links: finalLinks,
  });

  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "elexon-bmrs",
    direction,
    observedAt,
    factDate,
    summary,
    note,
    links: finalLinks,
    dataPoints,
    sourceAuthority: "primary_official",
    confidence,
    impliedYesProbability,
    factFingerprint,
  };
}
