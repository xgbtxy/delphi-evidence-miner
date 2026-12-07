import type { CompetitionMarket, EvidenceCandidate } from "../types.js";
import {
  matchesAviationWeather,
  mineAviationWeatherEvidence,
} from "./aviation-weather.js";
import { matchesCryptoMarket, mineCryptoEvidence } from "./crypto-macro.js";
import {
  matchesNoaaHydrology,
  mineNoaaHydrologyEvidence,
  type SourceAdapterContext,
} from "./noaa-hydrology.js";
import {
  matchesNwsClimateOrVolcano,
  mineNwsClimateOrVolcanoEvidence,
} from "./nws-climate.js";
import { matchesPegelonline, minePegelonlineEvidence } from "./pegelonline.js";
import { minePrimaryDataSourceEvidence } from "./primary-datasource.js";
import {
  matchesSoftwareReleases,
  mineSoftwareReleaseEvidence,
} from "./software-releases.js";
import { matchesSpaceWeather, mineSpaceWeatherEvidence } from "./space-weather.js";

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
    name: "crypto-spot",
    matches: matchesCryptoMarket,
    mine: mineCryptoEvidence,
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
  const fullCtx: SourceAdapterContext = {
    fetchFn: ctx.fetchFn ?? fetch,
    timeoutMs: ctx.timeoutMs ?? 10_000,
    nowMs: ctx.nowMs ?? Date.now(),
  };

  let ranSpecialized = false;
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
      const candidate = await adapter.mine(market, fullCtx);
      if (candidate) return candidate;
    } catch {
      // Upstream timeout or parse error: continue safely to next eligible adapter.
    }
  }
  return null;
}
