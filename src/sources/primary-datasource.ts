import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, QuantDataPoint } from "../types.js";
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

export function extractHtmlTitleAndDatedSnippet(html: string): {
  title?: string;
  datedSnippet?: string;
  foundDate?: string;
} {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch?.[1]?.replace(/\s+/g, " ").trim().slice(0, 160);

  const text = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();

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

  // Special-case MediaWiki Siteinfo JSON API when present in dataSources
  const wikiApi = validSources.find((u) => u.includes("w/api.php") && u.includes("siteinfo"));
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
          const thresholdMatch = market.question.match(/([0-9],[0-9]{3},[0-9]{3})/);
          const threshold = thresholdMatch?.[1]
            ? Number(thresholdMatch[1].replace(/,/g, ""))
            : undefined;
          const nowIso = new Date(ctx.nowMs).toISOString();
          const factDate = nowIso.slice(0, 10);
          const remaining = threshold !== undefined ? threshold - articles : undefined;
          const direction =
            remaining !== undefined ? (remaining <= 0 ? "YES" : remaining > 5000 ? "NO" : "NEUTRAL") : "NEUTRAL";
          const summary = `English Wikipedia siteinfo API reports ${articles.toLocaleString("en-US")} articles at ${nowIso}${
            remaining !== undefined ? ` (${remaining <= 0 ? "already above" : `${remaining.toLocaleString("en-US")} short of`} ${threshold?.toLocaleString("en-US")})` : ""
          }.`;
          const note =
            `As of ${factDate} (${nowIso}): Official MediaWiki Siteinfo statistics API reports ` +
            `articles=${articles.toLocaleString("en-US")} (total pages=${json.query?.statistics?.pages?.toLocaleString("en-US") ?? "n/a"}).` +
            (remaining !== undefined && threshold !== undefined
              ? ` Relative to the ${threshold.toLocaleString("en-US")} article threshold, the deficit is ${remaining.toLocaleString("en-US")} articles.`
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
            confidence: remaining !== undefined && remaining <= 0 ? 0.98 : 0.76,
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
      // Fall through to generic primary source probe
    }
  }

  // Generic live probe of the first responsive authoritative source in `market.dataSources`
  for (const url of validSources.slice(0, 1)) {
    try {
      const res = await ctx.fetchFn(url, {
        headers: {
          Accept: "application/json, text/html, application/rss+xml, text/plain;q=0.9",
          "User-Agent": "DelphiEvidenceMiner/0.1.0 (+https://github.com/xgbtxy/delphi-evidence-miner)",
        },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, 4500)),
      });
      if (!res.ok) continue;

      const contentType = res.headers.get("content-type") ?? "";
      const body = (await res.text()).slice(0, 60_000);
      const nowIso = new Date(ctx.nowMs).toISOString();
      const factDate = nowIso.slice(0, 10);

      let extractedSummary = "";
      const dataPoints: QuantDataPoint[] = [];

      if (contentType.includes("json")) {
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
        const { title, datedSnippet, foundDate } = extractHtmlTitleAndDatedSnippet(body);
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
