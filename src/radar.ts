import { baseUnitsToUsdc, computeUncertaintyLeverage } from "./discovery.js";
import type { MinerStateStore } from "./state.js";
import type {
  CompetitionMarket,
  RadarCatalystEntry,
  RadarMarketEntry,
  RadarOptions,
  RadarReport,
} from "./types.js";

const CST_OFFSET_MS = 8 * 3_600_000;

export function formatUtcMinute(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export function formatCstMinute(ms: number): string {
  const shifted = new Date(ms + CST_OFFSET_MS).toISOString();
  return `${shifted.slice(0, 10)} ${shifted.slice(11, 16)} CST`;
}

const MONTH_INDEX: Readonly<Record<string, number>> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

/**
 * Extracts explicit UTC timestamp mentions in market questions / resolution criteria
 * (e.g. "at 12:00 UTC on Dec 9, 2026", "Dec 10, 2026 20:30 UTC", "2026-12-09T12:00:00Z")
 * to pinpoint exact 0-minute scheduled data catalysts alongside `evidenceCutoffAt`.
 */
export function extractScheduledUtcTimestamps(text: string): number[] {
  const found = new Set<number>();

  // Pattern 1: ISO-8601 UTC timestamps (excluding "strictly after <creationTime>")
  for (const m of text.matchAll(/(?<!after\s)\b(202\d-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z)\b/gi)) {
    const ms = Date.parse(m[1]!);
    if (Number.isFinite(ms)) found.add(ms);
  }

  // Pattern 2: "at HH:MM UTC on Dec 9, 2026"
  for (const m of text.matchAll(
    /\b(\d{1,2}):(\d{2})\s*UTC\s+on\s+([A-Za-z]+)\s+(\d{1,2}),?\s+(202\d)\b/gi,
  )) {
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const mon = MONTH_INDEX[m[3]!.toLowerCase()];
    const day = Number(m[4]);
    const yr = Number(m[5]);
    if (mon !== undefined && hh <= 23 && mm <= 59) {
      found.add(Date.UTC(yr, mon, day, hh, mm, 0));
    }
  }

  // Pattern 3: "Dec 10, 2026 20:30 UTC" or "Dec 10 01:15 UTC" (defaults year 2026 if omitted)
  for (const m of text.matchAll(
    /\b([A-Za-z]+)\s+(\d{1,2})(?:,?\s+(202\d))?\s+(?:at\s+)?(\d{1,2}):(\d{2})\s*UTC\b/gi,
  )) {
    const mon = MONTH_INDEX[m[1]!.toLowerCase()];
    const day = Number(m[2]);
    const yr = m[3] ? Number(m[3]) : 2026;
    const hh = Number(m[4]);
    const mm = Number(m[5]);
    if (mon !== undefined && hh <= 23 && mm <= 59) {
      found.add(Date.UTC(yr, mon, day, hh, mm, 0));
    }
  }

  return [...found].sort((a, b) => a - b);
}

export function buildMarketRadar(
  markets: CompetitionMarket[],
  opts: RadarOptions & {
    stateStore?: MinerStateStore;
    matchAdapters?: (market: CompetitionMarket) => string[];
  } = {},
): RadarReport {
  const nowMs = opts.nowMs ?? Date.now();
  const minPot = opts.minJudgementPotUsdc ?? 0.5;
  const maxPerMarket = opts.maxSubmissionsPerMarket ?? 3;
  const horizonHours = opts.horizonHours ?? 48;
  const horizonEndMs = nowMs + horizonHours * 3_600_000;
  const targetCat = opts.filterCategory?.toLowerCase();
  const targetAddr = opts.filterMarketAddress?.toLowerCase();

  const entries: RadarMarketEntry[] = [];

  for (const m of markets) {
    if (targetAddr && m.address.toLowerCase() !== targetAddr) continue;
    if (targetCat && m.category.toLowerCase() !== targetCat) continue;
    if (m.status !== "open") continue;
    if (m.evidenceOpen === false) continue;
    if (m.settled === true) continue;

    const cutoffMs = Date.parse(m.evidenceCutoffAt);
    if (!Number.isFinite(cutoffMs) || cutoffMs <= nowMs) continue;

    const judgementPotInitialUsdc = baseUnitsToUsdc(m.pots?.judgement ?? m.potsRemaining?.judgement);
    const judgementPotRemainingUsdc = baseUnitsToUsdc(
      m.potsRemaining?.judgement ?? m.pots?.judgement,
    );
    const settlementPotRemainingUsdc = baseUnitsToUsdc(
      m.potsRemaining?.settlement ?? m.pots?.settlement,
    );
    if (!targetAddr && judgementPotRemainingUsdc < minPot) continue;

    const marketState = opts.stateStore?.getMarket(m.address);
    const alreadySubmittedCount = marketState?.submissionCount ?? 0;
    const remainingSlots = Math.max(0, maxPerMarket - alreadySubmittedCount);
    if (remainingSlots <= 0) continue;
    if (opts.unsubmittedOnly && alreadySubmittedCount > 0) continue;

    const listedMs = m.listedAt ? Date.parse(m.listedAt) : NaN;
    const listedAgeHours = Number.isFinite(listedMs)
      ? Number(Math.max(0, (nowMs - listedMs) / 3_600_000).toFixed(2))
      : null;
    const hoursToCutoff = Number(Math.max(0, (cutoffMs - nowMs) / 3_600_000).toFixed(2));
    const potRetentionRatio =
      judgementPotInitialUsdc > 0
        ? Number(Math.min(1, judgementPotRemainingUsdc / judgementPotInitialUsdc).toFixed(4))
        : 1;
    const uncertaintyLeverage = Number(computeUncertaintyLeverage(m.odds?.yes ?? 0.5).toFixed(4));
    const matchedAdapters = opts.matchAdapters ? opts.matchAdapters(m) : [];

    entries.push({
      market: m,
      listedAt: m.listedAt ?? null,
      listedAgeHours,
      isFreshUnder1h: listedAgeHours !== null && listedAgeHours <= 1,
      isFreshUnder6h: listedAgeHours !== null && listedAgeHours <= 6,
      judgementPotInitialUsdc,
      judgementPotRemainingUsdc,
      settlementPotRemainingUsdc,
      potRetentionRatio,
      hoursToCutoff,
      cutoffUtc: formatUtcMinute(cutoffMs),
      cutoffCst: formatCstMinute(cutoffMs),
      uncertaintyLeverage,
      alreadySubmittedCount,
      remainingSlots,
      lockedDirection: marketState?.lockedDirection ?? null,
      matchedAdapters,
    });
  }

  // 1. Fresh & latest listings: listedAt DESC (nulls last), then judgementPotRemainingUsdc DESC
  const freshListings = [...entries].sort((a, b) => {
    const aMs = a.listedAt ? Date.parse(a.listedAt) : -1;
    const bMs = b.listedAt ? Date.parse(b.listedAt) : -1;
    if (bMs !== aMs) return bMs - aMs;
    return b.judgementPotRemainingUsdc - a.judgementPotRemainingUsdc;
  });

  // 2. High-pot unsubmitted alpha: unsubmitted first (or sorted by pot remaining DESC + uncertainty leverage)
  const highPotUnsubmitted = entries
    .filter((e) => e.alreadySubmittedCount === 0)
    .sort((a, b) => {
      if (b.judgementPotRemainingUsdc !== a.judgementPotRemainingUsdc) {
        return b.judgementPotRemainingUsdc - a.judgementPotRemainingUsdc;
      }
      return b.uncertaintyLeverage - a.uncertaintyLeverage;
    });

  // 3. Today/tomorrow 0-minute catalyst & cutoff schedule within horizonHours
  const upcomingCatalysts: RadarCatalystEntry[] = [];
  for (const e of entries) {
    const cutoffMs = Date.parse(e.market.evidenceCutoffAt);
    const scheduled = extractScheduledUtcTimestamps(
      `${e.market.question}\n${e.market.resolutionCriteria ?? ""}`,
    ).filter((ts) => ts > nowMs && ts <= cutoffMs);

    const earliestScheduled = scheduled[0];
    if (earliestScheduled !== undefined && earliestScheduled <= horizonEndMs) {
      upcomingCatalysts.push({
        triggerKind: "scheduled_catalyst",
        triggerAtIso: new Date(earliestScheduled).toISOString(),
        triggerUtc: formatUtcMinute(earliestScheduled),
        triggerCst: formatCstMinute(earliestScheduled),
        hoursUntilTrigger: Number(((earliestScheduled - nowMs) / 3_600_000).toFixed(2)),
        entry: e,
      });
    } else if (cutoffMs <= horizonEndMs) {
      upcomingCatalysts.push({
        triggerKind: "evidence_cutoff",
        triggerAtIso: new Date(cutoffMs).toISOString(),
        triggerUtc: formatUtcMinute(cutoffMs),
        triggerCst: formatCstMinute(cutoffMs),
        hoursUntilTrigger: e.hoursToCutoff,
        entry: e,
      });
    }
  }

  upcomingCatalysts.sort((a, b) => Date.parse(a.triggerAtIso) - Date.parse(b.triggerAtIso));

  return {
    generatedAt: new Date(nowMs).toISOString(),
    generatedUtc: formatUtcMinute(nowMs),
    generatedCst: formatCstMinute(nowMs),
    totalMarketsFetched: markets.length,
    openActionableCount: entries.length,
    freshUnder1hCount: entries.filter((e) => e.isFreshUnder1h).length,
    freshUnder6hCount: entries.filter((e) => e.isFreshUnder6h).length,
    highPot15PlusUnsubmittedCount: highPotUnsubmitted.filter(
      (e) => e.judgementPotRemainingUsdc >= 15,
    ).length,
    horizonHours,
    freshListings,
    highPotUnsubmitted,
    upcomingCatalysts,
  };
}

function summarizeResolutionCriteria(criteria: string | undefined, maxLen = 180): string {
  if (!criteria) return "(none)";
  const singleLine = criteria.replace(/\s+/g, " ").trim();
  if (!singleLine) return "(none)";
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 3).trimEnd()}...`;
}

export function formatRadarText(report: RadarReport, limit = 12): string {
  const lines: string[] = [];
  lines.push(
    `=== Delphi Alpha Radar (${report.generatedUtc} / ${report.generatedCst}) ===`,
  );
  lines.push(
    `Catalog: ${report.totalMarketsFetched} total | ${report.openActionableCount} actionable open | ` +
      `fresh(<1h)=${report.freshUnder1hCount}, fresh(<6h)=${report.freshUnder6hCount} | ` +
      `unsubmitted($15+ pot)=${report.highPot15PlusUnsubmittedCount}`,
  );
  lines.push("");

  if (report.freshUnder6hCount > 0) {
    const freshDossier = report.freshListings.filter((e) => e.isFreshUnder6h).slice(0, limit);
    if (freshDossier.length > 0) {
      lines.push(`--- [0] FRESH WAVE FIRST-KILL DOSSIER (<6h listed) ---`);
      for (const e of freshDossier) {
        const ageLabel =
          e.listedAgeHours === null
            ? "n/a"
            : e.isFreshUnder1h
              ? `${Math.round(e.listedAgeHours * 60)}m`
              : `${e.listedAgeHours.toFixed(1)}h`;
        const adaptersLabel = e.matchedAdapters.join(",");
        lines.push(
          `[age=${ageLabel}] pot=$${e.judgementPotRemainingUsdc.toFixed(2)}/$${e.judgementPotInitialUsdc.toFixed(0)} | ` +
            `yes=${(e.market.odds.yes * 100).toFixed(1)}% (lev=${e.uncertaintyLeverage.toFixed(2)}) | ` +
            `cutoff=${e.cutoffUtc} / ${e.cutoffCst} | ` +
            `adapters=[${adaptersLabel}] | ${e.market.address}`,
        );
        lines.push(`  Q: ${e.market.question}`);
        const topSources = (e.market.dataSources ?? []).filter(Boolean).slice(0, 3);
        lines.push(`  Sources: ${topSources.length > 0 ? topSources.join(" | ") : "(none)"}`);
        lines.push(`  Criteria: ${summarizeResolutionCriteria(e.market.resolutionCriteria, 180)}`);
      }
      lines.push("");
    }
  }

  lines.push(`--- [1] Newest Listed Markets (sorted by listedAt DESC + Judgement Pot) ---`);
  for (const e of report.freshListings.slice(0, limit)) {
    const ageLabel =
      e.listedAgeHours === null
        ? "listed=n/a"
        : e.isFreshUnder1h
          ? `NEW! ${Math.round(e.listedAgeHours * 60)}m ago`
          : `age=${e.listedAgeHours.toFixed(1)}h`;
    lines.push(
      `[${ageLabel}] pot=$${e.judgementPotRemainingUsdc.toFixed(2)}/$${e.judgementPotInitialUsdc.toFixed(0)} (${Math.round(e.potRetentionRatio * 100)}%) | ` +
        `yes=${(e.market.odds.yes * 100).toFixed(1)}% | sub=${e.alreadySubmittedCount} | cutoff=${e.cutoffUtc} (${e.hoursToCutoff.toFixed(1)}h) | ${e.market.address}`,
    );
    lines.push(`  [${e.market.category}] ${e.market.question}`);
  }
  lines.push("");

  lines.push(`--- [2] Unsubmitted High-Pot Alpha Targets (ourSub=0, sorted by Judgement Pot DESC) ---`);
  for (const e of report.highPotUnsubmitted.slice(0, limit)) {
    lines.push(
      `pot=$${e.judgementPotRemainingUsdc.toFixed(2)}/$${e.judgementPotInitialUsdc.toFixed(0)} | ` +
        `yes=${(e.market.odds.yes * 100).toFixed(1)}% (lev=${e.uncertaintyLeverage.toFixed(2)}) | ` +
        `cutoff=${e.cutoffUtc} / ${e.cutoffCst} | ${e.market.address}`,
    );
    lines.push(`  [${e.market.category}] ${e.market.question}`);
  }
  lines.push("");

  lines.push(
    `--- [3] Zero-Minute Catalyst & Cutoff Schedule (next ${report.horizonHours}h, exact UTC / CST) ---`,
  );
  for (const c of report.upcomingCatalysts.slice(0, limit)) {
    const tag = c.triggerKind === "scheduled_catalyst" ? "CATALYST" : "CUTOFF";
    lines.push(
      `[${tag} in ${c.hoursUntilTrigger.toFixed(1)}h] ${c.triggerUtc} / ${c.triggerCst} | ` +
        `pot=$${c.entry.judgementPotRemainingUsdc.toFixed(2)} | sub=${c.entry.alreadySubmittedCount} | ${c.entry.market.address}`,
    );
    lines.push(`  ${c.entry.market.question}`);
  }

  return lines.join("\n");
}
