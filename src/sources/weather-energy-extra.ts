import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import type { SourceAdapterContext } from "./noaa-hydrology.js";

const USER_AGENT = "delphi-evidence-miner/0.1.0";
const EIA_NGS_HTML_URL = "https://ir.eia.gov/ngs/ngs.html";
const CPC_HDD_2026_URL =
  "https://ftp.cpc.ncep.noaa.gov/htdocs/degree_days/weighted/daily_data/2026/Population.Heating.txt";

const MONTHS_INDEX: Readonly<Record<string, number>> = {
  jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3,
  may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7,
  sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11,
};

interface InaObsRow {
  timestart?: string;
  timeupdate?: string;
  valor?: number;
}

export interface EiaNgsSummary {
  stocksBcf: number;
  weekEndingText: string;
  weekEndingIso?: string;
  netChangeBcf: number;
}

export function parseEiaNgsSummary(html: string): EiaNgsSummary | null {
  const text = html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/gi, " ").replace(/\s+/g, " ");
  const stockMatch = text.match(
    /Working gas in storage was\s+([0-9,]+)\s+Bcf as of\s+[A-Za-z]+,\s+([A-Za-z]+\s+\d{1,2},\s+20\d{2}).*?net\s+(decrease|increase)\s+of\s+([0-9,]+)\s+Bcf/i,
  );
  if (!stockMatch?.[1] || !stockMatch[2] || !stockMatch[3] || !stockMatch[4]) return null;
  const stocksBcf = Number(stockMatch[1].replace(/,/g, ""));
  const mag = Number(stockMatch[4].replace(/,/g, ""));
  if (!Number.isFinite(stocksBcf) || !Number.isFinite(mag)) return null;
  const netChangeBcf = stockMatch[3].toLowerCase() === "decrease" ? -mag : mag;
  const dm = stockMatch[2].match(/([A-Za-z]+)\s+(\d{1,2}),\s+(20\d{2})/);
  let weekEndingIso: string | undefined;
  if (dm?.[1] && dm[2] && dm[3]) {
    const mIdx = MONTHS_INDEX[dm[1].toLowerCase()];
    if (mIdx !== undefined) {
      weekEndingIso = new Date(Date.UTC(Number(dm[3]), mIdx, Number(dm[2]))).toISOString().slice(0, 10);
    }
  }
  return { stocksBcf, weekEndingText: stockMatch[2], weekEndingIso, netChangeBcf };
}

export function parseConusHddSeries(txt: string): Map<string, number> {
  const lines = txt.split(/\r?\n/).filter((l) => l.trim().length > 0);
  const headerLine = lines.find((l) => l.startsWith("Region|"));
  const conusLine = lines.find((l) => l.startsWith("CONUS|"));
  const out = new Map<string, number>();
  if (!headerLine || !conusLine) return out;
  const cols = headerLine.split("|");
  const vals = conusLine.split("|");
  for (let i = 1; i < Math.min(cols.length, vals.length); i++) {
    const rawDate = cols[i]?.trim();
    const hdd = Number(vals[i]);
    if (rawDate && /^\d{8}$/.test(rawDate) && Number.isFinite(hdd)) {
      const iso = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
      out.set(iso, hdd);
    }
  }
  return out;
}

function sumWeekHdd(map: Map<string, number>, weekEndingIso: string): number | undefined {
  const endMs = Date.parse(`${weekEndingIso}T00:00:00Z`);
  if (!Number.isFinite(endMs)) return undefined;
  let total = 0;
  let days = 0;
  for (let d = 6; d >= 0; d--) {
    const iso = new Date(endMs - d * 86_400_000).toISOString().slice(0, 10);
    const v = map.get(iso);
    if (v !== undefined) {
      total += v;
      days += 1;
    }
  }
  return days === 7 ? total : undefined;
}

function isEiaGasMarket(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (
    combined.includes("ir.eia.gov/ngs") ||
    combined.includes("eia.gov/naturalgas/storage") ||
    (combined.includes("eia") && /\bbcf\b/i.test(combined) && combined.includes("gas"))
  );
}

async function mineEiaGasStorage(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const [eiaRes, hddRes] = await Promise.all([
    ctx.fetchFn(EIA_NGS_HTML_URL, {
      headers: { Accept: "text/html", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }),
    ctx.fetchFn(CPC_HDD_2026_URL, {
      headers: { Accept: "text/plain", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }).catch(() => null),
  ]);
  if (!eiaRes.ok) return null;
  const eia = parseEiaNgsSummary(await eiaRes.text());
  if (!eia) return null;

  const hddMap = hddRes && hddRes.ok ? parseConusHddSeries(await hddRes.text()) : new Map<string, number>();
  const targetWeekMatch = market.question.match(/week ending\s+([A-Za-z]+\s+\d{1,2}(?:,?\s+20\d{2})?)/i);
  let targetWeekIso: string | undefined;
  if (targetWeekMatch?.[1]) {
    const dm = targetWeekMatch[1].match(/([A-Za-z]+)\s+(\d{1,2})(?:,?\s+(20\d{2}))?/);
    if (dm?.[1] && dm[2]) {
      const mIdx = MONTHS_INDEX[dm[1].toLowerCase()];
      const yr = dm[3] ? Number(dm[3]) : new Date(ctx.nowMs).getUTCFullYear();
      if (mIdx !== undefined) {
        targetWeekIso = new Date(Date.UTC(yr, mIdx, Number(dm[2]))).toISOString().slice(0, 10);
      }
    }
  }

  const priorHdd = eia.weekEndingIso ? sumWeekHdd(hddMap, eia.weekEndingIso) : undefined;
  const targetHdd = targetWeekIso ? sumWeekHdd(hddMap, targetWeekIso) : undefined;

  const thrMatch = market.question.match(/(\d+(?:\.\d+)?)\s*Bcf/i);
  const thresholdBcf = thrMatch?.[1] ? Number(thrMatch[1]) : undefined;
  const isWithdrawalQuestion = /\bwithdrawal\b/i.test(market.question);

  // Estimate expected net withdrawal: prior week net withdrawal + ~0.55 Bcf per CONUS HDD delta
  const priorWithdrawal = -eia.netChangeBcf;
  const estWithdrawal =
    priorHdd !== undefined && targetHdd !== undefined
      ? Number((priorWithdrawal + (targetHdd - priorHdd) * 0.55).toFixed(1))
      : priorWithdrawal;

  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = targetHdd !== undefined ? 0.78 : 0.68;

  if (thresholdBcf !== undefined && isWithdrawalQuestion) {
    const margin = estWithdrawal - thresholdBcf;
    direction = margin >= 0 ? "YES" : "NO";
    impliedYesProbability = Number(
      Math.min(0.88, Math.max(0.12, 1 / (1 + Math.exp(-margin * 0.08)))).toFixed(3),
    );
    confidence = Number(Math.min(0.86, 0.68 + Math.min(0.18, Math.abs(margin) * 0.006)).toFixed(3));
  }

  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);
  const links = hddMap.size > 0 ? [EIA_NGS_HTML_URL, CPC_HDD_2026_URL] : [EIA_NGS_HTML_URL];
  const dataPoints: QuantDataPoint[] = [
    {
      label: `EIA Lower 48 working gas stocks (${eia.weekEndingText})`,
      value: eia.stocksBcf,
      unit: "Bcf",
      observedAt: nowIso,
      sourceUrl: EIA_NGS_HTML_URL,
    },
    {
      label: `EIA prior week net change (${eia.weekEndingText})`,
      value: Math.abs(eia.netChangeBcf),
      unit: "Bcf",
      observedAt: nowIso,
      sourceUrl: EIA_NGS_HTML_URL,
    },
  ];
  if (targetHdd !== undefined) {
    dataPoints.push({
      derived: true,
      label: `NOAA CPC CONUS 7-day HDD sum ending ${targetWeekIso}`,
      value: targetHdd,
      unit: "HDD",
      observedAt: nowIso,
      sourceUrl: CPC_HDD_2026_URL,
    });
  }

  const hddClause =
    targetHdd !== undefined && priorHdd !== undefined
      ? ` NOAA CPC population-weighted CONUS Heating Degree Days totaled ${targetHdd} HDD for week ending ${targetWeekIso} vs ${priorHdd} HDD in prior week ending ${eia.weekEndingIso} (delta ${targetHdd - priorHdd >= 0 ? "+" : ""}${targetHdd - priorHdd} HDD).`
      : "";

  const summary = `EIA latest Lower 48 storage (${eia.weekEndingText}) is ${eia.stocksBcf} Bcf (net ${eia.netChangeBcf} Bcf)${
    targetHdd !== undefined ? `; CONUS HDD ending ${targetWeekIso}=${targetHdd}` : ""
  }.`;
  const note =
    `As of ${factDate} (${nowIso}): Official EIA Weekly Natural Gas Storage Report shows working gas of ` +
    `${eia.stocksBcf} Bcf for week ending ${eia.weekEndingText} with a net ${
      eia.netChangeBcf < 0 ? `decrease of ${Math.abs(eia.netChangeBcf)}` : `increase of ${eia.netChangeBcf}`
    } Bcf.${hddClause}` +
    (thresholdBcf !== undefined ? ` Market withdrawal threshold is ${thresholdBcf} Bcf.` : "");

  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "weather-energy-extra",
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

function isInaAlertaMarket(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (combined.includes("alerta.ina.gob.ar") || combined.includes("ina alerta")) && /\bseries\s+\d+/i.test(combined);
}

async function mineInaAlertaHydrology(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const seriesMatch = `${market.question} ${market.dataSources.join(" ")}`.match(/\bseries\s+(\d{3,8})\b/i);
  const seriesId = seriesMatch?.[1];
  if (!seriesId) return null;

  const startIso = new Date(ctx.nowMs - 48 * 3_600_000).toISOString().slice(0, 19) + "Z";
  const endIso = new Date(ctx.nowMs + 12 * 3_600_000).toISOString().slice(0, 19) + "Z";
  const apiUrl = `https://alerta.ina.gob.ar/a5/obs/puntual/series/${seriesId}/observaciones?timestart=${startIso}&timeend=${endIso}`;

  const res = await ctx.fetchFn(apiUrl, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const rows = (await res.json()) as InaObsRow[];
  const valid = (Array.isArray(rows) ? rows : []).filter(
    (r) => typeof r.valor === "number" && Number.isFinite(r.valor) && r.timestart,
  );
  if (valid.length === 0) return null;

  const latest = valid[valid.length - 1]!;
  const prev = valid[0]!;
  const thrMatch = market.question.match(/(\d+(?:\.\d+)?)\s*m\b/i);
  const thresholdM = thrMatch?.[1] ? Number(thrMatch[1]) : undefined;
  const isBelow = /\b(below|under|less than|≤|<=)\b/i.test(market.question);

  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = 0.72;
  if (thresholdM !== undefined) {
    const margin = latest.valor! - thresholdM;
    direction = (isBelow ? margin < 0 : margin >= 0) ? "YES" : "NO";
    const probYes = isBelow
      ? 1 / (1 + Math.exp(margin * 8))
      : 1 / (1 + Math.exp(-margin * 8));
    impliedYesProbability = Number(Math.min(0.92, Math.max(0.08, probYes)).toFixed(3));
    confidence = Number(Math.min(0.9, 0.68 + Math.min(0.22, Math.abs(margin) * 0.4)).toFixed(3));
  }

  const observedAt = new Date(Date.parse(latest.timestart!)).toISOString();
  const factDate = observedAt.slice(0, 10);
  const delta = Number((latest.valor! - prev.valor!).toFixed(2));
  const summary = `INA Alerta series ${seriesId} reads ${latest.valor} m at ${observedAt} (window delta ${delta >= 0 ? "+" : ""}${delta} m).`;
  const note =
    `As of ${factDate} (${observedAt}): Official Argentina INA Alerta series ${seriesId} reports river level ` +
    `${latest.valor} m at ${latest.timestart} (earliest in window: ${prev.valor} m at ${prev.timestart}` +
    (thresholdM !== undefined ? `; market threshold: ${thresholdM} m).` : ").");
  const links = [apiUrl];

  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "weather-energy-extra",
    direction,
    observedAt,
    factDate,
    summary,
    note,
    links,
    dataPoints: [
      {
        label: `INA Alerta series ${seriesId} observed level`,
        value: latest.valor!,
        unit: "m",
        threshold: thresholdM,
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

export function matchesWeatherEnergyExtra(market: CompetitionMarket): boolean {
  return isEiaGasMarket(market) || isInaAlertaMarket(market);
}

export async function mineWeatherEnergyExtraEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  if (isEiaGasMarket(market)) return mineEiaGasStorage(market, ctx);
  if (isInaAlertaMarket(market)) return mineInaAlertaHydrology(market, ctx);
  return null;
}
