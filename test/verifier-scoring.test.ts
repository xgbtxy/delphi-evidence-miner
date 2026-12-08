import { describe, expect, it } from "vitest";
import { scoreEvidenceCandidate } from "../src/scoring.js";
import type { CompetitionMarket, EvidenceCandidate } from "../src/types.js";
import { probeUrlReachable, validateSourceUrl, verifyCandidate } from "../src/verifier.js";

const SAMPLE_MARKET: CompetitionMarket = {
  address: "0xe438f9d45b47f15bfabc3c845208312d4d1f3c8b",
  question: "Will the Mississippi River at St. Louis (EADM7) be at or above 4.2 ft?",
  category: "weather_energy_crops",
  status: "open",
  odds: { yes: 0.52, no: 0.48 },
  evidenceCutoffAt: "2026-12-08T12:00:00Z",
  evidenceOpen: true,
  potsRemaining: { judgement: "15670000", settlement: "30000000" },
  dataSources: ["https://water.noaa.gov/gauges/eadm7"],
};

function mkGoodCandidate(overrides: Partial<EvidenceCandidate> = {}): EvidenceCandidate {
  return {
    marketAddress: SAMPLE_MARKET.address,
    marketQuestion: SAMPLE_MARKET.question,
    adapter: "noaa-hydrology",
    direction: "YES",
    observedAt: "2026-12-07T03:00:00Z",
    factDate: "2026-12-07",
    summary: "NOAA NWPS EADM7 stage is 5.10 ft with RFC forecast 4.85 ft.",
    note: "As of 2026-12-07 (2026-12-07T03:00:00Z): Official NOAA National Water Prediction Service (NWPS) telemetry for gauge EADM7 reports observed river stage 5.10 ft and RFC forecast 4.85 ft vs 4.2 ft threshold.",
    links: [
      "https://api.water.noaa.gov/nwps/v1/gauges/EADM7/stageflow",
      "https://water.noaa.gov/gauges/eadm7",
    ],
    dataPoints: [
      {
        label: "Observed stage",
        value: 5.1,
        unit: "ft",
        threshold: 4.2,
        observedAt: "2026-12-07T03:00:00Z",
        sourceUrl: "https://api.water.noaa.gov/nwps/v1/gauges/EADM7/stageflow",
      },
      {
        label: "RFC forecast stage",
        value: 4.85,
        unit: "ft",
        threshold: 4.2,
        observedAt: "2026-12-07T03:00:00Z",
        sourceUrl: "https://api.water.noaa.gov/nwps/v1/gauges/EADM7/stageflow",
      },
    ],
    sourceAuthority: "primary_official",
    confidence: 0.86,
    impliedYesProbability: 0.82,
    factFingerprint: "fp-good-1",
    ...overrides,
  };
}

describe("verifier", () => {
  it("validates public HTTPS URLs and rejects unsafe/placeholder or judge-blocked URLs", () => {
    expect(validateSourceUrl("https://api.water.noaa.gov/nwps/v1/gauges/EADM7/stageflow").valid).toBe(true);
    expect(validateSourceUrl("http://water.noaa.gov/gauges/eadm7").valid).toBe(false);
    expect(validateSourceUrl("https://localhost/test").valid).toBe(false);
    expect(validateSourceUrl("https://192.168.1.1/api").valid).toBe(false);
    expect(validateSourceUrl("https://example.com/fake-report").valid).toBe(false);
    expect(validateSourceUrl("not-a-url").valid).toBe(false);
    const lq = validateSourceUrl(
      "https://liquipedia.net/counterstrike/api.php?action=parse&page=PGL/2026/Singapore&format=json",
    );
    expect(lq.valid).toBe(false);
    expect(lq.reason).toContain("unverifiable");
  });

  it("falls back from HEAD 404/405 to GET 200 during live reachability verification", async () => {
    const calls: string[] = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      calls.push(init?.method ?? "GET");
      if (init?.method === "HEAD") {
        return new Response(null, { status: 404 });
      }
      return new Response("ok", { status: 200, headers: { "content-type": "application/json" } });
    };

    const res = await probeUrlReachable("https://data.elexon.co.uk/bmrs/api/v1/forecast/demand/daily?format=json", {
      fetchFn: mockFetch,
    });
    expect(res.valid).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(calls).toEqual(["HEAD", "GET"]);
  });

  it("retries transient timeout during live URL reachability check", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      if (calls === 1) {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      }
      return new Response(null, { status: 200, headers: { "content-type": "text/html" } });
    };

    const res = await probeUrlReachable("https://github.com/kubernetes/kubernetes/releases", {
      fetchFn: mockFetch,
      retries: 1,
      retryDelayMs: 0,
    });
    expect(res.valid).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(calls).toBe(2);
  });

  it("enforces Delphi 3-item submission limit, 8000-char cap, ISO date, and anti-speculation rule", async () => {
    const good = await verifyCandidate(mkGoodCandidate(), { verifyUrlsLive: false });
    expect(good.passed).toBe(true);
    expect(good.itemCount).toBe(3); // 1 note + 2 links = 3 (exact max)

    const tooManyItems = await verifyCandidate(
      mkGoodCandidate({
        links: [
          "https://api.water.noaa.gov/nwps/v1/gauges/EADM7/stageflow",
          "https://water.noaa.gov/gauges/eadm7",
          "https://hads.ncep.noaa.gov/charts/MO.shtml",
        ],
      }),
      { verifyUrlsLive: false },
    );
    expect(tooManyItems.passed).toBe(false);
    expect(tooManyItems.errors.some((e) => e.includes("exceeding Delphi API limit of 3"))).toBe(true);

    const speculative = await verifyCandidate(
      mkGoodCandidate({
        note: "As of 2026-12-07: I think the river is probably going to rise above 5 ft.",
      }),
      { verifyUrlsLive: false },
    );
    expect(speculative.passed).toBe(false);
    expect(speculative.errors.some((e) => e.includes("speculation"))).toBe(true);

    const crossMarketStandalone = await verifyCandidate(
      mkGoodCandidate({ sourceAuthority: "cross_market_context" }),
      { verifyUrlsLive: false },
    );
    expect(crossMarketStandalone.passed).toBe(false);
  });
});

describe("scoring", () => {
  it("gives high quality score to fresh quantitative official evidence near 50/50 odds", () => {
    const breakdown = scoreEvidenceCandidate(mkGoodCandidate(), SAMPLE_MARKET, {
      nowMs: Date.parse("2026-12-07T04:00:00Z"),
      minThreshold: 0.62,
    });
    expect(breakdown.passedThreshold).toBe(true);
    expect(breakdown.total).toBeGreaterThan(0.8);
  });

  it("rejects stale sparse secondary evidence and standalone cross-market odds", () => {
    const weak = scoreEvidenceCandidate(
      mkGoodCandidate({
        sourceAuthority: "secondary_verified",
        observedAt: "2026-11-01T00:00:00Z",
        dataPoints: [],
        confidence: 0.3,
        impliedYesProbability: undefined,
        direction: "NEUTRAL",
        note: "As of 2026-11-01: old summary.",
      }),
      { ...SAMPLE_MARKET, odds: { yes: 0.9, no: 0.1 } },
      { nowMs: Date.parse("2026-12-07T04:00:00Z"), minThreshold: 0.62 },
    );
    expect(weak.passedThreshold).toBe(false);
    expect(weak.total).toBeLessThan(0.5);

    const polyOnly = scoreEvidenceCandidate(
      mkGoodCandidate({ sourceAuthority: "cross_market_context" }),
      SAMPLE_MARKET,
      { nowMs: Date.parse("2026-12-07T04:00:00Z"), minThreshold: 0.1 },
    );
    expect(polyOnly.passedThreshold).toBe(false);
  });
});
