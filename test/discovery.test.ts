import { describe, expect, it } from "vitest";
import {
  baseUnitsToUsdc,
  computeUncertaintyLeverage,
  fetchCompetitionMarkets,
  filterEligibleMarkets,
  rankMarkets,
} from "../src/discovery.js";
import { matchAdaptersForMarket } from "../src/sources/index.js";
import { MinerStateStore } from "../src/state.js";
import type { CompetitionMarket } from "../src/types.js";

const NOW = Date.parse("2026-12-07T04:00:00Z");

function mkMarket(overrides: Partial<CompetitionMarket> = {}): CompetitionMarket {
  return {
    address: "0x1111111111111111111111111111111111111111",
    question: "Will NWS gauge CIRI2 read ≥17.5 ft at 12:00 UTC on Dec 8, 2026?",
    category: "weather_energy_crops",
    status: "open",
    odds: { yes: 0.5, no: 0.5 },
    evidenceCutoffAt: "2026-12-08T12:00:00Z",
    evidenceOpen: true,
    potsRemaining: { judgement: "15000000", settlement: "30000000" },
    dataSources: ["https://water.noaa.gov/gauges/ciri2"],
    settled: false,
    ...overrides,
  };
}

describe("discovery", () => {
  it("converts 6-decimal USDC base units accurately", () => {
    expect(baseUnitsToUsdc("15670000")).toBe(15.67);
    expect(baseUnitsToUsdc("0")).toBe(0);
    expect(baseUnitsToUsdc(undefined)).toBe(0);
  });

  it("computes uncertainty leverage peaking at p=0.5", () => {
    expect(computeUncertaintyLeverage(0.5)).toBe(1);
    expect(computeUncertaintyLeverage(0.2)).toBeCloseTo(0.64, 4);
    expect(computeUncertaintyLeverage(0.95)).toBeCloseTo(0.19, 4);
  });

  it("filters out closed, past-cutoff, extreme-odds, and empty-pot markets", () => {
    const markets: CompetitionMarket[] = [
      mkMarket({ address: "0x0000000000000000000000000000000000000001" }), // eligible
      mkMarket({ address: "0x0000000000000000000000000000000000000002", status: "settled" }),
      mkMarket({ address: "0x0000000000000000000000000000000000000003", evidenceOpen: false }),
      mkMarket({
        address: "0x0000000000000000000000000000000000000004",
        evidenceCutoffAt: "2026-12-07T04:10:00Z", // inside 15m buffer
      }),
      mkMarket({
        address: "0x0000000000000000000000000000000000000005",
        odds: { yes: 0.94, no: 0.06 }, // outside [0.15, 0.85]
      }),
      mkMarket({
        address: "0x0000000000000000000000000000000000000006",
        potsRemaining: { judgement: "100000", settlement: "30000000" }, // $0.10 < $0.50
      }),
    ];

    const eligible = filterEligibleMarkets(markets, {
      nowMs: NOW,
      oddsMin: 0.15,
      oddsMax: 0.85,
      minJudgementPotUsdc: 0.5,
      minCutoffBufferMinutes: 15,
      maxSubmissionsPerMarket: 3,
    });

    expect(eligible.map((m) => m.address)).toEqual([
      "0x0000000000000000000000000000000000000001",
    ]);
  });

  it("ranks high-pot specialized markets above generic markets and applies diversity boost", () => {
    const store = new MinerStateStore("mem.json");
    store.recordSubmission({
      id: "sub-1",
      idempotencyKey: "k-1",
      marketAddress: "0x000000000000000000000000000000000000000a",
      marketQuestion: "Already covered market",
      adapter: "noaa-hydrology",
      direction: "YES",
      factFingerprint: "fp-1",
      links: ["https://water.noaa.gov/gauges/ciri2"],
      notePreview: "note",
      qualityScore: 0.85,
      mode: "live",
      status: "judged",
      submittedAt: "2026-12-07T01:00:00Z",
    });

    const mAlready = mkMarket({
      address: "0x000000000000000000000000000000000000000a",
      potsRemaining: { judgement: "18000000", settlement: "30000000" },
    });
    const mFreshSpecialized = mkMarket({
      address: "0x000000000000000000000000000000000000000b",
      potsRemaining: { judgement: "18000000", settlement: "30000000" },
    });
    const mGenericLowPot = mkMarket({
      address: "0x000000000000000000000000000000000000000c",
      question: "Will local council pass a zoning variance on Dec 10, 2026?",
      category: "cities_local",
      potsRemaining: { judgement: "3000000", settlement: "30000000" },
      dataSources: ["https://www.toronto.ca/council"],
    });

    const ranked = rankMarkets([mGenericLowPot, mAlready, mFreshSpecialized], {
      nowMs: NOW,
      oddsMin: 0.15,
      oddsMax: 0.85,
      minJudgementPotUsdc: 0.5,
      minCutoffBufferMinutes: 15,
      maxSubmissionsPerMarket: 3,
      matchAdapters: matchAdaptersForMarket,
      stateStore: store,
    });

    expect(ranked[0]?.market.address).toBe(mFreshSpecialized.address);
    expect(ranked[1]?.market.address).toBe(mAlready.address);
    expect(ranked[2]?.market.address).toBe(mGenericLowPot.address);
  });

  it("retries transient timeout/network failures in fetchCompetitionMarkets", async () => {
    let attempts = 0;
    const flakyFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      }
      return new Response(JSON.stringify([mkMarket()]), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const markets = await fetchCompetitionMarkets({
      siteUrl: "https://competition.delphi.fyi",
      fetchFn: flakyFetch,
      timeoutMs: 2000,
      retries: 2,
      retryDelayMs: 0,
    });

    expect(attempts).toBe(2);
    expect(markets).toHaveLength(1);
  });
});
