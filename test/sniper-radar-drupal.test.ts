import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  buildDiscoveryOptionsFromConfig,
  filterEligibleMarkets,
  rankMarkets,
} from "../src/discovery.js";
import { buildMarketRadar, formatRadarText } from "../src/radar.js";
import {
  matchesSoftwareReleases,
  mineSoftwareReleaseEvidence,
  parseDrupalReleaseHistoryXml,
} from "../src/sources/software-releases.js";
import type { CompetitionMarket } from "../src/types.js";
import { verifyCandidate } from "../src/verifier.js";

const NOW = Date.parse("2026-12-09T12:45:00Z");

function mkMarket(overrides: Partial<CompetitionMarket> = {}): CompetitionMarket {
  return {
    address: "0x1111111111111111111111111111111111111111",
    question: "Will NWS gauge EADM7 read >= 4.2 ft at 12:00 UTC on Dec 10, 2026?",
    category: "weather_energy_crops",
    status: "open",
    odds: { yes: 0.5, no: 0.5 },
    evidenceCutoffAt: "2026-12-10T12:00:00Z",
    evidenceOpen: true,
    pots: { judgement: "20000000", settlement: "30000000" },
    potsRemaining: { judgement: "19500000", settlement: "30000000" },
    listedAt: "2026-12-09T12:15:00Z",
    dataSources: ["https://water.noaa.gov/gauges/eadm7"],
    settled: false,
    ...overrides,
  };
}

describe("Wave 4 sniper config & discovery freshness guards", () => {
  it("parses --max-age-hours, --fresh-only, and MAX_MARKET_AGE_HOURS with validation", () => {
    expect(loadConfig([], {}, true).maxMarketAgeHours).toBeUndefined();
    expect(loadConfig(["--fresh-only"], {}, true).maxMarketAgeHours).toBe(2);
    expect(loadConfig(["--max-age-hours", "4.5"], {}, true).maxMarketAgeHours).toBe(4.5);
    expect(loadConfig([], { MAX_MARKET_AGE_HOURS: "3.5" }, true).maxMarketAgeHours).toBe(3.5);
    expect(
      loadConfig(["--max-age-hours", "1.5"], { MAX_MARKET_AGE_HOURS: "6" }, true).maxMarketAgeHours,
    ).toBe(1.5);
    expect(() => loadConfig(["--max-age-hours", "0"], {}, true)).toThrow(/maxMarketAgeHours/);
    expect(() => loadConfig(["--max-age-hours", "-2"], {}, true)).toThrow(/maxMarketAgeHours/);
  });

  it("filters out stale, missing-listedAt, and invalid-listedAt markets when maxMarketAgeHours is set (except explicit --market)", () => {
    const fresh30m = mkMarket({
      address: "0x0000000000000000000000000000000000000001",
      listedAt: "2026-12-09T12:15:00Z", // 0.5h old
    });
    const stale5h = mkMarket({
      address: "0x0000000000000000000000000000000000000002",
      listedAt: "2026-12-09T07:45:00Z", // 5h old
    });
    const missingListed = mkMarket({
      address: "0x0000000000000000000000000000000000000003",
      listedAt: undefined,
    });
    const invalidListed = mkMarket({
      address: "0x0000000000000000000000000000000000000004",
      listedAt: "not-a-timestamp",
    });

    const cfg = loadConfig(["--fresh-only"], {}, true);
    const opts = {
      ...buildDiscoveryOptionsFromConfig(cfg),
      nowMs: NOW,
    };
    expect(opts.maxMarketAgeHours).toBe(2);

    const eligible = filterEligibleMarkets([fresh30m, stale5h, missingListed, invalidListed], opts);
    expect(eligible.map((m) => m.address)).toEqual([fresh30m.address]);

    // Explicit --market target bypasses maxMarketAgeHours so manual inspection still works
    const targetedCfg = loadConfig(["--fresh-only", "--market", stale5h.address], {}, true);
    const targetedEligible = filterEligibleMarkets([fresh30m, stale5h], {
      ...buildDiscoveryOptionsFromConfig(targetedCfg),
      nowMs: NOW,
    });
    expect(targetedEligible.map((m) => m.address)).toEqual([stale5h.address]);
  });

  it("applies modest +0.08 freshness bonus in rankMarkets for markets listed <2h ago", () => {
    const older = mkMarket({
      address: "0x0000000000000000000000000000000000000010",
      listedAt: "2026-12-08T12:45:00Z", // 24h old
    });
    const fresh = mkMarket({
      address: "0x0000000000000000000000000000000000000011",
      listedAt: "2026-12-09T12:15:00Z", // 0.5h old
    });

    const ranked = rankMarkets([older, fresh], {
      nowMs: NOW,
      oddsMin: 0.15,
      oddsMax: 0.85,
      minJudgementPotUsdc: 0.5,
      minCutoffBufferMinutes: 15,
      maxSubmissionsPerMarket: 3,
    });

    expect(ranked[0]?.market.address).toBe(fresh.address);
    expect(ranked[1]?.market.address).toBe(older.address);
    expect(Number((ranked[0]!.evScore - ranked[1]!.evScore).toFixed(4))).toBeCloseTo(0.08, 3);
  });
});

describe("Alpha Radar [0] Fresh Wave First-Kill Dossier", () => {
  it("renders [0] dossier with age, pot, yes%(lev), cutoff, adapters, Q, top-3 Sources, and <=180-char single-line Criteria", () => {
    const longCriteria =
      "Resolves YES if the official Drupal Core XML release feed lists stable 12.0.0 before 23:59 UTC on Dec 11, 2026.\n" +
      "Prerelease tags such as 12.0.0-rc1, 12.0.0-beta1, or 12.0.0-alpha1 do NOT qualify for YES resolution under any circumstance and must be ignored by the oracle.";

    const freshMarket = mkMarket({
      address: "0x00000000000000000000000000000000000000aa",
      question: "Will Drupal 12.0.0 stable release be published by Dec 11, 2026 UTC?",
      category: "releases_standards",
      odds: { yes: 0.45, no: 0.55 },
      listedAt: "2026-12-09T12:25:00Z", // 20m ago (<1h and <6h)
      evidenceCutoffAt: "2026-12-11T12:00:00Z",
      dataSources: [
        "https://updates.drupal.org/release-history/drupal/current",
        "https://www.drupal.org/project/drupal/releases",
        "https://www.drupal.org/about/core/policies/core-release-cycles/schedule",
        "https://should-not-appear-4th-source.example.org/extra",
      ],
      resolutionCriteria: longCriteria,
    });

    const olderMarket = mkMarket({
      address: "0x00000000000000000000000000000000000000bb",
      question: "Older Wave 3 market listed 30h ago?",
      listedAt: "2026-12-08T06:45:00Z", // 30h old
      resolutionCriteria: "Should not appear in [0] dossier.",
    });

    const report = buildMarketRadar([olderMarket, freshMarket], {
      nowMs: NOW,
      matchAdapters: (m) => (m.address === freshMarket.address ? ["software-releases"] : []),
    });

    expect(report.freshUnder6hCount).toBe(1);
    const text = formatRadarText(report);

    const idx0 = text.indexOf("--- [0] FRESH WAVE FIRST-KILL DOSSIER (<6h listed) ---");
    const idx1 = text.indexOf("--- [1] Newest Listed Markets");
    const idx2 = text.indexOf("--- [2] Unsubmitted High-Pot Alpha Targets");
    const idx3 = text.indexOf("--- [3] Zero-Minute Catalyst & Cutoff Schedule");

    expect(idx0).toBeGreaterThan(-1);
    expect(idx1).toBeGreaterThan(idx0);
    expect(idx2).toBeGreaterThan(idx1);
    expect(idx3).toBeGreaterThan(idx2);

    const dossierBlock = text.slice(idx0, idx1);
    expect(dossierBlock).toContain("[age=20m]");
    expect(dossierBlock).toContain("pot=$19.50/$20");
    expect(dossierBlock).toContain("yes=45.0% (lev=0.99)");
    expect(dossierBlock).toContain("cutoff=2026-12-11 12:00 UTC");
    expect(dossierBlock).toContain("adapters=[software-releases]");
    expect(dossierBlock).toContain(freshMarket.address);
    expect(dossierBlock).toContain(`Q: ${freshMarket.question}`);
    expect(dossierBlock).toContain("Sources: https://updates.drupal.org/release-history/drupal/current");
    expect(dossierBlock).toContain("https://www.drupal.org/project/drupal/releases");
    expect(dossierBlock).toContain("https://www.drupal.org/about/core/policies/core-release-cycles/schedule");
    expect(dossierBlock).not.toContain("should-not-appear-4th-source");
    expect(dossierBlock).not.toContain(olderMarket.address);

    const criteriaLine = dossierBlock.split("\n").find((l) => l.trim().startsWith("Criteria:"));
    expect(criteriaLine).toBeDefined();
    const criteriaBody = criteriaLine!.replace(/^\s*Criteria:\s*/, "");
    expect(criteriaBody.length).toBeLessThanOrEqual(180);
    expect(criteriaBody).toContain("Resolves YES if the official Drupal Core XML release feed");
    expect(criteriaBody.endsWith("...")).toBe(true);
  });

  it("omits [0] dossier when there are no markets listed within 6h", () => {
    const staleOnly = mkMarket({
      address: "0x00000000000000000000000000000000000000cc",
      listedAt: "2026-12-08T00:00:00Z",
    });
    const report = buildMarketRadar([staleOnly], { nowMs: NOW });
    expect(report.freshUnder6hCount).toBe(0);
    const text = formatRadarText(report);
    expect(text).not.toContain("--- [0] FRESH WAVE FIRST-KILL DOSSIER");
    expect(text).toContain("--- [1] Newest Listed Markets");
  });
});

describe("Drupal Core official XML release-history adapter", () => {
  const DRUPAL_MARKET: CompetitionMarket = {
    address: "0x2222222222222222222222222222222222222222",
    question: "Will Drupal 12.0.0 be released on drupal.org before Dec 12, 2026 00:00 UTC?",
    category: "releases_standards",
    status: "open",
    odds: { yes: 0.48, no: 0.52 },
    evidenceCutoffAt: "2026-12-11T18:00:00Z",
    dataSources: ["https://updates.drupal.org/release-history/drupal/current"],
  };

  it("matches Drupal release markets and parses release XML blocks accurately", () => {
    expect(matchesSoftwareReleases(DRUPAL_MARKET)).toBe(true);
    expect(
      matchesSoftwareReleases({
        ...DRUPAL_MARKET,
        category: "tech_software",
        dataSources: ["https://www.drupal.org/project/drupal/releases"],
      }),
    ).toBe(true);

    const parsed = parseDrupalReleaseHistoryXml(`<?xml version="1.0" encoding="utf-8"?>
<project>
  <releases>
    <release>
      <version>12.0.0-rc1</version>
      <status>published</status>
      <date>1796601600</date>
    </release>
    <release>
      <version>12.0.x-dev</version>
      <status>published</status>
      <date>1796688000</date>
    </release>
    <release>
      <version>11.3.2</version>
      <status>published</status>
      <date>1796169600</date>
    </release>
    <release>
      <version>12.0.0</version>
      <status>unpublished</status>
      <date>1796774400</date>
    </release>
  </releases>
</project>`);

    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      version: "12.0.0-rc1",
      semver: [12, 0, 0],
      prereleaseTag: "rc1",
      isStable: false,
      dateEpochSec: 1796601600,
      dateIso: new Date(1796601600 * 1000).toISOString(),
    });
    expect(parsed[1]).toMatchObject({
      version: "11.3.2",
      semver: [11, 3, 2],
      prereleaseTag: null,
      isStable: true,
    });
  });

  it("returns YES and passes verifyCandidate() when stable Drupal 12.0.0 is published in official XML", async () => {
    const releaseEpoch = Math.floor(Date.parse("2026-12-09T10:30:00Z") / 1000);
    const xmlPublished = `<?xml version="1.0" encoding="utf-8"?>
<project>
  <title>Drupal core</title>
  <releases>
    <release>
      <name>drupal 12.0.0</name>
      <version>12.0.0</version>
      <status>published</status>
      <date>${releaseEpoch}</date>
    </release>
    <release>
      <name>drupal 12.0.0-rc1</name>
      <version>12.0.0-rc1</version>
      <status>published</status>
      <date>${releaseEpoch - 86400 * 5}</date>
    </release>
    <release>
      <name>drupal 11.3.2</name>
      <version>11.3.2</version>
      <status>published</status>
      <date>${releaseEpoch - 86400 * 14}</date>
    </release>
  </releases>
</project>`;

    let requestedUrl = "";
    const mockFetch: typeof fetch = async (input) => {
      requestedUrl = String(input);
      return new Response(xmlPublished, {
        status: 200,
        headers: { "content-type": "application/xml" },
      });
    };

    const cand = await mineSoftwareReleaseEvidence(DRUPAL_MARKET, {
      fetchFn: mockFetch,
      nowMs: NOW,
      timeoutMs: 5000,
    });

    expect(requestedUrl).toBe("https://updates.drupal.org/release-history/drupal/current");
    expect(cand).not.toBeNull();
    expect(cand?.adapter).toBe("software-releases");
    expect(cand?.direction).toBe("YES");
    expect(cand?.note).toContain("2026-12-09T10:30:00.000Z");
    expect(cand?.note).toContain("Drupal 12.0.0");
    expect(cand?.links).toEqual([
      "https://updates.drupal.org/release-history/drupal/current",
      "https://www.drupal.org/project/drupal/releases",
    ]);

    const verification = await verifyCandidate(cand!, { verifyUrlsLive: false });
    expect(verification.passed).toBe(true);
    expect(verification.errors).toEqual([]);
    expect(verification.itemCount).toBe(3);
  });

  it("distinguishes 12.0.0-rc1/beta/alpha from stable 12.0.0 (NEUTRAL on rc1, NO on beta/alpha) and passes verifyCandidate()", async () => {
    const rcEpoch = Math.floor(Date.parse("2026-12-04T16:00:00Z") / 1000);
    const stableEpoch = Math.floor(Date.parse("2026-11-26T12:00:00Z") / 1000);

    const xmlRcOnly = `<?xml version="1.0" encoding="utf-8"?>
<project>
  <releases>
    <release>
      <version>12.0.0-rc1</version>
      <status>published</status>
      <date>${rcEpoch}</date>
    </release>
    <release>
      <version>12.0.0-beta1</version>
      <status>published</status>
      <date>${rcEpoch - 86400 * 7}</date>
    </release>
    <release>
      <version>12.0.0-alpha1</version>
      <status>published</status>
      <date>${rcEpoch - 86400 * 21}</date>
    </release>
    <release>
      <version>11.3.2</version>
      <status>published</status>
      <date>${stableEpoch}</date>
    </release>
  </releases>
</project>`;

    const candRc = await mineSoftwareReleaseEvidence(DRUPAL_MARKET, {
      fetchFn: async () => new Response(xmlRcOnly, { status: 200 }),
      nowMs: NOW,
      timeoutMs: 5000,
    });

    expect(candRc).not.toBeNull();
    expect(candRc?.direction).toBe("NEUTRAL");
    expect(candRc?.note).toContain("12.0.0-rc1");
    expect(candRc?.note).toContain("11.3.2");
    expect(candRc?.note).toContain("not yet listed");
    expect(candRc?.links).toEqual([
      "https://updates.drupal.org/release-history/drupal/current",
      "https://www.drupal.org/project/drupal/releases",
    ]);

    const verRc = await verifyCandidate(candRc!, { verifyUrlsLive: false });
    expect(verRc.passed).toBe(true);
    expect(verRc.errors).toEqual([]);

    // Beta-only (no rc yet) should return NO
    const xmlBetaOnly = `<?xml version="1.0" encoding="utf-8"?>
<project>
  <releases>
    <release>
      <version>12.0.0-beta1</version>
      <status>published</status>
      <date>${rcEpoch}</date>
    </release>
    <release>
      <version>11.3.2</version>
      <status>published</status>
      <date>${stableEpoch}</date>
    </release>
  </releases>
</project>`;

    const candBeta = await mineSoftwareReleaseEvidence(DRUPAL_MARKET, {
      fetchFn: async () => new Response(xmlBetaOnly, { status: 200 }),
      nowMs: NOW,
      timeoutMs: 5000,
    });
    expect(candBeta?.direction).toBe("NO");
    const verBeta = await verifyCandidate(candBeta!, { verifyUrlsLive: false });
    expect(verBeta.passed).toBe(true);
  });

  it("returns null safely on upstream HTTP error or empty XML", async () => {
    const errCand = await mineSoftwareReleaseEvidence(DRUPAL_MARKET, {
      fetchFn: async () => new Response("Service Unavailable", { status: 503 }),
      nowMs: NOW,
      timeoutMs: 5000,
    });
    expect(errCand).toBeNull();

    const emptyCand = await mineSoftwareReleaseEvidence(DRUPAL_MARKET, {
      fetchFn: async () => new Response("<project><releases></releases></project>", { status: 200 }),
      nowMs: NOW,
      timeoutMs: 5000,
    });
    expect(emptyCand).toBeNull();
  });
});
