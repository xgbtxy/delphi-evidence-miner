import { describe, expect, it } from "vitest";
import {
  extractElexonMetric,
  extractElexonTargetDate,
  extractElexonThresholdMw,
  matchesElexonBmrs,
  mineElexonBmrsEvidence,
} from "../src/sources/elexon-bmrs.js";
import {
  extractUsdmDroughtLevel,
  extractUsdmStateFips,
  extractUsdmThresholdPct,
  formatUsdmDate,
  matchesUsdmDrought,
  mineUsdmDroughtEvidence,
  US_STATE_FIPS,
} from "../src/sources/usdm-drought.js";
import type { CompetitionMarket } from "../src/types.js";
import { verifyCandidate } from "../src/verifier.js";

const NOW_MS = Date.parse("2026-12-09T01:30:00Z");

function makeMarket(overrides: Partial<CompetitionMarket>): CompetitionMarket {
  return {
    address: "0x1111111111111111111111111111111111111111",
    question: "Placeholder market question",
    category: "energy-weather",
    status: "open",
    odds: { yes: 0.48, no: 0.52 },
    evidenceCutoffAt: "2026-12-10T17:00:00Z",
    dataSources: [],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Elexon BMRS adapter", () => {
  it("matches official Elexon / BMRS / GB INDO / ITSDO / national demand (MW) markets and rejects unrelated ones", () => {
    expect(
      matchesElexonBmrs(
        makeMarket({
          question: "Will GB INDO peak demand reach 39,700 MW+ on Dec 10?",
        }),
      ),
    ).toBe(true);

    expect(
      matchesElexonBmrs(
        makeMarket({
          question: "Will ITSDO exceed 41,500 MW on 2026-12-10?",
        }),
      ),
    ).toBe(true);

    expect(
      matchesElexonBmrs(
        makeMarket({
          question: "Will UK national demand (MW) stay under 40,000 MW on Dec 9?",
        }),
      ),
    ).toBe(true);

    expect(
      matchesElexonBmrs(
        makeMarket({
          question: "Will peak electricity load exceed 38,000 MW tomorrow?",
          dataSources: ["https://bmrs.elexon.co.uk/demand"],
        }),
      ),
    ).toBe(true);

    expect(
      matchesElexonBmrs(
        makeMarket({
          question: "Will Indonesia GDP growth exceed 5.2% in Q4 2026?",
          dataSources: ["https://www.bps.go.id/"],
        }),
      ),
    ).toBe(false);

    expect(
      matchesElexonBmrs(
        makeMarket({
          question: "Will Bitcoin trade above $105,000 on Dec 10, 2026?",
          dataSources: ["https://api.coinbase.com"],
        }),
      ),
    ).toBe(false);
  });

  it("parses target dates, metrics (INDO vs ITSDO), and MW thresholds accurately", () => {
    expect(extractElexonTargetDate("Will GB INDO reach 39,700 MW+ on Dec 10?", NOW_MS)).toBe(
      "2026-12-10",
    );
    expect(extractElexonTargetDate("Peak demand on Dec 9", NOW_MS)).toBe("2026-12-09");
    expect(extractElexonTargetDate("Demand on 2026-12-12", NOW_MS)).toBe("2026-12-12");
    expect(extractElexonTargetDate("Peak on Jan 3", Date.parse("2026-12-29T00:00:00Z"))).toBe(
      "2027-01-03",
    );

    expect(
      extractElexonMetric(makeMarket({ question: "Will GB INDO reach 39,700 MW+ on Dec 10?" })),
    ).toBe("INDO");
    expect(
      extractElexonMetric(makeMarket({ question: "Will GB ITSDO stay under 41,000 MW on Dec 10?" })),
    ).toBe("ITSDO");

    expect(extractElexonThresholdMw("Will GB INDO reach 39,700 MW+ on Dec 10?")).toEqual({
      thresholdMw: 39700,
      isBelow: false,
    });
    expect(extractElexonThresholdMw("Will GB INDO stay under 40,000 MW on Dec 10?")).toEqual({
      thresholdMw: 40000,
      isBelow: true,
    });
    expect(extractElexonThresholdMw("What will GB INDO demand be on Dec 10?")).toBeUndefined();
  });

  it("filters NDF by boundary='N', computes peak vs above threshold -> YES, and passes verifyCandidate()", async () => {
    const requestedUrls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      if (url.includes("/datasets/NDF")) {
        return jsonResponse({
          data: [
            // Non-national boundary with huge demand must be ignored
            {
              dataset: "NDF",
              demand: 99999,
              publishTime: "2026-12-09T01:00:00Z",
              startTime: "2026-12-10T17:00:00Z",
              settlementDate: "2026-12-10",
              settlementPeriod: 35,
              boundary: "B1",
            },
            // Older revision for period 35 must be superseded by newer publishTime
            {
              dataset: "NDF",
              demand: 35000,
              publishTime: "2026-12-08T12:00:00Z",
              startTime: "2026-12-10T17:00:00Z",
              settlementDate: "2026-12-10",
              settlementPeriod: 35,
              boundary: "N",
            },
            {
              dataset: "NDF",
              demand: 40450,
              publishTime: "2026-12-09T01:00:00Z",
              startTime: "2026-12-10T17:00:00Z",
              settlementDate: "2026-12-10",
              settlementPeriod: 35,
              boundary: "N",
            },
            {
              dataset: "NDF",
              demand: 25637,
              publishTime: "2026-12-09T01:00:00Z",
              startTime: "2026-12-09T01:30:00Z",
              settlementDate: "2026-12-09",
              settlementPeriod: 4,
              boundary: "N",
            },
          ],
        });
      }
      if (url.includes("/datasets/INDO")) {
        return jsonResponse({
          data: [
            {
              dataset: "INDO",
              demand: 26120,
              publishTime: "2026-12-09T01:15:00Z",
              startTime: "2026-12-09T01:00:00Z",
              settlementDate: "2026-12-09",
              settlementPeriod: 3,
            },
          ],
        });
      }
      return new Response("Not Found", { status: 404 });
    };

    const market = makeMarket({
      question: "Will GB INDO peak demand reach 39,700 MW+ on Dec 10?",
      dataSources: ["https://bmrs.elexon.co.uk/"],
    });

    const candidate = await mineElexonBmrsEvidence(market, {
      fetchFn,
      timeoutMs: 5000,
      nowMs: NOW_MS,
    });

    expect(candidate).not.toBeNull();
    expect(candidate!.adapter).toBe("elexon-bmrs");
    expect(candidate!.direction).toBe("YES");
    expect(candidate!.sourceAuthority).toBe("primary_official");
    expect(candidate!.links).toEqual([
      "https://data.elexon.co.uk/bmrs/api/v1/datasets/NDF?format=json",
      "https://data.elexon.co.uk/bmrs/api/v1/datasets/INDO?format=json",
    ]);
    expect(candidate!.note).toContain("40,450 MW");
    expect(candidate!.note).toContain("+750 MW");
    expect(candidate!.note).toContain("26,120 MW");
    expect(candidate!.note).toContain("2026-12-10");
    expect(requestedUrls).toHaveLength(2);

    const verification = await verifyCandidate(candidate!, { verifyUrlsLive: false });
    expect(verification.passed).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(verification.warnings).toEqual([]);
  });

  it("handles above->NO, below->YES, below->NO, ITSDO endpoint, and NEUTRAL (no threshold)", async () => {
    const makeFetch = (ndfPeakMw: number, outturnDataset: "INDO" | "ITSDO"): typeof fetch => {
      return async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/datasets/NDF")) {
          return jsonResponse({
            data: [
              {
                dataset: "NDF",
                demand: ndfPeakMw,
                publishTime: "2026-12-09T01:00:00Z",
                startTime: "2026-12-10T17:30:00Z",
                settlementDate: "2026-12-10",
                settlementPeriod: 36,
                boundary: "N",
              },
            ],
          });
        }
        if (url.includes(`/datasets/${outturnDataset}`)) {
          return jsonResponse({
            data: [
              {
                dataset: outturnDataset,
                demand: 27400,
                publishTime: "2026-12-09T01:05:00Z",
                startTime: "2026-12-09T01:00:00Z",
                settlementDate: "2026-12-09",
                settlementPeriod: 3,
              },
            ],
          });
        }
        return new Response("Not Found", { status: 404 });
      };
    };

    // Above threshold but forecast below -> NO
    const aboveNo = await mineElexonBmrsEvidence(
      makeMarket({ question: "Will GB INDO reach 40,000 MW on Dec 10?" }),
      { fetchFn: makeFetch(38500, "INDO"), timeoutMs: 5000, nowMs: NOW_MS },
    );
    expect(aboveNo?.direction).toBe("NO");
    expect(aboveNo?.impliedYesProbability).toBeLessThan(0.5);

    // Below threshold ("under") and forecast below -> YES (with ITSDO)
    const belowYes = await mineElexonBmrsEvidence(
      makeMarket({ question: "Will GB ITSDO stay under 40,000 MW on Dec 10?" }),
      { fetchFn: makeFetch(38200, "ITSDO"), timeoutMs: 5000, nowMs: NOW_MS },
    );
    expect(belowYes?.direction).toBe("YES");
    expect(belowYes?.links).toContain(
      "https://data.elexon.co.uk/bmrs/api/v1/datasets/ITSDO?format=json",
    );
    expect((await verifyCandidate(belowYes!, { verifyUrlsLive: false })).passed).toBe(true);

    // Below threshold ("under") and forecast above -> NO
    const belowNo = await mineElexonBmrsEvidence(
      makeMarket({ question: "Will GB INDO stay under 39,000 MW on Dec 10?" }),
      { fetchFn: makeFetch(40800, "INDO"), timeoutMs: 5000, nowMs: NOW_MS },
    );
    expect(belowNo?.direction).toBe("NO");

    // No threshold -> NEUTRAL
    const neutral = await mineElexonBmrsEvidence(
      makeMarket({ question: "Elexon BMRS GB INDO demand outlook for Dec 10" }),
      { fetchFn: makeFetch(39500, "INDO"), timeoutMs: 5000, nowMs: NOW_MS },
    );
    expect(neutral?.direction).toBe("NEUTRAL");
    expect(neutral?.impliedYesProbability).toBeUndefined();
    expect((await verifyCandidate(neutral!, { verifyUrlsLive: false })).passed).toBe(true);
  });

  it("includes only successfully fetched URLs in links and safely returns null on abnormal responses", async () => {
    // Partial failure: NDF 200 OK, INDO 503
    const partialFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/datasets/NDF")) {
        return jsonResponse({
          data: [
            {
              dataset: "NDF",
              demand: 40100,
              publishTime: "2026-12-09T01:00:00Z",
              startTime: "2026-12-10T17:00:00Z",
              settlementDate: "2026-12-10",
              settlementPeriod: 35,
              boundary: "N",
            },
          ],
        });
      }
      return new Response("Service Unavailable", { status: 503 });
    };
    const partial = await mineElexonBmrsEvidence(
      makeMarket({ question: "Will GB INDO reach 39,700 MW+ on Dec 10?" }),
      { fetchFn: partialFetch, timeoutMs: 5000, nowMs: NOW_MS },
    );
    expect(partial).not.toBeNull();
    expect(partial!.links).toEqual([
      "https://data.elexon.co.uk/bmrs/api/v1/datasets/NDF?format=json",
    ]);

    // Both endpoints return 500
    const err500 = await mineElexonBmrsEvidence(
      makeMarket({ question: "Will GB INDO reach 39,700 MW+ on Dec 10?" }),
      {
        fetchFn: async () => new Response("Internal Error", { status: 500 }),
        timeoutMs: 5000,
        nowMs: NOW_MS,
      },
    );
    expect(err500).toBeNull();

    // Network throws
    const netErr = await mineElexonBmrsEvidence(
      makeMarket({ question: "Will GB INDO reach 39,700 MW+ on Dec 10?" }),
      {
        fetchFn: async () => {
          throw new Error("ECONNRESET");
        },
        timeoutMs: 5000,
        nowMs: NOW_MS,
      },
    );
    expect(netErr).toBeNull();

    // Non-N boundary only on NDF + empty INDO
    const nonNOnly = await mineElexonBmrsEvidence(
      makeMarket({ question: "Will GB INDO reach 39,700 MW+ on Dec 10?" }),
      {
        fetchFn: async (input) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/datasets/NDF")) {
            return jsonResponse({
              data: [{ dataset: "NDF", demand: 41000, boundary: "B2", settlementDate: "2026-12-10" }],
            });
          }
          return jsonResponse({ data: [] });
        },
        timeoutMs: 5000,
        nowMs: NOW_MS,
      },
    );
    expect(nonNOnly).toBeNull();

    // Malformed non-JSON body
    const badJson = await mineElexonBmrsEvidence(
      makeMarket({ question: "Will GB INDO reach 39,700 MW+ on Dec 10?" }),
      {
        fetchFn: async () => new Response("<html>Gateway Error</html>", { status: 200 }),
        timeoutMs: 5000,
        nowMs: NOW_MS,
      },
    );
    expect(badJson).toBeNull();
  });
});

describe("USDM Drought Monitor adapter", () => {
  it("contains exact official 2-digit FIPS codes for all 50 US states + DC + PR and resolves every jurisdiction", () => {
    const expectedFips: Record<string, string> = {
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

    expect(Object.keys(US_STATE_FIPS)).toHaveLength(52);
    expect(US_STATE_FIPS).toEqual(expectedFips);

    for (const [stateName, fips] of Object.entries(expectedFips)) {
      const resolved = extractUsdmStateFips(
        makeMarket({
          question: `Will ${stateName} D2+ drought area exceed 20.0% in next USDM release?`,
        }),
      );
      expect(resolved, `Failed to resolve ${stateName}`).toEqual({ stateName, fips });
    }

    // Disambiguation edge cases
    expect(
      extractUsdmStateFips(makeMarket({ question: "Will West Virginia D2+ drought exceed 15%?" })),
    ).toEqual({ stateName: "West Virginia", fips: "54" });
    expect(
      extractUsdmStateFips(makeMarket({ question: "Will Washington, D.C. D1+ drought exceed 5%?" })),
    ).toEqual({ stateName: "District of Columbia", fips: "11" });
    expect(
      extractUsdmStateFips(makeMarket({ question: "Will Arkansas D3+ drought stay under 10%?" })),
    ).toEqual({ stateName: "Arkansas", fips: "05" });
  });

  it("matches USDM / droughtmonitor.unl.edu / D1-D4 drought markets and rejects unrelated markets", () => {
    expect(
      matchesUsdmDrought(
        makeMarket({
          question: "Will Illinois D2+ drought stay under 15.7% in the Dec 10 USDM release?",
          dataSources: ["https://droughtmonitor.unl.edu/DmData/DataTables.aspx"],
        }),
      ),
    ).toBe(true);

    expect(
      matchesUsdmDrought(
        makeMarket({
          question: "Will Mississippi D3+ drought reach 68.4%+?",
        }),
      ),
    ).toBe(true);

    expect(
      matchesUsdmDrought(
        makeMarket({
          question: "Will California D1+ drought exceed 40%?",
        }),
      ),
    ).toBe(true);

    expect(
      matchesUsdmDrought(
        makeMarket({
          question: "Will Texas D4 drought exceed 2.5%?",
        }),
      ),
    ).toBe(true);

    // No state identifiable -> false
    expect(
      matchesUsdmDrought(
        makeMarket({
          question: "Will contiguous US D2+ drought exceed 30%?",
          dataSources: ["https://droughtmonitor.unl.edu/"],
        }),
      ),
    ).toBe(false);

    // Unrelated market
    expect(
      matchesUsdmDrought(
        makeMarket({
          question: "Will Illinois river stage exceed 12 ft?",
          dataSources: ["https://water.noaa.gov/gauges/abcd1"],
        }),
      ),
    ).toBe(false);
  });

  it("parses drought levels, percentage thresholds, and formats UTC MM/DD/YYYY dates", () => {
    expect(extractUsdmDroughtLevel("Will Illinois D2+ drought stay under 15.7%?")).toEqual({
      key: "d2",
      label: "D2+",
    });
    expect(extractUsdmDroughtLevel("Will Texas D4 drought reach 5%?")).toEqual({
      key: "d4",
      label: "D4",
    });
    expect(extractUsdmDroughtLevel("Will California D3+ drought exceed 30%?")).toEqual({
      key: "d3",
      label: "D3+",
    });

    expect(extractUsdmThresholdPct("Will Illinois D2+ drought stay under 15.7%?")).toEqual({
      thresholdPct: 15.7,
      isBelow: true,
    });
    expect(extractUsdmThresholdPct("Will Mississippi D2+ drought reach 68.4%+?")).toEqual({
      thresholdPct: 68.4,
      isBelow: false,
    });
    expect(extractUsdmThresholdPct("Illinois D2+ drought update")).toBeUndefined();

    expect(formatUsdmDate(NOW_MS)).toBe("12/09/2026");
    expect(formatUsdmDate(NOW_MS - 35 * 86_400_000)).toBe("11/04/2026");
  });

  it("fetches USDM API with 35-day window, computes weekly & 4-week deltas, handles below/above/NEUTRAL, and passes verifyCandidate()", async () => {
    const ilSeries = [
      // Deliberately out of order to verify defensive descending mapDate sorting
      {
        mapDate: "2026-11-24T00:00:00",
        stateAbbreviation: "IL",
        none: 14.0,
        d0: 86.0,
        d1: 55.1,
        d2: 18.26,
        d3: 4.1,
        d4: 0.0,
      },
      {
        mapDate: "2026-12-01T00:00:00",
        stateAbbreviation: "IL",
        none: 16.44,
        d0: 83.56,
        d1: 52.82,
        d2: 15.76,
        d3: 3.38,
        d4: 0.0,
      },
      {
        mapDate: "2026-11-17T00:00:00",
        stateAbbreviation: "IL",
        none: 12.1,
        d0: 87.9,
        d1: 58.0,
        d2: 20.5,
        d3: 5.0,
        d4: 0.0,
      },
      {
        mapDate: "2026-11-10T00:00:00",
        stateAbbreviation: "IL",
        none: 10.5,
        d0: 89.5,
        d1: 60.2,
        d2: 22.1,
        d3: 5.8,
        d4: 0.0,
      },
      {
        mapDate: "2026-11-03T00:00:00",
        stateAbbreviation: "IL",
        none: 9.0,
        d0: 91.0,
        d1: 62.0,
        d2: 24.76,
        d3: 6.2,
        d4: 0.0,
      },
    ];

    const capturedUrls: string[] = [];
    const fetchFn: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      capturedUrls.push(url);
      return jsonResponse(ilSeries);
    };

    // Case 1: "under 15.7%" with latest 15.76% -> NO
    const belowNo = await mineUsdmDroughtEvidence(
      makeMarket({
        question: "Will Illinois D2+ drought be under 15.7% in the next USDM report?",
        dataSources: ["https://droughtmonitor.unl.edu/DmData/DataTables.aspx"],
      }),
      { fetchFn, timeoutMs: 5000, nowMs: NOW_MS },
    );

    expect(belowNo).not.toBeNull();
    expect(capturedUrls[0]).toBe(
      "https://usdmdataservices.unl.edu/api/StateStatistics/GetDroughtSeverityStatisticsByAreaPercent?aoi=17&startdate=11/04/2026&enddate=12/09/2026&statisticsType=1",
    );
    expect(belowNo!.adapter).toBe("usdm-drought");
    expect(belowNo!.direction).toBe("NO");
    expect(belowNo!.factDate).toBe("2026-12-01");
    expect(belowNo!.links).toEqual([
      capturedUrls[0],
      "https://droughtmonitor.unl.edu/DmData/DataTables.aspx",
    ]);
    expect(belowNo!.note).toContain("15.76%");
    expect(belowNo!.note).toContain("-2.50 pp");
    expect(belowNo!.note).toContain("-9.00 pp");
    expect(belowNo!.note).toContain("2026-12-01");

    const v1 = await verifyCandidate(belowNo!, { verifyUrlsLive: false });
    expect(v1.passed).toBe(true);
    expect(v1.errors).toEqual([]);
    expect(v1.warnings).toEqual([]);

    // Case 2: "under 20.0%" with latest 15.76% -> YES
    const belowYes = await mineUsdmDroughtEvidence(
      makeMarket({
        question: "Will Illinois D2+ drought stay under 20.0%?",
      }),
      { fetchFn, timeoutMs: 5000, nowMs: NOW_MS },
    );
    expect(belowYes?.direction).toBe("YES");
    expect(belowYes?.impliedYesProbability).toBeGreaterThan(0.5);

    // Case 3: "68.4%+" on D0+ (83.56%) -> YES; "68.4%+" on D2+ (15.76%) -> NO
    const aboveYes = await mineUsdmDroughtEvidence(
      makeMarket({
        question: "Will Illinois D0+ drought reach 68.4%+?",
      }),
      { fetchFn, timeoutMs: 5000, nowMs: NOW_MS },
    );
    expect(aboveYes?.direction).toBe("YES");
    expect((await verifyCandidate(aboveYes!, { verifyUrlsLive: false })).passed).toBe(true);

    const aboveNo = await mineUsdmDroughtEvidence(
      makeMarket({
        question: "Will Illinois D2+ drought reach 68.4%+?",
      }),
      { fetchFn, timeoutMs: 5000, nowMs: NOW_MS },
    );
    expect(aboveNo?.direction).toBe("NO");

    // Case 4: No threshold -> NEUTRAL
    const neutral = await mineUsdmDroughtEvidence(
      makeMarket({
        question: "USDM Illinois D2+ drought area status",
      }),
      { fetchFn, timeoutMs: 5000, nowMs: NOW_MS },
    );
    expect(neutral?.direction).toBe("NEUTRAL");
    expect(neutral?.impliedYesProbability).toBeUndefined();
    expect((await verifyCandidate(neutral!, { verifyUrlsLive: false })).passed).toBe(true);
  });

  it("safely returns null on abnormal USDM API responses or missing state", async () => {
    const market = makeMarket({
      question: "Will Mississippi D2+ drought reach 68.4%+?",
    });

    // HTTP 500
    expect(
      await mineUsdmDroughtEvidence(market, {
        fetchFn: async () => new Response("Server Error", { status: 500 }),
        timeoutMs: 5000,
        nowMs: NOW_MS,
      }),
    ).toBeNull();

    // Network rejection
    expect(
      await mineUsdmDroughtEvidence(market, {
        fetchFn: async () => {
          throw new Error("ETIMEDOUT");
        },
        timeoutMs: 5000,
        nowMs: NOW_MS,
      }),
    ).toBeNull();

    // Empty array
    expect(
      await mineUsdmDroughtEvidence(market, {
        fetchFn: async () => jsonResponse([]),
        timeoutMs: 5000,
        nowMs: NOW_MS,
      }),
    ).toBeNull();

    // Malformed non-JSON body
    expect(
      await mineUsdmDroughtEvidence(market, {
        fetchFn: async () => new Response("<html>Bad Gateway</html>", { status: 200 }),
        timeoutMs: 5000,
        nowMs: NOW_MS,
      }),
    ).toBeNull();

    // Invalid numeric rows
    expect(
      await mineUsdmDroughtEvidence(market, {
        fetchFn: async () => jsonResponse([{ mapDate: "not-a-date", d0: "bad" }]),
        timeoutMs: 5000,
        nowMs: NOW_MS,
      }),
    ).toBeNull();

    // Missing state
    expect(
      await mineUsdmDroughtEvidence(
        makeMarket({ question: "Will national D2+ drought exceed 25%?" }),
        {
          fetchFn: async () => jsonResponse([]),
          timeoutMs: 5000,
          nowMs: NOW_MS,
        },
      ),
    ).toBeNull();
  });
});
