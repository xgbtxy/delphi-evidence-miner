import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildCsvSnapshotAttachment,
  detectSqlLikeFirewallTrigger,
  validateAttachments,
} from "../src/attachments.js";
import { loadConfig } from "../src/config.js";
import {
  matchAdaptersForMarket,
  mineEvidenceForMarket,
} from "../src/sources/index.js";
import { extractHtmlTitleAndDatedSnippet } from "../src/sources/primary-datasource.js";
import { assessInformationGain, runEvidenceMiner } from "../src/submitter.js";
import type { CompetitionMarket, EvidenceCandidate } from "../src/types.js";
import {
  checkJudgeVisibleGrounding,
  findResolutionClaims,
  probeUrlReachable,
  textContainsFigure,
  validateSourceUrl,
  verifyCandidate,
} from "../src/verifier.js";

const NOW = Date.parse("2026-12-09T04:00:00Z");

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mkMarket(overrides: Partial<CompetitionMarket>): CompetitionMarket {
  return {
    address: "0x1111111111111111111111111111111111111111",
    question: "Placeholder?",
    category: "official_statistics",
    status: "open",
    odds: { yes: 0.5, no: 0.5 },
    evidenceCutoffAt: "2026-12-10T12:00:00Z",
    dataSources: [],
    ...overrides,
  };
}

describe("Wave 4 anti-manipulation & anti-unverifiable hardening", () => {
  it("blocks resolution-claim phrasing that caused NOAA CIRI2/EADM7 manipulation verdicts", async () => {
    const claims = findResolutionClaims(
      "As of 2026-12-07: observed river stage of 23.61 ft — already +6.11 ft ABOVE the 17.5 ft threshold.",
    );
    expect(claims.length).toBeGreaterThan(0);

    const cand: EvidenceCandidate = {
      marketAddress: "0xf97c4db3f80babf5563dfd0668a9f22449daf4e2",
      marketQuestion: "Will NWS gauge CIRI2 read >= 17.5 ft at 12:00 UTC on Dec 8, 2026?",
      adapter: "noaa-hydrology",
      direction: "YES",
      observedAt: "2026-12-07T06:00:00Z",
      factDate: "2026-12-07",
      summary: "CIRI2 reading",
      note: "As of 2026-12-07: CIRI2 observed 23.61 ft — already +6.11 ft ABOVE the 17.5 ft threshold.",
      links: ["https://api.water.noaa.gov/nwps/v1/gauges/CIRI2"],
      dataPoints: [],
      sourceAuthority: "primary_official",
      confidence: 0.9,
      impliedYesProbability: 0.9,
      factFingerprint: "fp-1",
    };

    const res = await verifyCandidate(cand, { verifyUrlsLive: false });
    expect(res.passed).toBe(false);
    expect(res.errors.some((e) => e.includes("manipulation risk"))).toBe(true);
  });

  it("blocks crawler-hostile URLs (all liquipedia.net, main.un.org, securitycouncilreport.org, AWS WAF 202)", async () => {
    expect(
      validateSourceUrl("https://liquipedia.net/counterstrike/PGL/2026/Singapore/Playoffs").valid,
    ).toBe(false);
    expect(validateSourceUrl("https://main.un.org/securitycouncil/en/sanctions/1591").valid).toBe(false);
    expect(validateSourceUrl("https://www.securitycouncilreport.org/un-documents/sudan/").valid).toBe(false);
    expect(validateSourceUrl("https://ir.eia.gov/ngs/ngs.csv").valid).toBe(false);
    expect(validateSourceUrl("https://api.bls.gov/publicAPI/v2/timeseries/data/CUUR0000SA0").valid).toBe(false);
    expect(validateSourceUrl("https://apidatos.ree.es/en/datos/demanda/demanda-tiempo-real").valid).toBe(false);

    const wafFetch: typeof fetch = async () =>
      new Response("", {
        status: 202,
        headers: { "content-length": "0", "x-amzn-waf-action": "challenge" },
      });
    const probe = await probeUrlReachable("https://example-gov.org/report", { fetchFn: wafFetch });
    expect(probe.valid).toBe(false);
    expect(probe.reason).toContain("WAF");
  });

  it("catches figures truncated past the judge-visible window while permitting derived points", async () => {
    expect(textContainsFigure('{"primary":9.6}', 9.6)).toBe(true);
    expect(textContainsFigure('{"stocks":"3,834"}', 3834)).toBe(true);
    expect(textContainsFigure("observation_date,CPIAUCNS\n2026-10-01,337.511\n", 337.511)).toBe(true);

    const paddedPrefix = "0,".repeat(250); // 500 chars
    const bigPayload = `${paddedPrefix}"primary":23.61}`;
    const mockFetch: typeof fetch = async () =>
      new Response(bigPayload, { status: 200, headers: { "content-type": "application/json" } });

    const cand: EvidenceCandidate = {
      marketAddress: "0xf97c4db3f80babf5563dfd0668a9f22449daf4e2",
      marketQuestion: "CIRI2?",
      adapter: "noaa-hydrology",
      direction: "YES",
      observedAt: "2026-12-09T03:00:00Z",
      factDate: "2026-12-09",
      summary: "CIRI2",
      note: "As of 2026-12-09: observed stage 23.61 ft.",
      links: ["https://api.water.noaa.gov/nwps/v1/gauges/CIRI2/stageflow"],
      dataPoints: [
        {
          label: "Observed stage",
          value: 23.61,
          observedAt: "2026-12-09T03:00:00Z",
          sourceUrl: "https://api.water.noaa.gov/nwps/v1/gauges/CIRI2/stageflow",
        },
        {
          derived: true,
          label: "Derived margin",
          value: "+6.11",
          observedAt: "2026-12-09T03:00:00Z",
          sourceUrl: "https://api.water.noaa.gov/nwps/v1/gauges/CIRI2/stageflow",
        },
      ],
      sourceAuthority: "primary_official",
      confidence: 0.9,
      factFingerprint: "fp-ground",
    };

    const fail = await checkJudgeVisibleGrounding(cand, { fetchFn: mockFetch, visibleChars: 200 });
    expect(fail.errors).toHaveLength(1);
    const pass = await checkJudgeVisibleGrounding(cand, { fetchFn: mockFetch, visibleChars: 2000 });
    expect(pass.errors).toHaveLength(0);
  });

  it("gates low-information NEUTRAL, generic fallback, and consensus-aligned candidates via assessInformationGain", () => {
    const market = mkMarket({ odds: { yes: 0.77, no: 0.23 } });
    const base: EvidenceCandidate = {
      marketAddress: market.address,
      marketQuestion: market.question,
      adapter: "official-statistics",
      direction: "YES",
      observedAt: "2026-12-09T04:00:00Z",
      factDate: "2026-12-09",
      summary: "S",
      note: "As of 2026-12-09: N",
      links: ["https://api.bls.gov/publicAPI/v2/timeseries/data/CUUR0000SA0"],
      dataPoints: [],
      sourceAuthority: "primary_official",
      confidence: 0.85,
      impliedYesProbability: 0.79,
      factFingerprint: "fp-info",
    };

    expect(
      assessInformationGain({ ...base, adapter: "primary-datasource" }, market, {
        minEdge: 0.12,
        allowGenericFallback: false,
      }),
    ).toContain("Generic primary-datasource");

    expect(
      assessInformationGain({ ...base, direction: "NEUTRAL", impliedYesProbability: 0.5 }, market, {
        minEdge: 0.12,
        allowGenericFallback: false,
      }),
    ).toContain("Direction=NEUTRAL");

    expect(
      assessInformationGain(base, market, { minEdge: 0.12, allowGenericFallback: false }),
    ).toContain("Edge 0.020 < min 0.12");

    // Wrong-way / contradictory directional edge: direction=YES but implied (0.526) < market (0.77) must be blocked!
    expect(
      assessInformationGain({ ...base, direction: "YES", impliedYesProbability: 0.526 }, market, {
        minEdge: 0.12,
        allowGenericFallback: false,
      }),
    ).toContain("Contradictory directional edge");

    // Wrong-way NO: direction=NO but implied (0.91) > market (0.77) must be blocked!
    expect(
      assessInformationGain({ ...base, direction: "NO", impliedYesProbability: 0.91 }, market, {
        minEdge: 0.12,
        allowGenericFallback: false,
      }),
    ).toContain("Contradictory directional edge");

    // Inconsistent direction=YES with implied < 0.50 even when market price is lower (0.15) must be blocked!
    expect(
      assessInformationGain(
        { ...base, direction: "YES", impliedYesProbability: 0.35 },
        { ...market, odds: { yes: 0.15, no: 0.85 } },
        { minEdge: 0.12, allowGenericFallback: false },
      ),
    ).toContain("Contradictory directional edge");

    expect(
      assessInformationGain({ ...base, direction: "NO", impliedYesProbability: 0.18 }, market, {
        minEdge: 0.12,
        allowGenericFallback: false,
      }),
    ).toBeNull();
  });

  it("blocks F5 BigIP HTTP 200 HTML 'Request Rejected' WAF pages, api.sejm.gov.pl, and DDL/script WAF attachment patterns", async () => {
    expect(validateSourceUrl("https://api.sejm.gov.pl/sejm/term10/votings").valid).toBe(false);
    expect(detectSqlLikeFirewallTrigger("CREATE TABLE votes_dump (id INT)")).toBe(
      "CREATE/ALTER/TRUNCATE TABLE",
    );
    expect(detectSqlLikeFirewallTrigger("<script>alert(1)</script>")).toBe("HTML <script> tag");

    const f5WafFetch: typeof fetch = async (_input, init) => {
      const body =
        "<html><head><title>Request Rejected</title></head><body>The requested URL was rejected.</body></html>";
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { "content-type": "text/html", "content-length": String(body.length) },
        });
      }
      return new Response(body, {
        status: 200,
        headers: { "content-type": "text/html", "content-length": String(body.length) },
      });
    };
    const probe = await probeUrlReachable("https://portal-gov.org/data", { fetchFn: f5WafFetch });
    expect(probe.valid).toBe(false);
    expect(probe.reason).toContain("WAF");

    const csvSnap = buildCsvSnapshotAttachment("wave4-snapshot", [
      {
        label: "Observed stage",
        value: 23.61,
        unit: "ft",
        threshold: 17.5,
        observedAt: "2026-12-09T04:00:00Z",
        sourceUrl: "https://api.water.noaa.gov/nwps/v1/gauges/CIRI2",
      },
    ]);
    expect(csvSnap.name).toBe("wave4-snapshot.csv");
    expect(csvSnap.contentType).toBe("text/csv");
    expect(validateAttachments([csvSnap]).errors).toEqual([]);
  });
});

describe("Wave 4 new zero-key official adapters", () => {
  it("mines FRED/BLS CPI CSV release & Cleveland Fed nowcast", async () => {
    const market = mkMarket({
      address: "0x787ccc4ef4dd5ff630b5c92e2832166d13b6e582",
      question: "Will BLS publish Nov 2026 CPI showing a 12-month all-items increase of 3.7% or more by Dec 10, 2026 21:30 UTC?",
      odds: { yes: 0.767, no: 0.233 },
      dataSources: ["https://www.bls.gov/cpi/news.htm"],
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("fred.stlouisfed.org")) {
        return new Response(
          "observation_date,CPIAUCNS\n2025-11-01,324.122\n2026-10-01,337.511\n2026-11-01,337.000\n",
          { status: 200, headers: { "content-type": "text/csv" } },
        );
      }
      return new Response("", { status: 404 });
    };

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand?.adapter).toBe("official-statistics");
    expect(cand?.direction).toBe("YES"); // 337 / 324.122 - 1 = +4.0% >= 3.7%
    expect(cand?.impliedYesProbability).toBe(0.98);
    expect(cand?.links).toEqual(["https://fred.stlouisfed.org/graph/fredgraph.csv?id=CPIAUCNS&cosd=2024-01-01"]);
    expect(cand?.note).toContain("4%");
  });

  it("mines Eurostat JSON-stat 2.0 HICP inflation & Brazil IBGE/BCB IPCA", async () => {
    const euMarket = mkMarket({
      question: "Will Eurostat report Euro area HICP annual inflation at 2.5% or higher for Nov 2026?",
      dataSources: ["https://ec.europa.eu/eurostat"],
    });
    const euFetch: typeof fetch = async () =>
      jsonRes({
        updated: "2026-12-01T11:00:00+0100",
        value: { "0": 2.6, "1": 2.8 },
        dimension: { time: { category: { index: { "2026-10": 0, "2026-11": 1 } } } },
      });
    const euCand = await mineEvidenceForMarket(euMarket, { fetchFn: euFetch, nowMs: NOW });
    expect(euCand?.adapter).toBe("official-statistics");
    expect(euCand?.direction).toBe("YES");
    expect(euCand?.note).toContain("2.8%");

    const brMarket = mkMarket({
      address: "0x829818f0b3fdf066746c9824331f9f9c6f5b14f0",
      question: "Will IBGE report Brazil's Nov 2026 IPCA monthly change at ≥0.35% (2 decimals) in its Dec 11, 2026 release?",
      dataSources: ["https://www.ibge.gov.br/en/indicators.html"],
    });
    const brFetch: typeof fetch = async (input) => {
      if (String(input).includes("apisidra.ibge.gov.br")) {
        return jsonRes([{ V: "0.41", D3C: "202610", D3N: "outubro 2026" }]);
      }
      return jsonRes({ value: [{ Data: "2026-12-04", Mediana: 0.44 }] });
    };
    const brCand = await mineEvidenceForMarket(brMarket, { fetchFn: brFetch, nowMs: NOW });
    expect(brCand?.adapter).toBe("official-statistics");
    expect(brCand?.direction).toBe("YES");
    expect(brCand?.note).toContain("0.44%");
  });

  it("mines EIA Weekly Gas Storage HTML + NOAA CPC CONUS HDDs and INA Alerta", async () => {
    const eiaMarket = mkMarket({
      address: "0x1340f8f42377054932a7f9ffd5d1d590a5992567",
      category: "weather_energy_crops",
      question: "Will EIA's weekly gas storage report on Dec 10, 2026 show a Lower 48 net withdrawal of ≥50 Bcf for the week ending Dec 4?",
      dataSources: ["https://ir.eia.gov/ngs/ngs.html"],
    });
    const eiaFetch: typeof fetch = async (input) => {
      if (String(input).includes("ir.eia.gov")) {
        return new Response(
          "Working gas in storage was 3,834 Bcf as of Friday, November 27, 2026, according to EIA estimates. This represents a net decrease of 24 Bcf from the previous week.",
          { status: 200, headers: { "content-type": "text/html" } },
        );
      }
      const cols = ["Region", "20261121", "20261122", "20261123", "20261124", "20261125", "20261126", "20261127", "20261128", "20261129", "20261130", "20261201", "20261202", "20261203", "20261204"];
      const vals = ["CONUS", "13", "14", "16", "22", "23", "21", "19", "17", "17", "18", "19", "18", "17", "15"];
      return new Response(`${cols.join("|")}\n${vals.join("|")}\n`, { status: 200 });
    };
    const eiaCand = await mineEvidenceForMarket(eiaMarket, { fetchFn: eiaFetch, nowMs: NOW });
    expect(eiaCand?.adapter).toBe("weather-energy-extra");
    expect(eiaCand?.direction).toBe("NO"); // 121 HDD < 128 HDD -> est ~20 Bcf < 50 Bcf
    expect(eiaCand?.note).toContain("3834 Bcf");
    expect(eiaCand?.note).toContain("121 HDD");

    const inaMarket = mkMarket({
      category: "weather_energy_crops",
      question: "Will the Parana River at Rosario read 4.85 m or higher at 09:00 UTC on Dec 9, 2026, per INA Alerta series 29435?",
      dataSources: ["https://alerta.ina.gob.ar/"],
    });
    const inaCand = await mineEvidenceForMarket(inaMarket, {
      fetchFn: async () => jsonRes([{ timestart: "2026-12-09T03:00:00Z", valor: 4.92 }]),
      nowMs: NOW,
    });
    expect(inaCand?.adapter).toBe("weather-energy-extra");
    expect(inaCand?.direction).toBe("YES");
    expect(inaCand?.note).toContain("4.92 m");
  });

  it("mines npm dist-tags, PyPI RSS feeds, generalized NWS CLI stations, and UK/Brazil parliament APIs", async () => {
    const npmMarket = mkMarket({
      category: "releases_standards",
      question: "Will npm package typescript publish version 7.1.0 by Dec 11, 2026?",
      dataSources: ["https://www.npmjs.com/package/typescript"],
    });
    const npmCand = await mineEvidenceForMarket(npmMarket, {
      fetchFn: async () => jsonRes({ latest: "7.0.2", rc: "7.1.1-rc" }),
      nowMs: NOW,
    });
    expect(npmCand?.adapter).toBe("software-releases");
    expect(npmCand?.direction).toBe("NO");
    expect(npmCand?.note).toContain('latest="7.0.2"');

    const pypiMarket = mkMarket({
      category: "releases_standards",
      question: "Will django 6.1.4 be published on pypi.org by Dec 11, 2026?",
      dataSources: ["https://pypi.org/project/django/"],
    });
    const pypiCand = await mineEvidenceForMarket(pypiMarket, {
      fetchFn: async () =>
        new Response(
          `<rss><channel><item><title>6.1.4</title><link>https://pypi.org/project/django/6.1.4/</link><pubDate>Wed, 09 Dec 2026 02:00:00 GMT</pubDate></item></channel></rss>`,
          { status: 200 },
        ),
      nowMs: NOW,
    });
    expect(pypiCand?.adapter).toBe("software-releases");
    expect(pypiCand?.direction).toBe("YES");

    const chiMarket = mkMarket({
      category: "weather_energy_crops",
      question: "Will Chicago's maximum temperature on Dec 10, 2026 be 35°F or higher per NWS?",
      dataSources: ["https://forecast.weather.gov/product.php?site=NWS&product=CLI&issuedby=ORD"],
    });
    const chiCand = await mineEvidenceForMarket(chiMarket, {
      fetchFn: async () =>
        jsonRes({
          properties: {
            generatedAt: "2026-12-09T03:00:00Z",
            periods: [
              { name: "Thursday", startTime: "2026-12-10T06:00:00-06:00", endTime: "2026-12-10T18:00:00-06:00", isDaytime: true, temperature: 29, temperatureUnit: "F" },
              { name: "Thursday Night", startTime: "2026-12-10T18:00:00-06:00", endTime: "2026-12-11T06:00:00-06:00", isDaytime: false, temperature: 18, temperatureUnit: "F" },
            ],
          },
        }),
      nowMs: NOW,
    });
    expect(chiCand?.adapter).toBe("nws-climate");
    expect(chiCand?.direction).toBe("NO");
    expect(chiCand?.note).toContain("29°F");

    const ukMarket = mkMarket({
      category: "votes_government",
      listedAt: "2026-12-09T01:00:00Z",
      question: "Will the UK House of Commons pass the Finance Bill motion on Dec 9, 2026?",
      dataSources: ["https://votes.parliament.uk"],
    });
    const ukCand = await mineEvidenceForMarket(ukMarket, {
      fetchFn: async () =>
        jsonRes([{ DivisionId: 2524, Date: "2026-12-09T03:30:00Z", Title: "Finance Bill", AyeCount: 310, NoCount: 205 }]),
      nowMs: NOW,
    });
    expect(ukCand?.adapter).toBe("parliament-votes");
    expect(ukCand?.direction).toBe("YES");

    const brSenMarket = mkMarket({
      category: "votes_government",
      listedAt: "2026-12-09T01:00:00Z",
      question: "Will Brazil's Senate approve PL 2.331/2022?",
      dataSources: ["https://www25.senado.leg.br/web/atividade/materias/-/materia/171663"],
    });
    const brSenCand = await mineEvidenceForMarket(brSenMarket, {
      fetchFn: async () =>
        jsonRes({
          MovimentacaoMateria: {
            Materia: {
              IdentificacaoMateria: { DescricaoIdentificacaoMateria: "PL 2331/2022", IndicadorTramitando: "Nao" },
              OrdensDoDia: { OrdemDoDia: [{ DataSessao: "2026-12-09T03:15:00Z", DescricaoResultado: "Aprovado o substitutivo" }] },
            },
          },
        }),
      nowMs: NOW,
    });
    expect(brSenCand?.adapter).toBe("parliament-votes");
    expect(brSenCand?.direction).toBe("YES");
  });

  it("grounds Cleveland Fed CPI nowcast link, excludes non-IPCA IBGE markets, and calibrates USGS volcano probabilities", async () => {
    const pimMarket = mkMarket({
      question: "Will IBGE's PIM-PF Regional for Oct 2026 show seasonally adjusted output down m/m in 8+ of 15 areas?",
      dataSources: ["https://www.ibge.gov.br/en/statistics/economic/industry.html"],
    });
    expect(matchAdaptersForMarket(pimMarket)).toEqual(["primary-datasource"]);

    const cpiUnpublished = mkMarket({
      question: "Will BLS publish Nov 2026 CPI showing a 12-month all-items increase of 3.7% or more?",
      dataSources: ["https://www.bls.gov/cpi/news.htm"],
    });
    const cpiCand = await mineEvidenceForMarket(cpiUnpublished, {
      fetchFn: async (input) => {
        const u = String(input);
        if (u.includes("fred.stlouisfed.org")) {
          return new Response("observation_date,CPIAUCNS\n2025-11-01,324.122\n2026-10-01,336.000\n", {
            status: 200,
            headers: { "content-type": "text/csv" },
          });
        }
        return new Response(
          "<table><tr><td>November 2026</td><td>0.28</td><td>0.25</td><td>0.22</td><td>0.21</td></tr></table>" +
            "<table><tr><td>November 2026</td><td>3.94</td><td>3.31</td><td>2.85</td><td>2.74</td></tr></table>",
          { status: 200, headers: { "content-type": "text/html" } },
        );
      },
      nowMs: NOW,
    });
    expect(cpiCand?.links).toContain("https://www.clevelandfed.org/indicators-and-data/inflation-nowcasting");

    const volcanoErupting = mkMarket({
      category: "weather_energy_crops",
      question: "Will Kilauea erupt before Dec 11, 2026?",
      dataSources: ["https://www.usgs.gov/volcanoes/kilauea/volcano-updates"],
    });
    const volCand = await mineEvidenceForMarket(volcanoErupting, {
      fetchFn: async () =>
        jsonRes([{ volcano_name: "Kilauea", vnum: "332010", sent_utc: "2026-12-09 03:30:00", alert_level: "WARNING", color_code: "RED" }]),
      nowMs: NOW,
    });
    expect(volCand?.direction).toBe("YES");
    expect(volCand?.impliedYesProbability).toBe(0.88);
  });

  it("mines DefiLlama protocol/chain TVL, crates.io releases, specialized Wikipedia projections, and arXiv Atom feeds", async () => {
    const llamaProto = mkMarket({
      category: "crypto",
      question: "Will Aave TVL on DefiLlama exceed $15 billion on Dec 11, 2026?",
      dataSources: ["https://defillama.com/protocol/aave"],
    });
    const protoCand = await mineEvidenceForMarket(llamaProto, {
      fetchFn: async () => new Response("16450000000.25", { status: 200 }),
      nowMs: NOW,
    });
    expect(protoCand?.adapter).toBe("defillama-tvl");
    expect(protoCand?.direction).toBe("YES");
    expect(protoCand?.impliedYesProbability).toBeGreaterThan(0.55);

    const llamaChain = mkMarket({
      category: "crypto",
      question: "Will Base TVL on DefiLlama reach $4.5B or higher by Dec 11, 2026?",
      dataSources: ["https://defillama.com/chain/Base"],
    });
    const chainCand = await mineEvidenceForMarket(llamaChain, {
      fetchFn: async () => jsonRes([{ name: "Base", gecko_id: "base", tvl: 3_800_000_000 }]),
      nowMs: NOW,
    });
    expect(chainCand?.adapter).toBe("defillama-tvl");
    expect(chainCand?.direction).toBe("NO");

    const crateMarket = mkMarket({
      category: "releases_standards",
      question: "Will crate serde publish version 1.0.230 on crates.io by Dec 11, 2026?",
      dataSources: ["https://crates.io/crates/serde"],
    });
    expect(matchAdaptersForMarket(crateMarket)).toContain("software-releases");
    const crateCand = await mineEvidenceForMarket(crateMarket, {
      fetchFn: async () =>
        jsonRes({
          crate: {
            max_stable_version: "1.0.230",
            max_version: "1.0.230",
            newest_version: "1.0.230",
            updated_at: "2026-12-09T02:15:00Z",
          },
        }),
      nowMs: NOW,
    });
    expect(crateCand?.adapter).toBe("software-releases");
    expect(crateCand?.direction).toBe("YES");
    expect(crateCand?.impliedYesProbability).toBe(0.98);

    const wikiMarket = mkMarket({
      category: "niche_communities",
      question: "Will English Wikipedia siteinfo API show ≥7,275,500 articles at 12:00 UTC on Dec 10, 2026?",
      dataSources: ["https://en.wikipedia.org/wiki/Special:Statistics"],
    });
    expect(matchAdaptersForMarket(wikiMarket)).toContain("primary-datasource-wiki");
    const wikiCand = await mineEvidenceForMarket(wikiMarket, {
      fetchFn: async () => jsonRes({ query: { statistics: { articles: 7_272_000, pages: 64_500_000 } } }),
      nowMs: NOW,
    });
    expect(wikiCand?.adapter).toBe("primary-datasource-wiki");
    expect(wikiCand?.direction).toBe("NO");
    expect(typeof wikiCand?.impliedYesProbability).toBe("number");
    expect(findResolutionClaims(wikiCand!.note)).toEqual([]);

    const arxivMarket = mkMarket({
      category: "niche_communities",
      question: "Will arXiv paper 2612.01234 be published on arxiv.org by Dec 11, 2026?",
      dataSources: ["https://arxiv.org/abs/2612.01234"],
    });
    expect(matchAdaptersForMarket(arxivMarket)).toContain("primary-datasource-wiki");
    const arxivCand = await mineEvidenceForMarket(arxivMarket, {
      fetchFn: async () =>
        new Response(
          `<?xml version="1.0" encoding="UTF-8"?><feed><opensearch:totalResults>1</opensearch:totalResults><entry><id>http://arxiv.org/abs/2612.01234v1</id><published>2026-12-09T01:00:00Z</published><title>Verifiable Forecasting Agents</title></entry></feed>`,
          { status: 200, headers: { "content-type": "application/atom+xml" } },
        ),
      nowMs: NOW,
    });
    expect(arxivCand?.adapter).toBe("arxiv-api");
    expect(arxivCand?.direction).toBe("YES");
    expect(arxivCand?.impliedYesProbability).toBe(0.98);
  });

  it("supports standalone --files curated submissions without --note/--link and scans >20 specialized Wave 4 markets", async () => {
    const dir = await mkdtemp(join(tmpdir(), "delphi-wave4-files-"));
    try {
      const csvFile = join(dir, "council-tally.csv");
      await writeFile(csvFile, "date,motion,yes_votes,no_votes\n2026-12-09,EX1.3,22,4\n", "utf8");
      const fixtureFile = join(dir, "wave4-30-markets.json");

      // Build 25 specialized markets where #1..#22 have zero edge (implied=0.52 vs market=0.50) and #23 has huge edge (0.95 vs 0.50)
      const manyMarkets: CompetitionMarket[] = Array.from({ length: 25 }, (_, idx) =>
        mkMarket({
          address: `0x${String(idx + 1).padStart(40, "0")}`,
          question: `Will NWS gauge CIRI2 read >= 17.5 ft on market #${idx + 1}?`,
          category: "weather_energy_crops",
          odds: { yes: 0.5, no: 0.5 },
          potsRemaining: { judgement: "20000000", settlement: "30000000" },
          listedAt: idx === 22 ? "2026-12-09T03:45:00Z" : "2026-12-08T01:00:00Z",
          dataSources: ["https://water.noaa.gov/gauges/ciri2"],
        }),
      );
      const councilAddr = "0x9999999999999999999999999999999999999999";
      manyMarkets.push(
        mkMarket({
          address: councilAddr,
          category: "cities_local",
          question: "Will City Council adopt motion EX1.3 on Dec 9, 2026?",
          dataSources: ["https://council.gov.org/agenda"],
        }),
      );
      await writeFile(fixtureFile, JSON.stringify(manyMarkets), "utf8");

      // 1) Standalone --files + --direction YES without --note or --link
      const fileOnlyCfg = loadConfig(
        [
          "--dry-run",
          "--market",
          councilAddr,
          "--files",
          csvFile,
          "--direction",
          "YES",
          "--no-url-verify",
          "--fixture",
          fixtureFile,
          "--state-file",
          join(dir, "state1.json"),
        ],
        {},
        true,
      );
      const fileReport = await runEvidenceMiner(fileOnlyCfg, {
        nowMs: NOW,
        mineFn: async () => null,
      });
      expect(fileReport.wouldSubmitCount).toBe(1);
      expect(fileReport.evaluations[0]?.candidate?.adapter).toBe("curated-attachment");
      expect(fileReport.evaluations[0]?.candidate?.direction).toBe("YES");
      expect(fileReport.evaluations[0]?.candidate?.files).toHaveLength(1);

      // 2) Full-catalog Wave 4 scan: market #23 (fresh <2h + high signed edge) is prioritized first and not cut off by old 20-market scanBudget!
      const wave4Cfg = loadConfig(
        [
          "--dry-run",
          "--max-submits",
          "2",
          "--no-url-verify",
          "--fixture",
          fixtureFile,
          "--state-file",
          join(dir, "state2.json"),
        ],
        {},
        true,
      );
      const wave4Report = await runEvidenceMiner(wave4Cfg, {
        nowMs: NOW,
        mineFn: async (m) => {
          const isHighEdge = m.address.endsWith("23");
          return {
            marketAddress: m.address,
            marketQuestion: m.question,
            adapter: "noaa-hydrology",
            direction: "YES",
            observedAt: "2026-12-09T03:50:00Z",
            factDate: "2026-12-09",
            summary: `Gauge reading for ${m.address}`,
            note: `As of 2026-12-09 (2026-12-09T03:50:00Z): Official NOAA NWPS gauge record reports observed stage 19.4 ft valid 2026-12-09T03:50:00Z. The market's stated threshold is 17.5 ft.`,
            links: ["https://api.water.noaa.gov/nwps/v1/gauges/CIRI2"],
            dataPoints: [
              {
                label: "Observed stage",
                value: 19.4,
                unit: "ft",
                threshold: 17.5,
                observedAt: "2026-12-09T03:50:00Z",
                sourceUrl: "https://api.water.noaa.gov/nwps/v1/gauges/CIRI2",
              },
            ],
            sourceAuthority: "primary_official",
            confidence: 0.9,
            impliedYesProbability: isHighEdge ? 0.92 : 0.54,
            factFingerprint: `fp-${m.address}`,
          };
        },
      });
      expect(wave4Report.evaluatedCount).toBe(25);
      expect(wave4Report.wouldSubmitCount).toBe(1);
      expect(wave4Report.evaluations[0]?.ranked.market.address).toBe(`0x${"23".padStart(40, "0")}`);
      expect(wave4Report.evaluations[0]?.action).toBe("would_submit_dry_run");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("strips large <script>/<style>/<svg> prefixes in primary-datasource before 60KB truncation and preserves concurrency=4 order", async () => {
    const bigHead = `<style>${"body{color:#000}".repeat(4500)}</style><script>${"var x=1;".repeat(6000)}</script><svg>${"<path d='M0 0'/>".repeat(3000)}</svg>`;
    expect(bigHead.length).toBeGreaterThan(120_000);
    const bigHtml = `<html><head><title>Fuel Update</title>${bigHead}</head><body><p>December 03, 2026 - E10 RON 95-III ceiling cut to 18,580 VND/litre.</p></body></html>`;

    const extracted = extractHtmlTitleAndDatedSnippet(bigHtml);
    expect(extracted.title).toBe("Fuel Update");
    expect(extracted.foundDate).toBe("December 03, 2026");
    expect(extracted.datedSnippet).toContain("18,580 VND/litre");

    const hugeUnclosed = `${" ".repeat(1_049_000)}<script>2026-12-09`;
    expect(extractHtmlTitleAndDatedSnippet(hugeUnclosed).datedSnippet).toBeUndefined();

    const dir = await mkdtemp(join(tmpdir(), "delphi-conc-"));
    try {
      const fixtureFile = join(dir, "conc-markets.json");
      const markets: CompetitionMarket[] = Array.from({ length: 8 }, (_, idx) =>
        mkMarket({
          address: `0x${String(idx + 1).padStart(40, "0")}`,
          question: `Will NWS gauge CIRI2 read >= 17.5 ft on market #${idx + 1}?`,
          category: "weather_energy_crops",
          odds: { yes: 0.5, no: 0.5 },
          potsRemaining: { judgement: `${20_000_000 - idx * 100_000}`, settlement: "30000000" },
          listedAt: "2026-12-09T03:30:00Z",
          dataSources: ["https://water.noaa.gov/gauges/ciri2"],
        }),
      );
      await writeFile(fixtureFile, JSON.stringify(markets), "utf8");

      let inFlight = 0;
      let maxInFlight = 0;
      const cfg = loadConfig(
        [
          "--dry-run",
          "--max-submits",
          "2",
          "--min-edge",
          "0.12",
          "--no-url-verify",
          "--fixture",
          fixtureFile,
          "--state-file",
          join(dir, "state.json"),
        ],
        {},
        true,
      );

      const report = await runEvidenceMiner(cfg, {
        nowMs: NOW,
        mineFn: async (m) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 20));
          inFlight -= 1;
          const idxNum = Number(m.address.slice(-2));
          const pass = idxNum === 5 || idxNum === 7;
          return {
            marketAddress: m.address,
            marketQuestion: m.question,
            adapter: "noaa-hydrology",
            direction: "YES",
            observedAt: "2026-12-09T03:50:00Z",
            factDate: "2026-12-09",
            summary: `Gauge reading for ${m.address}`,
            note: `As of 2026-12-09 (2026-12-09T03:50:00Z): Official NOAA NWPS gauge reports 19.4 ft vs 17.5 ft.`,
            links: ["https://api.water.noaa.gov/nwps/v1/gauges/CIRI2"],
            dataPoints: [
              {
                label: "Observed stage",
                value: 19.4,
                unit: "ft",
                threshold: 17.5,
                observedAt: "2026-12-09T03:50:00Z",
                sourceUrl: "https://api.water.noaa.gov/nwps/v1/gauges/CIRI2",
              },
            ],
            sourceAuthority: "primary_official",
            confidence: 0.9,
            impliedYesProbability: pass ? 0.92 : 0.54,
            factFingerprint: `fp-${m.address}`,
          };
        },
      });

      expect(maxInFlight).toBe(4);
      expect(report.evaluatedCount).toBe(7);
      expect(report.wouldSubmitCount).toBe(2);
      expect(report.evaluations.map((e) => Number(e.ranked.market.address.slice(-2)))).toEqual([
        1, 2, 3, 4, 5, 6, 7,
      ]);
      expect(report.evaluations.slice(0, 4).every((e) => e.action === "skipped_low_information")).toBe(true);
      expect(report.evaluations[4]?.action).toBe("would_submit_dry_run");
      expect(report.evaluations[5]?.action).toBe("skipped_low_information");
      expect(report.evaluations[6]?.action).toBe("would_submit_dry_run");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
