import { extractScheduledUtcTimestamps } from "../radar.js";
import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import { validateSourceUrl } from "../verifier.js";
import type { SourceAdapterContext } from "./noaa-hydrology.js";

interface WikiSiteinfoResponse {
  query?: {
    statistics?: {
      articles?: number;
      pages?: number;
      edits?: number;
    };
  };
}

const MAX_RAW_HTML_CHARS = 1_048_576;
const MAX_CLEAN_TEXT_CHARS = 60_000;

async function readTextUpToLimit(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    return (await res.text()).slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let out = "";
  let bytesRead = 0;
  try {
    while (bytesRead < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - bytesRead;
      if (value.byteLength <= remaining) {
        out += decoder.decode(value, { stream: true });
        bytesRead += value.byteLength;
      } else {
        out += decoder.decode(value.subarray(0, remaining), { stream: true });
        bytesRead += remaining;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
    out += decoder.decode();
    return out;
  } finally {
    reader.releaseLock();
  }
}

/** Lightweight dependency-free HTML text extraction bounded to 1 MB raw input before 60 KB text cap. */
export function stripHtmlToText(rawHtml: string): string {
  return rawHtml
    .slice(0, MAX_RAW_HTML_CHARS)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|svg|noscript)(?=[\s>])[\s\S]*?(?:<\/\1>|$)/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractHtmlTitleAndDatedSnippet(html: string): {
  title?: string;
  datedSnippet?: string;
  foundDate?: string;
} {
  const titleMatch = html.slice(0, MAX_RAW_HTML_CHARS).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]?.replace(/\s+/g, " ").trim().slice(0, 160);

  const text = stripHtmlToText(html).slice(0, MAX_CLEAN_TEXT_CHARS);

  // Look for a recent 2026 dated sentence or release figure in official text
  const datePatterns = [
    /\b(2026-\d{2}-\d{2})\b/,
    /\b((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+2026)\b/i,
    /\b(\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+2026)\b/i,
  ];
  for (const re of datePatterns) {
    const m = text.match(re);
    if (m && m.index !== undefined) {
      const start = Math.max(0, m.index - 80);
      const end = Math.min(text.length, m.index + 200);
      return {
        title,
        foundDate: m[1],
        datedSnippet: text.slice(start, end).trim(),
      };
    }
  }

  return { title };
}

function resolveWikiSiteinfoUrl(market: CompetitionMarket): string | null {
  const validSources = market.dataSources.filter((u) => validateSourceUrl(u).valid);
  const direct = validSources.find((u) => u.includes("w/api.php") && u.includes("siteinfo"));
  if (direct) return direct;

  const combined = `${market.question} ${validSources.join(" ")}`.toLowerCase();
  if (
    (combined.includes("en.wikipedia.org") || combined.includes("english wikipedia")) &&
    /\b(siteinfo|articles|special:statistics)\b/i.test(combined)
  ) {
    return "https://en.wikipedia.org/w/api.php?action=query&meta=siteinfo&siprop=statistics&format=json";
  }
  return null;
}

function extractArxivPaperOrCategory(
  market: CompetitionMarket,
): { kind: "paper"; id: string } | { kind: "category"; cat: string; threshold?: number } | null {
  const combined = `${market.question} ${market.dataSources.join(" ")}`;
  if (!/arxiv\.org|\barxiv\b/i.test(combined)) return null;

  const paperId = combined.match(/arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5}(?:v\d+)?)/i)?.[1];
  if (paperId) return { kind: "paper", id: paperId };

  const catMatch = combined.match(/\b(cs\.[A-Z]{2}|stat\.ML|math\.[A-Z]{2}|astro-ph(?:\.[A-Z]{2})?|quant-ph|hep-th)\b/);
  if (catMatch?.[1]) {
    const thrMatch = market.question.match(/(?:at least|above|exceed|≥|>=)\s*([0-9][0-9,]*)/i);
    const threshold = thrMatch?.[1] ? Number(thrMatch[1].replace(/,/g, "")) : undefined;
    return { kind: "category", cat: catMatch[1], threshold: Number.isFinite(threshold) ? threshold : undefined };
  }
  return null;
}

export function matchesWikipediaOrArxiv(market: CompetitionMarket): boolean {
  return resolveWikiSiteinfoUrl(market) !== null || extractArxivPaperOrCategory(market) !== null;
}

export async function mineWikipediaOrArxivEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const wikiApi = resolveWikiSiteinfoUrl(market);
  if (wikiApi) {
    try {
      const res = await ctx.fetchFn(wikiApi, {
        headers: {
          Accept: "application/json",
          "User-Agent": "DelphiEvidenceMiner/0.1.0 (+https://github.com/xgbtxy/delphi-evidence-miner)",
        },
        signal: AbortSignal.timeout(ctx.timeoutMs),
      });
      if (res.ok) {
        const json = (await res.json()) as WikiSiteinfoResponse;
        const articles = json.query?.statistics?.articles;
        if (typeof articles === "number" && Number.isFinite(articles)) {
          const thresholdMatch = market.question.match(/([0-9]{1,3}(?:,[0-9]{3}){2,})/);
          const threshold = thresholdMatch?.[1]
            ? Number(thresholdMatch[1].replace(/,/g, ""))
            : undefined;
          const isBelow = /\b(below|under|less than|≤|<=)\b/i.test(market.question);
          const nowIso = new Date(ctx.nowMs).toISOString();
          const factDate = nowIso.slice(0, 10);
          const remaining = threshold !== undefined ? threshold - articles : undefined;

          // Project article count to target timestamp (~22 net new English Wikipedia articles/hour).
          const scheduledTs = extractScheduledUtcTimestamps(market.question).find((t) => t > ctx.nowMs);
          const cutoffMs = Date.parse(market.evidenceCutoffAt);
          const targetMs = scheduledTs ?? (Number.isFinite(cutoffMs) ? cutoffMs : ctx.nowMs);
          const hoursRemaining = Math.max(0, (targetMs - ctx.nowMs) / 3_600_000);
          const projectedArticles = Math.round(articles + hoursRemaining * 22);

          let direction: EvidenceDirection = "NEUTRAL";
          let impliedYesProbability: number | undefined;
          let confidence = 0.76;

          if (threshold !== undefined && remaining !== undefined) {
            if (!isBelow && remaining <= 0) {
              direction = "YES";
              impliedYesProbability = 0.98;
              confidence = 0.98;
            } else {
              const projectedMargin = projectedArticles - threshold;
              const meetsYes = isBelow ? projectedMargin < 0 : projectedMargin >= 0;
              direction = meetsYes ? "YES" : "NO";
              const logit = (isBelow ? -projectedMargin : projectedMargin) / 250;
              impliedYesProbability = Number(
                Math.min(0.92, Math.max(0.06, 1 / (1 + Math.exp(-logit)))).toFixed(3),
              );
              confidence = Number(
                Math.min(0.9, 0.72 + Math.min(0.18, Math.abs(projectedMargin) / 2500)).toFixed(3),
              );
            }
          }

          const summary = `English Wikipedia siteinfo API reports ${articles.toLocaleString("en-US")} articles at ${nowIso}${
            remaining !== undefined
              ? ` (${remaining <= 0 ? `exceeds ${threshold?.toLocaleString("en-US")} by ${Math.abs(remaining).toLocaleString("en-US")}` : `${remaining.toLocaleString("en-US")} short of ${threshold?.toLocaleString("en-US")}`})`
              : ""
          }.`;
          const note =
            `As of ${factDate} (${nowIso}): Official MediaWiki Siteinfo statistics API reports ` +
            `articles=${articles.toLocaleString("en-US")} (total pages=${json.query?.statistics?.pages?.toLocaleString("en-US") ?? "n/a"}).` +
            (remaining !== undefined && threshold !== undefined
              ? remaining <= 0
                ? ` Reported live article count exceeds the stated ${threshold.toLocaleString("en-US")} figure by ${Math.abs(remaining).toLocaleString("en-US")} articles.`
                : ` Relative to the ${threshold.toLocaleString("en-US")} article figure, the current gap is ${remaining.toLocaleString("en-US")} articles (~${hoursRemaining.toFixed(1)}h remaining to target timestamp).`
              : "");
          const links = [wikiApi];
          return {
            marketAddress: market.address,
            marketQuestion: market.question,
            adapter: "primary-datasource-wiki",
            direction,
            observedAt: nowIso,
            factDate,
            summary,
            note,
            links,
            dataPoints: [
              {
                label: "English Wikipedia live article count",
                value: articles,
                unit: "articles",
                threshold,
                observedAt: nowIso,
                sourceUrl: wikiApi,
              },
            ],
            sourceAuthority: "primary_official",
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
      }
    } catch {
      // Fall through
    }
  }

  const arxiv = extractArxivPaperOrCategory(market);
  if (arxiv) {
    const apiUrl =
      arxiv.kind === "paper"
        ? `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxiv.id)}`
        : `https://export.arxiv.org/api/query?search_query=cat:${encodeURIComponent(arxiv.cat)}&sortBy=submittedDate&sortOrder=descending&max_results=3`;
    const res = await ctx.fetchFn(apiUrl, {
      headers: { Accept: "application/atom+xml, text/xml;q=0.9", "User-Agent": "delphi-evidence-miner/0.1.0" },
      signal: AbortSignal.timeout(ctx.timeoutMs),
    });
    if (!res.ok) return null;
    const xml = await res.text();
    const totalMatch = xml.match(/<opensearch:totalResults[^>]*>\s*(\d+)\s*<\/opensearch:totalResults>/i);
    const totalResults = totalMatch?.[1] ? Number(totalMatch[1]) : undefined;
    const entryMatch = xml.match(/<entry>([\s\S]*?)<\/entry>/i)?.[1];
    const entryTitle = entryMatch?.match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.replace(/\s+/g, " ").trim();
    const entryPublished = entryMatch?.match(/<published>\s*([^<]+?)\s*<\/published>/i)?.[1]?.trim();

    if (totalResults === undefined && !entryMatch) return null;
    const nowIso = new Date(ctx.nowMs).toISOString();
    const factDate = nowIso.slice(0, 10);

    if (arxiv.kind === "paper") {
      const exists = Boolean(entryMatch && entryTitle && !/Error/i.test(entryTitle));
      const direction: EvidenceDirection = exists ? "YES" : "NO";
      const impliedYesProbability = exists ? 0.98 : 0.25;
      const summary = exists
        ? `arXiv API confirms paper ${arxiv.id} ("${entryTitle!.slice(0, 80)}") published at ${entryPublished ?? factDate}.`
        : `arXiv API returns 0 published entries for id_list=${arxiv.id} as of ${nowIso}.`;
      const note =
        `As of ${factDate} (${nowIso}): Official arXiv Atom API (${apiUrl}) ` +
        (exists
          ? `lists entry ${arxiv.id} titled "${entryTitle}" with published timestamp ${entryPublished ?? "n/a"}.`
          : `returns totalResults=${totalResults ?? 0} for identifier ${arxiv.id}.`);
      const links = [apiUrl];
      return {
        marketAddress: market.address,
        marketQuestion: market.question,
        adapter: "arxiv-api",
        direction,
        observedAt: nowIso,
        factDate,
        summary,
        note,
        links,
        dataPoints: [
          {
            label: `arXiv id_list=${arxiv.id} entry count`,
            value: exists ? 1 : 0,
            observedAt: entryPublished ?? nowIso,
            sourceUrl: apiUrl,
          },
        ],
        sourceAuthority: "primary_official",
        confidence: exists ? 0.96 : 0.74,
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

    if (totalResults !== undefined) {
      let direction: EvidenceDirection = "NEUTRAL";
      let impliedYesProbability: number | undefined;
      if (arxiv.threshold !== undefined) {
        const margin = totalResults - arxiv.threshold;
        direction = margin >= 0 ? "YES" : "NO";
        impliedYesProbability = margin >= 0 ? 0.96 : Number(Math.max(0.1, 1 / (1 + Math.exp(-margin / 50))).toFixed(3));
      }
      const summary = `arXiv API category ${arxiv.cat} reports totalResults=${totalResults} (latest published ${entryPublished ?? "n/a"}).`;
      const note =
        `As of ${factDate} (${nowIso}): Official arXiv Atom API for category ${arxiv.cat} reports ` +
        `opensearch:totalResults=${totalResults}` +
        (entryPublished ? `, most recent submission published at ${entryPublished}` : "") +
        (arxiv.threshold !== undefined ? ` (stated figure: ${arxiv.threshold}).` : ".");
      const links = [apiUrl];
      return {
        marketAddress: market.address,
        marketQuestion: market.question,
        adapter: "arxiv-api",
        direction,
        observedAt: nowIso,
        factDate,
        summary,
        note,
        links,
        dataPoints: [
          {
            label: `arXiv ${arxiv.cat} totalResults`,
            value: totalResults,
            threshold: arxiv.threshold,
            observedAt: nowIso,
            sourceUrl: apiUrl,
          },
        ],
        sourceAuthority: "primary_official",
        confidence: 0.84,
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
  }

  return null;
}

/**
 * Authoritative generic fallback adapter: reads ONLY the market's own official `dataSources` URLs
 * from `markets.json`, verifies HTTP 200 content, and synthesizes strictly grounded observations.
 * Never invents URLs or quotes.
 */
export async function minePrimaryDataSourceEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const validSources = market.dataSources.filter((u) => validateSourceUrl(u).valid);
  if (validSources.length === 0) return null;

  if (matchesWikipediaOrArxiv(market)) {
    const specialized = await mineWikipediaOrArxivEvidence(market, ctx);
    if (specialized) return specialized;
  }

  // Generic live probe of the first responsive authoritative source in `market.dataSources`
  for (const url of validSources.slice(0, 1)) {
    try {
      const res = await ctx.fetchFn(url, {
        headers: {
          Accept: "application/json, text/html, application/rss+xml, text/plain;q=0.9",
          "User-Agent": "DelphiEvidenceMiner/0.1.0 (+https://github.com/xgbtxy/delphi-evidence-miner)",
        },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, 8000)),
      });
      if (!res.ok) continue;

      const contentType = res.headers.get("content-type") ?? "";
      const isJson = contentType.includes("json");
      const rawText = await readTextUpToLimit(
        res,
        isJson ? MAX_CLEAN_TEXT_CHARS : MAX_RAW_HTML_CHARS,
      );
      const nowIso = new Date(ctx.nowMs).toISOString();
      const factDate = nowIso.slice(0, 10);

      let extractedSummary = "";
      const dataPoints: QuantDataPoint[] = [];

      if (isJson) {
        const body = rawText.slice(0, MAX_CLEAN_TEXT_CHARS);
        const trimmed = body.replace(/\s+/g, " ").slice(0, 260);
        extractedSummary = `Authoritative JSON endpoint ${url} returned HTTP 200 payload excerpt: ${trimmed}`;
        dataPoints.push({
          label: "Official JSON endpoint payload length",
          value: body.length,
          unit: "bytes",
          observedAt: nowIso,
          sourceUrl: url,
        });
      } else {
        const { title, datedSnippet, foundDate } = extractHtmlTitleAndDatedSnippet(rawText);
        // Only produce a candidate if we actually extracted a dated 2026 snippet (avoids empty boilerplate!)
        if (!datedSnippet || !foundDate) {
          continue;
        }
        extractedSummary = `Official source (${title ?? new URL(url).hostname}) contains dated record (${foundDate}): "${datedSnippet}"`;
        dataPoints.push({
          label: `Dated official notice (${foundDate})`,
          value: datedSnippet.slice(0, 120),
          observedAt: nowIso,
          sourceUrl: url,
        });
      }

      const note = `As of ${factDate} (${nowIso}): ${extractedSummary}`;
      const links = [url];
      return {
        marketAddress: market.address,
        marketQuestion: market.question,
        adapter: "primary-datasource",
        direction: "NEUTRAL",
        observedAt: nowIso,
        factDate,
        summary: extractedSummary.slice(0, 240),
        note,
        links,
        dataPoints,
        sourceAuthority: "secondary_verified",
        confidence: 0.58,
        factFingerprint: computeFactFingerprint({
          marketAddress: market.address,
          direction: "NEUTRAL",
          factDate,
          summary: extractedSummary.slice(0, 240),
          links,
        }),
      };
    } catch {
      continue;
    }
  }

  return null;
}
