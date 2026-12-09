import { readFile } from "node:fs/promises";
import { fetchWithTimeoutAndRetry } from "./http.js";
import type { CompetitionMarket, MinerConfig, RankedMarket } from "./types.js";
import type { MinerStateStore } from "./state.js";

export const USDC_DECIMALS = 1_000_000;

export function baseUnitsToUsdc(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) ? n / USDC_DECIMALS : 0;
}

export function normalizeMarketsPayload(payload: unknown): CompetitionMarket[] {
  if (Array.isArray(payload)) {
    return payload as CompetitionMarket[];
  }
  if (payload && typeof payload === "object" && Array.isArray((payload as { markets?: unknown }).markets)) {
    return (payload as { markets: CompetitionMarket[] }).markets;
  }
  throw new Error("Unexpected /markets.json payload shape: expected array or { markets: [...] }");
}

export async function fetchCompetitionMarkets(opts: {
  siteUrl: string;
  fixturePath?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
}): Promise<CompetitionMarket[]> {
  if (opts.fixturePath) {
    const raw = await readFile(opts.fixturePath, "utf8");
    return normalizeMarketsPayload(JSON.parse(raw));
  }

  const url = new URL("/markets.json", opts.siteUrl).toString();
  const res = await fetchWithTimeoutAndRetry(
    url,
    {
      headers: {
        Accept: "application/json",
        "User-Agent": "delphi-evidence-miner/0.1.0",
      },
    },
    {
      fetchFn: opts.fetchFn,
      timeoutMs: Math.max(opts.timeoutMs ?? 12_000, 12_000),
      retries: opts.retries ?? 2,
      retryDelayMs: opts.retryDelayMs ?? 350,
      label: url,
    },
  );

  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status} ${res.statusText}`);
  }
  const body = await res.json();
  return normalizeMarketsPayload(body);
}

export interface DiscoveryOptions {
  nowMs?: number;
  oddsMin: number;
  oddsMax: number;
  minJudgementPotUsdc: number;
  minCutoffBufferMinutes: number;
  maxMarketAgeHours?: number;
  maxSubmissionsPerMarket: number;
  filterMarketAddress?: string;
  filterCategory?: string;
  matchAdapters?: (market: CompetitionMarket) => string[];
  stateStore?: MinerStateStore;
}

/**
 * Uncertainty leverage = 4 * p * (1 - p), peaking at 1.0 when p = 0.50.
 * Moving a 50/50 market yields far higher KL-divergence (nats) than moving a 95/5 market.
 */
export function computeUncertaintyLeverage(yesProb: number): number {
  const p = Math.min(1, Math.max(0, yesProb));
  return 4 * p * (1 - p);
}

export function filterEligibleMarkets(
  markets: CompetitionMarket[],
  opts: DiscoveryOptions,
): CompetitionMarket[] {
  const now = opts.nowMs ?? Date.now();
  const cutoffFloorMs = now + opts.minCutoffBufferMinutes * 60_000;
  const targetAddr = opts.filterMarketAddress?.toLowerCase();
  const targetCat = opts.filterCategory?.toLowerCase();

  return markets.filter((m) => {
    if (targetAddr && m.address.toLowerCase() !== targetAddr) return false;
    if (targetCat && m.category.toLowerCase() !== targetCat) return false;
    if (m.status !== "open") return false;
    if (m.evidenceOpen === false) return false;
    if (m.settled === true) return false;

    const cutoffMs = Date.parse(m.evidenceCutoffAt);
    if (!Number.isFinite(cutoffMs) || cutoffMs <= cutoffFloorMs) return false;

    const yes = m.odds?.yes;
    if (typeof yes !== "number" || !Number.isFinite(yes)) return false;
    // If an explicit --market target is provided, let user inspect outside default odds band.
    if (!targetAddr && (yes < opts.oddsMin || yes > opts.oddsMax)) return false;

    const judgementRemaining = baseUnitsToUsdc(m.potsRemaining?.judgement ?? m.pots?.judgement);
    if (!targetAddr && judgementRemaining < opts.minJudgementPotUsdc) return false;

    if (opts.maxMarketAgeHours !== undefined && !targetAddr) {
      const listedMs = m.listedAt ? Date.parse(m.listedAt) : NaN;
      if (!Number.isFinite(listedMs)) return false;
      const ageHours = (now - listedMs) / 3_600_000;
      if (ageHours > opts.maxMarketAgeHours) return false;
    }

    if (opts.stateStore) {
      const marketState = opts.stateStore.getMarket(m.address);
      if (marketState && marketState.submissionCount >= opts.maxSubmissionsPerMarket) {
        return false;
      }
    }

    return true;
  });
}

/**
 * Ranks eligible markets by expected evidence-mining value (EV) and enforces
 * multi-market diversity so agents quickly satisfy the >= 3 distinct markets qualification rule.
 */
export function rankMarkets(
  markets: CompetitionMarket[],
  opts: DiscoveryOptions,
): RankedMarket[] {
  const now = opts.nowMs ?? Date.now();
  const eligible = filterEligibleMarkets(markets, opts);
  const distinctAlreadyCovered = opts.stateStore
    ? opts.stateStore.getQualificationProgress().distinctMarkets
    : 0;

  const ranked: RankedMarket[] = eligible.map((market) => {
    const judgementPotRemainingUsdc = baseUnitsToUsdc(
      market.potsRemaining?.judgement ?? market.pots?.judgement,
    );
    const settlementPotRemainingUsdc = baseUnitsToUsdc(
      market.potsRemaining?.settlement ?? market.pots?.settlement,
    );
    const hoursToCutoff = Math.max(0, (Date.parse(market.evidenceCutoffAt) - now) / 3_600_000);
    const uncertaintyLeverage = computeUncertaintyLeverage(market.odds.yes);
    const matchedAdapters = opts.matchAdapters ? opts.matchAdapters(market) : [];
    const alreadySubmittedCount = opts.stateStore?.getMarket(market.address)?.submissionCount ?? 0;

    // Pot value normalized (typical active judgement pot is $5-$20, settlement $30).
    const potScore = Math.min(1, judgementPotRemainingUsdc / 20) * 0.35 +
      Math.min(1, settlementPotRemainingUsdc / 30) * 0.1;

    // Near-term markets (2h - 48h to cutoff) have the sharpest real-time physical/API signals.
    let horizonScore = 0.55;
    if (hoursToCutoff >= 1 && hoursToCutoff <= 36) horizonScore = 1.0;
    else if (hoursToCutoff <= 72) horizonScore = 0.8;
    else if (hoursToCutoff < 1) horizonScore = 0.6;

    // Prioritize markets backed by specialized structured primary APIs (excluding generic fallback).
    const hasSpecializedAdapter = matchedAdapters.some((a) => a !== "primary-datasource");
    const adapterScore = hasSpecializedAdapter ? 1.0 : matchedAdapters.length > 0 ? 0.45 : 0.15;

    // Strong diversity boost when we have fewer than 3 distinct markets covered.
    const diversityBonus =
      alreadySubmittedCount === 0 ? (distinctAlreadyCovered < 3 ? 0.25 : 0.12) : -0.1 * alreadySubmittedCount;

    // Modest freshness boost for newly listed markets (<2h old) to favor Wave first-kill windows.
    const listedMs = market.listedAt ? Date.parse(market.listedAt) : NaN;
    const listedAgeHours = Number.isFinite(listedMs)
      ? Math.max(0, (now - listedMs) / 3_600_000)
      : null;
    const freshnessBonus = listedAgeHours !== null && listedAgeHours < 2 ? 0.08 : 0;

    const evScore = Number(
      Math.min(
        1.5,
        Math.max(
          0,
          potScore +
            uncertaintyLeverage * 0.25 +
            horizonScore * 0.12 +
            adapterScore * 0.22 +
            diversityBonus +
            freshnessBonus,
        ),
      ).toFixed(4),
    );

    return {
      market,
      evScore,
      judgementPotRemainingUsdc,
      settlementPotRemainingUsdc,
      hoursToCutoff: Number(hoursToCutoff.toFixed(2)),
      uncertaintyLeverage: Number(uncertaintyLeverage.toFixed(4)),
      matchedAdapters,
      alreadySubmittedCount,
    };
  });

  ranked.sort((a, b) => b.evScore - a.evScore);
  return ranked;
}

export function buildDiscoveryOptionsFromConfig(
  config: MinerConfig,
  matchAdapters?: (market: CompetitionMarket) => string[],
  stateStore?: MinerStateStore,
): DiscoveryOptions {
  return {
    oddsMin: config.oddsMin,
    oddsMax: config.oddsMax,
    minJudgementPotUsdc: config.minJudgementPotUsdc,
    minCutoffBufferMinutes: config.minCutoffBufferMinutes,
    maxMarketAgeHours: config.maxMarketAgeHours,
    maxSubmissionsPerMarket: config.maxSubmissionsPerMarket,
    filterMarketAddress: config.filterMarketAddress,
    filterCategory: config.filterCategory,
    matchAdapters,
    stateStore,
  };
}
