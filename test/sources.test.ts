import { describe, expect, it } from "vitest";
import { extractIcaoCode } from "../src/sources/aviation-weather.js";
import { mineEvidenceForMarket } from "../src/sources/index.js";
import type { CompetitionMarket } from "../src/types.js";

const NOW = Date.parse("2026-12-07T04:00:00Z");

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("multi-source evidence adapters", () => {
  it("mines NOAA NWPS river hydrology observed + RFC forecast data", async () => {
    const market: CompetitionMarket = {
      address: "0xe438f9d45b47f15bfabc3c845208312d4d1f3c8b",
      question: "Will the Mississippi River at St. Louis (EADM7) be at or above 4.2 ft at 12:00 UTC on Dec 9, 2026, per NWS NWPS?",
      category: "weather_energy_crops",
      status: "open",
      odds: { yes: 0.52, no: 0.48 },
      evidenceCutoffAt: "2026-12-08T12:00:00Z",
      dataSources: ["https://water.noaa.gov/gauges/eadm7"],
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/stageflow/forecast")) {
        return jsonResponse({
          issuedTime: "2026-12-07T02:30:00Z",
          primaryUnits: "ft",
          data: [{ validTime: "2026-12-09T12:00:00Z", primary: 4.9 }],
        });
      }
      return jsonResponse({
        name: "Mississippi River at St. Louis",
        status: {
          observed: {
            primary: 5.1,
            primaryUnit: "ft",
            secondary: 124,
            secondaryUnit: "kcfs",
            validTime: "2026-12-07T03:00:00Z",
          },
        },
      });
    };

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand).not.toBeNull();
    expect(cand?.adapter).toBe("noaa-hydrology");
    expect(cand?.direction).toBe("YES");
    expect(cand?.dataPoints.length).toBe(2);
    expect(cand?.note).toContain("5.1 ft");
    expect(cand?.note).toContain("4.9 ft");
    expect(cand?.links).toEqual([
      "https://api.water.noaa.gov/nwps/v1/gauges/EADM7",
      "https://api.water.noaa.gov/nwps/v1/gauges/EADM7/stageflow/forecast",
    ]);
  });

  it("mines WSV PEGELONLINE Rhine gauge telemetry + 48h trend", async () => {
    const market: CompetitionMarket = {
      address: "0xe5127be6d9168bb0227fd39431182bf56c1c2a14",
      question: "Will the Rhine gauge at Kaub read at least 75 cm (WSV Pegelonline, W) on Dec 9, 2026 at 13:00 CET (12:00 UTC)?",
      category: "weather_energy_crops",
      status: "open",
      odds: { yes: 0.308, no: 0.692 },
      evidenceCutoffAt: "2026-12-08T12:00:00Z",
      dataSources: ["https://pegelonline.wsv.de/gast/stammdaten?pegelnr=25700100"],
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("currentmeasurement")) {
        return jsonResponse({ timestamp: "2026-12-07T04:15:00+01:00", value: 88 });
      }
      return jsonResponse([
        { timestamp: "2026-12-05T04:15:00+01:00", value: 100 },
        { timestamp: "2026-12-07T04:15:00+01:00", value: 88 },
      ]);
    };

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand).not.toBeNull();
    expect(cand?.adapter).toBe("pegelonline-hydrology");
    expect(cand?.direction).toBe("YES"); // 88 - 6 * (1 + 0.65) ~ 78.1 >= 75
    expect(cand?.note).toContain("88 cm");
    expect(cand?.note).toContain("-6 cm/day");
  });

  it("mines AviationWeather METAR + Open-Meteo hourly forecast", async () => {
    const market: CompetitionMarket = {
      address: "0xc291b7106cc3f514bd4a5c9862a419a308b7d6c8",
      question: "Will the 12:00 UTC METAR for Moscow Sheremetyevo (UUEE) on Dec 8, 2026 report -1°C or lower?",
      category: "weather_energy_crops",
      status: "open",
      odds: { yes: 0.638, no: 0.362 },
      evidenceCutoffAt: "2026-12-07T08:00:00Z",
      dataSources: ["https://www.aviationweather.gov/metar/data?ids=uuee"],
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("aviationweather.gov")) {
        return jsonResponse([
          {
            icaoId: "UUEE",
            reportTime: "2026-12-07T03:15:00.000Z",
            temp: -2,
            dewp: -3,
            wxString: "-SN",
            rawOb: "SPECI UUEE 070315Z 25008KT 8000 -SN M02/M03",
            lat: 55.9726,
            lon: 37.4146,
          },
        ]);
      }
      return jsonResponse({
        hourly: {
          time: ["2026-12-08T11:00", "2026-12-08T12:00"],
          temperature_2m: [-3.5, -4.2],
        },
      });
    };

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand).not.toBeNull();
    expect(cand?.adapter).toBe("aviation-weather");
    expect(cand?.direction).toBe("YES");
    expect(cand?.note).toContain("-4.2°C");
  });

  it("mines NOAA SWPC Planetary K-index + 3-Day Forecast", async () => {
    const market: CompetitionMarket = {
      address: "0x753cfef1272067f5acf9c49945e01f8a6a9a3dcf",
      question: "Will NOAA SWPC's planetary K-index reach 5.00 or higher in any 3-hour period from Dec 5 to Dec 10, 2026 UTC?",
      category: "weather_energy_crops",
      status: "open",
      odds: { yes: 0.316, no: 0.684 },
      evidenceCutoffAt: "2026-12-09T23:59:00Z",
      dataSources: ["https://services.swpc.noaa.gov/json/planetary_k_index_1m.json"],
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("planetary-k-index.json")) {
        return jsonResponse([
          { time_tag: "2026-12-06T21:00:00", Kp: 2.33 },
          { time_tag: "2026-12-07T00:00:00", Kp: 2.67 },
        ]);
      }
      return new Response(
        ":Issued: 2026 Dec 07 0030 UTC\n00-03UT        2.33         3.00         3.33\n03-06UT        2.67         2.67         3.00\n",
        { status: 200, headers: { "content-type": "text/plain" } },
      );
    };

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand).not.toBeNull();
    expect(cand?.adapter).toBe("noaa-space-weather");
    expect(cand?.direction).toBe("NO");
    expect(cand?.note).toContain("maximum 3-hour Kp of 3.33");
  });

  it("mines NWS Central Park NYC climate forecast and USGS Kilauea status", async () => {
    const nycMarket: CompetitionMarket = {
      address: "0x9a6645fbd87058b37eeef4aa7b87bab54f6a3879",
      question: "Will Central Park's minimum temperature on Dec 10, 2026 be 38°F or higher per the NWS Climatological Report (Daily) for NYC?",
      category: "weather_energy_crops",
      status: "open",
      odds: { yes: 0.474, no: 0.526 },
      evidenceCutoffAt: "2026-12-09T05:00:00Z",
      dataSources: ["https://forecast.weather.gov/product.php?site=NWS&product=CLI&issuedby=NYC"],
    };

    const nycFetch: typeof fetch = async () =>
      jsonResponse({
        properties: {
          generatedAt: "2026-12-07T03:00:00Z",
          periods: [
            {
              name: "Thursday",
              startTime: "2026-12-10T06:00:00-05:00",
              endTime: "2026-12-10T18:00:00-05:00",
              isDaytime: true,
              temperature: 48,
              temperatureUnit: "F",
              shortForecast: "Partly Sunny",
            },
            {
              name: "Thursday Night",
              startTime: "2026-12-10T18:00:00-05:00",
              endTime: "2026-12-11T06:00:00-05:00",
              isDaytime: false,
              temperature: 34,
              temperatureUnit: "F",
              shortForecast: "Mostly Clear",
            },
          ],
        },
      });

    const nycCand = await mineEvidenceForMarket(nycMarket, { fetchFn: nycFetch, nowMs: NOW });
    expect(nycCand?.adapter).toBe("nws-climate");
    expect(nycCand?.direction).toBe("NO");
    expect(nycCand?.note).toContain("34°F");

    const kilaueaMarket: CompetitionMarket = {
      address: "0x736881742146118313d7280fda6e396ec9a8fd92",
      question: "Will Kīlauea lava fountaining episode 58 begin before Dec 9, 2026 00:00 HST, per HVO?",
      category: "weather_energy_crops",
      status: "open",
      odds: { yes: 0.479, no: 0.521 },
      evidenceCutoffAt: "2026-12-08T12:00:00Z",
      dataSources: ["https://www.usgs.gov/volcanoes/kilauea/volcano-updates"],
    };

    const usgsFetch: typeof fetch = async () =>
      jsonResponse([
        {
          volcano_name: "Kilauea",
          vnum: "332010",
          sent_utc: "2026-12-07 01:00:00",
          alert_level: "WATCH",
          color_code: "ORANGE",
        },
      ]);

    const kCand = await mineEvidenceForMarket(kilaueaMarket, { fetchFn: usgsFetch, nowMs: NOW });
    expect(kCand?.adapter).toBe("usgs-volcano");
    expect(kCand?.note).toContain("Alert Level WATCH");
    expect(kCand?.links).toEqual(["https://volcanoes.usgs.gov/hans-public/api/volcano/getMonitoredVolcanoes"]);
  });

  it("mines software release markets (Node.js dist/index.json & GitHub releases)", async () => {
    const market: CompetitionMarket = {
      address: "0x921e39354e4bfc18251ad1b1c80eec1a3940ab82",
      question: "Will oven-sh/bun publish a GitHub release tagged bun-v1.4.6 or later between Nov 28 and Dec 11, 2026 (UTC)?",
      category: "releases_standards",
      status: "open",
      odds: { yes: 0.54, no: 0.46 },
      evidenceCutoffAt: "2026-12-10T00:00:00Z",
      dataSources: ["https://github.com/oven-sh/bun/releases"],
    };

    const mockFetch: typeof fetch = async () =>
      jsonResponse([
        {
          tag_name: "bun-v1.4.6",
          published_at: "2026-12-06T18:00:00Z",
          html_url: "https://github.com/oven-sh/bun/releases/tag/bun-v1.4.6",
          prerelease: false,
          draft: false,
        },
      ]);

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand).not.toBeNull();
    expect(cand?.adapter).toBe("software-releases");
    expect(cand?.direction).toBe("YES");
    expect(cand?.note).toContain("published (bun-v1.4.6)");
  });

  it("mines crypto spot market with internal Polymarket calibration kept out of submitted links", async () => {
    const market: CompetitionMarket = {
      address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      question: "Will Bitcoin (BTC) trade above $100,000 on Dec 10, 2026?",
      category: "crypto",
      status: "open",
      odds: { yes: 0.5, no: 0.5 },
      evidenceCutoffAt: "2026-12-09T23:59:00Z",
      dataSources: ["https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT"],
    };

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("binance.com")) {
        return jsonResponse({
          symbol: "BTCUSDT",
          lastPrice: "103250.50",
          priceChangePercent: "2.45",
          highPrice: "104000.00",
          lowPrice: "100100.00",
          quoteVolume: "1800000000",
        });
      }
      return jsonResponse([
        {
          question: "Will BTC trade above $100k in December?",
          outcomePrices: "[\"0.68\", \"0.32\"]",
          slug: "btc-100k-dec",
        },
      ]);
    };

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand).not.toBeNull();
    expect(cand?.adapter).toBe("crypto-spot");
    expect(cand?.direction).toBe("YES");
    expect(cand?.dislocationNote).toContain("Polymarket");
    expect(cand?.links.every((l) => !l.includes("polymarket"))).toBe(true);
  });

  it("mines Wikipedia siteinfo API through primary-datasource adapter", async () => {
    const market: CompetitionMarket = {
      address: "0x7a17b76f7f1cda20e8bc5a88166c4732e6db39f5",
      question: "Will English Wikipedia siteinfo API show ≥7,275,500 articles at 12:00 UTC on Dec 10, 2026?",
      category: "niche_communities",
      status: "open",
      odds: { yes: 0.635, no: 0.365 },
      evidenceCutoffAt: "2026-12-09T11:00:00Z",
      dataSources: [
        "https://en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics&format=json",
      ],
    };

    const mockFetch: typeof fetch = async () =>
      jsonResponse({
        query: { statistics: { articles: 7276120, pages: 64500000, edits: 1300000000 } },
      });

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand).not.toBeNull();
    expect(cand?.adapter).toBe("primary-datasource-wiki");
    expect(cand?.direction).toBe("YES");
    expect(cand?.note).toContain("7,276,120");
  });

  it("extracts parenthesized ICAO code without matching lowercase words and falls back to MET Norway when Open-Meteo stalls", async () => {
    const market: CompetitionMarket = {
      address: "0x64f61950532853d162d36b640098eaabaf750497",
      question: "Will the 12:00 UTC METAR for Warsaw Chopin (EPWA) on Dec 9, 2026 show temperature above 0°C, per aviationweather.gov?",
      category: "weather_energy_crops",
      status: "open",
      odds: { yes: 0.483, no: 0.517 },
      evidenceCutoffAt: "2026-12-08T12:00:00Z",
      dataSources: ["https://aviationweather.gov/metar/data"],
    };

    expect(extractIcaoCode(market)).toBe("EPWA");

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("aviationweather.gov")) {
        expect(url).toContain("ids=EPWA");
        return jsonResponse([
          {
            icaoId: "EPWA",
            reportTime: "2026-12-07T15:30:00.000Z",
            temp: 0,
            dewp: 0,
            wxString: "BR",
            rawOb: "METAR EPWA 071530Z 26007KT 5000 BR OVC002 00/00 Q1034",
            lat: 52.163,
            lon: 20.961,
          },
        ]);
      }
      if (url.includes("open-meteo.com")) {
        const err = new Error("The operation was aborted due to timeout");
        err.name = "TimeoutError";
        throw err;
      }
      if (url.includes("api.met.no")) {
        return jsonResponse({
          properties: {
            timeseries: [
              {
                time: "2026-12-09T12:00:00Z",
                data: { instant: { details: { air_temperature: -0.2 } } },
              },
            ],
          },
        });
      }
      return jsonResponse({}, 404);
    };

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand).not.toBeNull();
    expect(cand?.adapter).toBe("aviation-weather");
    expect(cand?.direction).toBe("NO");
    expect(cand?.note).toContain("MET Norway Locationforecast 2.0 NWP");
    expect(cand?.note).toContain("-0.2°C");
  });

  it("handles GitHub prerelease targets and computes release cadence without false negatives", async () => {
    const market: CompetitionMarket = {
      address: "0x22776b52a93a908defa2ef7f106e6aca839372a9",
      question: "Will Kubernetes v1.38.0-rc.1 be published as a GitHub release by Dec 10, 2026 06:00 UTC?",
      category: "releases_standards",
      status: "open",
      odds: { yes: 0.778, no: 0.222 },
      evidenceCutoffAt: "2026-12-09T06:00:00Z",
      dataSources: ["https://github.com/kubernetes/kubernetes/releases"],
    };

    const mockFetch: typeof fetch = async () =>
      jsonResponse([
        {
          tag_name: "v1.38.0-rc.0",
          published_at: "2026-12-04T16:19:04Z",
          html_url: "https://github.com/kubernetes/kubernetes/releases/tag/v1.38.0-rc.0",
          prerelease: true,
          draft: false,
        },
        {
          tag_name: "v1.37.3",
          published_at: "2026-11-25T14:55:41Z",
          html_url: "https://github.com/kubernetes/kubernetes/releases/tag/v1.37.3",
          prerelease: false,
          draft: false,
        },
      ]);

    const cand = await mineEvidenceForMarket(market, { fetchFn: mockFetch, nowMs: NOW });
    expect(cand).not.toBeNull();
    expect(cand?.note).toContain("v1.38.0-rc.0");
    expect(cand?.note).toContain("Target v1.38.0-rc.1");
    expect(cand?.direction).toBe("NEUTRAL");
  });
});
