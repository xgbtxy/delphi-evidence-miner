import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import type { SourceAdapterContext } from "./noaa-hydrology.js";

interface BinanceTicker24h {
  symbol: string;
  lastPrice: string;
  priceChangePercent: string;
  highPrice: string;
  lowPrice: string;
  quoteVolume: string;
}

interface CoinGeckoSimplePrice {
  [id: string]: {
    usd?: number;
    usd_24h_change?: number;
  };
}

interface PolymarketGammaMarket {
  question?: string;
  outcomePrices?: string;
  slug?: string;
}

const CRYPTO_ASSETS: { pattern: RegExp; binanceSymbol: string; coingeckoId: string; ticker: string }[] = [
  { pattern: /\b(bitcoin|btc)\b/i, binanceSymbol: "BTCUSDT", coingeckoId: "bitcoin", ticker: "BTC" },
  { pattern: /\b(ethereum|eth)\b/i, binanceSymbol: "ETHUSDT", coingeckoId: "ethereum", ticker: "ETH" },
  { pattern: /\b(solana|sol)\b/i, binanceSymbol: "SOLUSDT", coingeckoId: "solana", ticker: "SOL" },
  { pattern: /\b(ripple|xrp)\b/i, binanceSymbol: "XRPUSDT", coingeckoId: "ripple", ticker: "XRP" },
  { pattern: /\b(bnb|binance coin)\b/i, binanceSymbol: "BNBUSDT", coingeckoId: "binancecoin", ticker: "BNB" },
  { pattern: /\b(dogecoin|doge)\b/i, binanceSymbol: "DOGEUSDT", coingeckoId: "dogecoin", ticker: "DOGE" },
  { pattern: /\b(cardano|ada)\b/i, binanceSymbol: "ADAUSDT", coingeckoId: "cardano", ticker: "ADA" },
  { pattern: /\b(avalanche|avax)\b/i, binanceSymbol: "AVAXUSDT", coingeckoId: "avalanche-2", ticker: "AVAX" },
  { pattern: /\b(chainlink|link)\b/i, binanceSymbol: "LINKUSDT", coingeckoId: "chainlink", ticker: "LINK" },
  { pattern: /\b(sui)\b/i, binanceSymbol: "SUIUSDT", coingeckoId: "sui", ticker: "SUI" },
  { pattern: /\b(polkadot|dot)\b/i, binanceSymbol: "DOTUSDT", coingeckoId: "polkadot", ticker: "DOT" },
  { pattern: /\b(litecoin|ltc)\b/i, binanceSymbol: "LTCUSDT", coingeckoId: "litecoin", ticker: "LTC" },
];

const USD_PRICE_RE = /\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)(?:\s*(billion|million|thousand|[kKmMbB])\b)?/i;

export function parseUsdThreshold(question: string): number | undefined {
  const m = question.match(USD_PRICE_RE);
  if (!m?.[1]) return undefined;
  let val = Number(m[1].replace(/,/g, ""));
  if (!Number.isFinite(val)) return undefined;
  const suffix = m[2]?.toLowerCase();
  if (suffix === "k" || suffix === "thousand") val *= 1_000;
  else if (suffix === "m" || suffix === "million") val *= 1_000_000;
  else if (suffix === "b" || suffix === "billion") val *= 1_000_000_000;
  return val;
}

interface DefiLlamaTarget {
  kind: "protocol" | "chain";
  slugOrChain: string;
}

export function extractDefiLlamaTarget(market: CompetitionMarket): DefiLlamaTarget | null {
  const combined = `${market.question} ${market.dataSources.join(" ")}`;
  if (!/defillama\.com|llama\.fi|\bdefillama\b/i.test(combined)) return null;

  for (const s of [...market.dataSources, market.question]) {
    const proto = s.match(/(?:defillama\.com\/protocol|api\.llama\.fi\/(?:tvl|protocol))\/([a-z0-9_-]+)/i)?.[1];
    if (proto) return { kind: "protocol", slugOrChain: proto.toLowerCase() };
    const chain = s.match(/defillama\.com\/chain\/([A-Za-z0-9_%-]+)/i)?.[1];
    if (chain) return { kind: "chain", slugOrChain: decodeURIComponent(chain) };
  }

  const knownChains = ["Ethereum", "Solana", "Base", "Arbitrum", "Bitcoin", "Tron", "BSC", "Avalanche", "Sui", "Polygon", "Hyperliquid"];
  for (const c of knownChains) {
    if (new RegExp(`\\b${c}\\b`, "i").test(market.question) && /\btvl\b/i.test(market.question)) {
      return { kind: "chain", slugOrChain: c };
    }
  }
  return null;
}

export function matchesCryptoMarket(market: CompetitionMarket): boolean {
  if (extractDefiLlamaTarget(market) !== null && parseUsdThreshold(market.question) !== undefined) {
    return true;
  }
  const q = market.question;
  return (
    (market.category.toLowerCase().includes("crypto") || /\b(price|close|trade|reach|above|below)\b/i.test(q)) &&
    CRYPTO_ASSETS.some((a) => a.pattern.test(q)) &&
    parseUsdThreshold(q) !== undefined
  );
}

/**
 * Queries Polymarket Gamma public API strictly for internal cross-market calibration context
 * (never submitted as standalone evidence, per Delphi Sell Information rules).
 */
export async function fetchPolymarketCalibration(
  keyword: string,
  ctx: SourceAdapterContext,
): Promise<{ matchedQuestion: string; impliedYes: number; url: string } | null> {
  try {
    const url = `https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=10`;
    const res = await ctx.fetchFn(url, {
      headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, 5000)),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as PolymarketGammaMarket[];
    if (!Array.isArray(rows)) return null;
    const needle = keyword.toLowerCase();
    const hit = rows.find((r) => r.question && r.question.toLowerCase().includes(needle));
    if (!hit?.outcomePrices) return null;
    const prices = JSON.parse(hit.outcomePrices) as string[];
    const yes = Number(prices[0]);
    if (!Number.isFinite(yes)) return null;
    return {
      matchedQuestion: hit.question!,
      impliedYes: Number(yes.toFixed(3)),
      url: hit.slug ? `https://polymarket.com/event/${hit.slug}` : "https://polymarket.com",
    };
  } catch {
    return null;
  }
}

async function mineDefiLlamaTvl(
  market: CompetitionMarket,
  target: DefiLlamaTarget,
  thresholdUsd: number,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const isBelow = /\b(below|under|or lower|≤|<=)\b/i.test(market.question);
  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);

  let tvlUsd: number | undefined;
  let apiUrl: string;
  let pageUrl: string;
  let entityLabel: string;

  if (target.kind === "protocol") {
    apiUrl = `https://api.llama.fi/tvl/${encodeURIComponent(target.slugOrChain)}`;
    pageUrl = `https://defillama.com/protocol/${encodeURIComponent(target.slugOrChain)}`;
    entityLabel = `DefiLlama protocol "${target.slugOrChain}"`;
    const res = await ctx.fetchFn(apiUrl, {
      headers: { Accept: "application/json, text/plain;q=0.9", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
    if (!res.ok) return null;
    const raw = Number((await res.text()).trim());
    if (Number.isFinite(raw) && raw >= 0) tvlUsd = raw;
  } else {
    apiUrl = "https://api.llama.fi/v2/chains";
    pageUrl = `https://defillama.com/chain/${encodeURIComponent(target.slugOrChain)}`;
    entityLabel = `DefiLlama chain "${target.slugOrChain}"`;
    const res = await ctx.fetchFn(apiUrl, {
      headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
    if (!res.ok) return null;
    const rows = (await res.json()) as Array<{ name?: string; gecko_id?: string; tokenSymbol?: string; tvl?: number }>;
    const needle = target.slugOrChain.toLowerCase();
    const hit = Array.isArray(rows)
      ? rows.find(
          (r) =>
            r.name?.toLowerCase() === needle ||
            r.gecko_id?.toLowerCase() === needle ||
            r.tokenSymbol?.toLowerCase() === needle,
        )
      : undefined;
    if (hit && typeof hit.tvl === "number" && Number.isFinite(hit.tvl)) {
      tvlUsd = hit.tvl;
      entityLabel = `DefiLlama chain "${hit.name ?? target.slugOrChain}"`;
    }
  }

  if (tvlUsd === undefined || !Number.isFinite(tvlUsd)) return null;

  const pctDiff = ((tvlUsd - thresholdUsd) / thresholdUsd) * 100;
  const meetsYes = isBelow ? tvlUsd < thresholdUsd : tvlUsd >= thresholdUsd;
  const direction: EvidenceDirection = meetsYes ? "YES" : "NO";
  const impliedYesProbability = Number(
    Math.min(0.94, Math.max(0.06, 1 / (1 + Math.exp((isBelow ? pctDiff : -pctDiff) * 0.2)))).toFixed(3),
  );
  const confidence = Number(Math.min(0.9, 0.68 + Math.min(0.22, Math.abs(pctDiff) * 0.02)).toFixed(3));

  const roundedTvl = Math.round(tvlUsd);
  const summary = `${entityLabel} live TVL is $${roundedTvl.toLocaleString("en-US")} (${pctDiff >= 0 ? "+" : ""}${pctDiff.toFixed(2)}% vs $${Math.round(thresholdUsd).toLocaleString("en-US")}) at ${nowIso}.`;
  const note =
    `As of ${factDate} (${nowIso}): Official DefiLlama API (${apiUrl}) reports live Total Value Locked (TVL) for ${entityLabel} ` +
    `at $${roundedTvl.toLocaleString("en-US")} USD (${pctDiff >= 0 ? "+" : ""}${pctDiff.toFixed(2)}% relative to the $${Math.round(thresholdUsd).toLocaleString("en-US")} USD market threshold).`;

  const links = [apiUrl, pageUrl];
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "defillama-tvl",
    direction,
    observedAt: nowIso,
    factDate,
    summary,
    note,
    links,
    dataPoints: [
      {
        label: `${entityLabel} live TVL (USD)`,
        value: Number(tvlUsd.toFixed(2)),
        unit: "USD",
        threshold: thresholdUsd,
        observedAt: nowIso,
        sourceUrl: apiUrl,
      },
      {
        derived: true,
        label: "TVL percentage distance from threshold",
        value: `${pctDiff >= 0 ? "+" : ""}${pctDiff.toFixed(2)}%`,
        unit: "%",
        observedAt: nowIso,
        sourceUrl: apiUrl,
      },
    ],
    sourceAuthority: "primary_api",
    confidence,
    impliedYesProbability,
    factFingerprint: computeFactFingerprint({
      marketAddress: market.address,
      direction,
      factDate,
      summary,
      links,
    }),
  };
}

export async function mineCryptoEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const thresholdUsd = parseUsdThreshold(market.question);
  const llamaTarget = extractDefiLlamaTarget(market);
  if (llamaTarget && thresholdUsd !== undefined) {
    return mineDefiLlamaTvl(market, llamaTarget, thresholdUsd, ctx);
  }

  const asset = CRYPTO_ASSETS.find((a) => a.pattern.test(market.question));
  if (!asset || thresholdUsd === undefined) return null;

  const isBelow = /\b(below|under|or lower|≤|<=)\b/i.test(market.question);
  const binanceUrl = `https://api.binance.com/api/v3/ticker/24hr?symbol=${asset.binanceSymbol}`;
  const cgUrl = `https://api.coingecko.com/api/v3/simple/price?ids=${asset.coingeckoId}&vs_currencies=usd&include_24hr_change=true`;

  let spotUsd: number | undefined;
  let change24hPct: number | undefined;
  let sourceUrl = binanceUrl;
  let extraMetrics = "";

  try {
    const bRes = await ctx.fetchFn(binanceUrl, {
      headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
    if (bRes.ok) {
      const b = (await bRes.json()) as BinanceTicker24h;
      spotUsd = Number(b.lastPrice);
      change24hPct = Number(b.priceChangePercent);
      extraMetrics = ` (24h range $${Number(b.lowPrice).toFixed(2)}–$${Number(b.highPrice).toFixed(2)}, 24h change ${change24hPct >= 0 ? "+" : ""}${change24hPct.toFixed(2)}%)`;
    }
  } catch {
    // Fallback to CoinGecko public API
  }

  if (spotUsd === undefined || !Number.isFinite(spotUsd)) {
    const cgRes = await ctx.fetchFn(cgUrl, {
      headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }).catch(() => null);
    if (!cgRes || !cgRes.ok) return null;
    const cg = (await cgRes.json()) as CoinGeckoSimplePrice;
    spotUsd = cg[asset.coingeckoId]?.usd;
    change24hPct = cg[asset.coingeckoId]?.usd_24h_change;
    sourceUrl = cgUrl;
  }

  if (spotUsd === undefined || !Number.isFinite(spotUsd)) return null;

  const pctDiff = ((spotUsd - thresholdUsd) / thresholdUsd) * 100;
  const meetsYes = isBelow ? spotUsd < thresholdUsd : spotUsd >= thresholdUsd;
  const direction: EvidenceDirection = meetsYes ? "YES" : "NO";
  const impliedYesProbability = Number(
    Math.min(
      0.92,
      Math.max(0.08, 1 / (1 + Math.exp((isBelow ? pctDiff : -pctDiff) * 0.25))),
    ).toFixed(3),
  );
  const confidence = Number(Math.min(0.86, 0.62 + Math.min(0.24, Math.abs(pctDiff) * 0.02)).toFixed(3));

  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);

  // Optional internal calibration context (NOT included in submitted links)
  const polyCal = await fetchPolymarketCalibration(asset.ticker, ctx);
  const dislocationNote = polyCal
    ? `Internal calibration: Polymarket "${polyCal.matchedQuestion}" implied YES=${(polyCal.impliedYes * 100).toFixed(1)}% vs Delphi YES=${(market.odds.yes * 100).toFixed(1)}%`
    : undefined;

  const dataPoints: QuantDataPoint[] = [
    {
      label: `${asset.ticker} live spot price (USD)`,
      value: Number(spotUsd.toFixed(2)),
      unit: "USD",
      threshold: thresholdUsd,
      observedAt: nowIso,
      sourceUrl,
    },
    {
      derived: true,
      label: `${asset.ticker} distance to threshold`,
      value: `${pctDiff >= 0 ? "+" : ""}${pctDiff.toFixed(2)}%`,
      unit: "%",
      observedAt: nowIso,
      sourceUrl,
    },
  ];

  const summary = `${asset.ticker} live spot is $${spotUsd.toFixed(2)} (${pctDiff >= 0 ? "+" : ""}${pctDiff.toFixed(2)}% vs $${thresholdUsd} threshold) at ${nowIso}.`;
  const note =
    `As of ${factDate} (${nowIso}): Live public spot market data for ${asset.ticker}/USD shows $${spotUsd.toFixed(2)}` +
    `${extraMetrics}, which is ${pctDiff >= 0 ? "+" : ""}${pctDiff.toFixed(2)}% relative to the $${thresholdUsd} target threshold.`;

  const links = [sourceUrl];
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "crypto-spot",
    direction,
    observedAt: nowIso,
    factDate,
    summary,
    note,
    links,
    dataPoints,
    sourceAuthority: "primary_api",
    confidence,
    impliedYesProbability,
    dislocationNote,
    factFingerprint: computeFactFingerprint({
      marketAddress: market.address,
      direction,
      factDate,
      summary,
      links,
    }),
  };
}

/**
 * Fetches latest observation from a public FRED CSV series (no API key required).
 */
export async function fetchFredLatestObservation(
  seriesId: string,
  ctx: SourceAdapterContext,
): Promise<{ date: string; value: number; url: string } | null> {
  const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(seriesId)}`;
  try {
    const res = await ctx.fetchFn(url, {
      headers: { Accept: "text/csv", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
    if (!res.ok) return null;
    const csv = await res.text();
    const lines = csv.trim().split(/\r?\n/).reverse();
    for (const line of lines) {
      const [date, rawVal] = line.split(",");
      if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && rawVal && rawVal !== ".") {
        const value = Number(rawVal);
        if (Number.isFinite(value)) {
          return { date, value, url };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}
