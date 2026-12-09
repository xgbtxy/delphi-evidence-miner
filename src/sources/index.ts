import { createRetryingFetch, withDeadline } from "../http.js";
import type { CompetitionMarket, EvidenceCandidate } from "../types.js";
import {
  matchesAviationWeather,
  mineAviationWeatherEvidence,
} from "./aviation-weather.js";
import { matchesCryptoMarket, mineCryptoEvidence } from "./crypto-macro.js";
import { matchesElexonBmrs, mineElexonBmrsEvidence } from "./elexon-bmrs.js";
import {
  matchesNoaaHydrology,
  mineNoaaHydrologyEvidence,
  type SourceAdapterContext,
} from "./noaa-hydrology.js";
import {
  matchesNwsClimateOrVolcano,
  mineNwsClimateOrVolcanoEvidence,
} from "./nws-climate.js";
import {
  matchesOfficialStatistics,
  mineOfficialStatisticsEvidence,
} from "./official-statistics.js";
import {
  matchesParliamentVotes,
  mineParliamentVotesEvidence,
} from "./parliament-votes.js";
import { matchesPegelonline, minePegelonlineEvidence } from "./pegelonline.js";
import {
  matchesWikipediaOrArxiv,
  minePrimaryDataSourceEvidence,
  mineWikipediaOrArxivEvidence,
} from "./primary-datasource.js";
import {
  matchesSoftwareReleases,
  mineSoftwareReleaseEvidence,
} from "./software-releases.js";
import { matchesSpaceWeather, mineSpaceWeatherEvidence } from "./space-weather.js";
import { matchesUsdmDrought, mineUsdmDroughtEvidence } from "./usdm-drought.js";
import {
  matchesWeatherEnergyExtra,
  mineWeatherEnergyExtraEvidence,
} from "./weather-energy-extra.js";

export interface SourceAdapter {
  name: string;
  matches: (market: CompetitionMarket) => boolean;
  mine: (market: CompetitionMarket, ctx: SourceAdapterContext) => Promise<EvidenceCandidate | null>;
}

export const SOURCE_ADAPTERS: readonly SourceAdapter[] = [
  {
    name: "noaa-hydrology",
    matches: matchesNoaaHydrology,
    mine: mineNoaaHydrologyEvidence,
  },
  {
    name: "pegelonline-hydrology",
    matches: matchesPegelonline,
    mine: minePegelonlineEvidence,
  },
  {
    name: "aviation-weather",
    matches: matchesAviationWeather,
    mine: mineAviationWeatherEvidence,
  },
  {
    name: "noaa-space-weather",
    matches: matchesSpaceWeather,
    mine: mineSpaceWeatherEvidence,
  },
  {
    name: "software-releases",
    matches: matchesSoftwareReleases,
    mine: mineSoftwareReleaseEvidence,
  },
  {
    name: "nws-climate-volcano",
    matches: matchesNwsClimateOrVolcano,
    mine: mineNwsClimateOrVolcanoEvidence,
  },
  {
    name: "elexon-bmrs",
    matches: matchesElexonBmrs,
    mine: mineElexonBmrsEvidence,
  },
  {
    name: "usdm-drought",
    matches: matchesUsdmDrought,
    mine: mineUsdmDroughtEvidence,
  },
  {
    name: "official-statistics",
    matches: matchesOfficialStatistics,
    mine: mineOfficialStatisticsEvidence,
  },
  {
    name: "weather-energy-extra",
    matches: matchesWeatherEnergyExtra,
    mine: mineWeatherEnergyExtraEvidence,
  },
  {
    name: "parliament-votes",
    matches: matchesParliamentVotes,
    mine: mineParliamentVotesEvidence,
  },
  {
    name: "crypto-spot",
    matches: matchesCryptoMarket,
    mine: mineCryptoEvidence,
  },
  {
    name: "primary-datasource-wiki",
    matches: matchesWikipediaOrArxiv,
    mine: mineWikipediaOrArxivEvidence,
  },
  {
    name: "primary-datasource",
    matches: (m) => Array.isArray(m.dataSources) && m.dataSources.length > 0,
    mine: minePrimaryDataSourceEvidence,
  },
];

export function matchAdaptersForMarket(market: CompetitionMarket): string[] {
  return SOURCE_ADAPTERS.filter((a) => a.matches(market)).map((a) => a.name);
}

export async function mineEvidenceForMarket(
  market: CompetitionMarket,
  ctx: Partial<SourceAdapterContext> = {},
): Promise<EvidenceCandidate | null> {
  const timeoutMs = ctx.timeoutMs ?? 10_000;
  const baseFetch = ctx.fetchFn ?? fetch;
  // When using the default live fetch, apply a lightweight 1-retry guard for transient connect blips.
  const effectiveFetch = ctx.fetchFn
    ? baseFetch
    : createRetryingFetch(baseFetch, {
        timeoutMs: Math.min(timeoutMs, 8_000),
        retries: 1,
        retryDelayMs: 250,
        retryIdempotentPost: false,
      });

  const fullCtx: SourceAdapterContext = {
    fetchFn: effectiveFetch,
    timeoutMs,
    nowMs: ctx.nowMs ?? Date.now(),
  };

  let ranSpecialized = false;
  const perAdapterDeadlineMs = Math.max(timeoutMs + 2_000, 12_000);
  for (const adapter of SOURCE_ADAPTERS) {
    if (!adapter.matches(market)) continue;
    if (adapter.name === "primary-datasource" && ranSpecialized) {
      // Do not fall back to generic HTML scraping when a specialized primary API adapter already owns this market.
      break;
    }
    if (adapter.name !== "primary-datasource") {
      ranSpecialized = true;
    }
    try {
      const candidate = await withDeadline(
        adapter.mine(market, fullCtx),
        perAdapterDeadlineMs,
        `adapter:${adapter.name}`,
      );
      if (candidate) return candidate;
    } catch {
      // Upstream timeout or parse error: continue safely to next eligible adapter.
    }
  }
  return null;
}
