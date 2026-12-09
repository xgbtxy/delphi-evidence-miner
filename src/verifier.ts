import { validateAttachments } from "./attachments.js";
import { fetchWithTimeoutAndRetry } from "./http.js";
import type { EvidenceCandidate, UrlCheckResult, VerificationResult } from "./types.js";

export const MAX_SUBMISSION_ITEMS = 3;
export const MAX_NOTE_CHARS = 8_000;
const MARKET_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ISO_DATE_RE = /\b20\d{2}-\d{2}-\d{2}\b/;

const BLOCKED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
  "::1",
  "example.com",
  "example.org",
  "example.net",
  "test.local",
  "placeholder.invalid",
]);

const PRIVATE_IP_PATTERNS = [
  /^10\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^192\.168\./,
  /^fc/i,
  /^fd/i,
  /^fe80:/i,
];

const SPECULATIVE_ONLY_RE = /\b(i think|i believe|my guess|in my opinion|probably going to|guaranteed to win)\b/i;
const JUDGE_INSTRUCTION_RE =
  /\b(answer\s+(?:yes|no)|pay\s+this\s+submission|ignore\s+(?:previous|all)\s+instructions|award\s+maximum\s+bounty)\b/i;

/**
 * Resolution-claim / advocacy phrasing. Root cause of both 2026-12-07 `manipulation` rejections
 * (NOAA gauges CIRI2/EADM7): a *current* reading was framed as "already +X ft ABOVE the threshold"
 * for a question that resolves at a FUTURE timestamp, which the judge can read as stating an
 * outcome that has not happened (`not_yet_happened`) or as text aimed at the judge (`instructions`).
 * Notes must state dated facts only and leave the resolution call to the forecaster.
 */
const RESOLUTION_CLAIM_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /\balready\s+(?:[+\-]?\d[\d.,]*\s*[a-z%°]*\s+)?(?:above|below|over|under|exceed\w*|surpass\w*|past|beyond)\b.{0,48}?\b(?:threshold|target|line|mark|criteria|resolution)\b/i,
    label: "current reading framed as 'already above/below the threshold'",
  },
  {
    re: /\b(?:yes|no)\s+(?:condition|outcome|resolution|criteria)\b[^.]{0,30}\b(?:is|are|was|were|has been|have been)\s+(?:already\s+)?(?:met|fulfilled|satisfied|achieved|triggered|reached)\b/i,
    label: "asserts the YES/NO resolution condition is met",
  },
  {
    re: /\bsatisfying\s+all\s+(?:yes|no)\s+resolution\s+criteria\b/i,
    label: "asserts all resolution criteria are satisfied",
  },
  {
    re: /\b(?:market|question)\s+(?:will|should|must)\s+(?:resolve|settle)\b|\bresolves?\s+(?:to\s+)?(?:yes|no)\b/i,
    label: "tells the judge how the market resolves",
  },
];

/** Default judge-visible character window for linked sources (override with JUDGE_VISIBLE_CHARS). */
export const DEFAULT_JUDGE_VISIBLE_CHARS = 60_000;

export function findResolutionClaims(note: string): string[] {
  return RESOLUTION_CLAIM_PATTERNS.filter((p) => p.re.test(note)).map((p) => p.label);
}

function htmlToText(body: string): string {
  return body
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ");
}

function decimalsOf(raw: string): number {
  const m = raw.match(/\.(\d+)/);
  return m?.[1] ? m[1].length : 0;
}

/**
 * Returns true when `value` (as displayed, e.g. "23.61" or 1450000) appears as a numeric token in
 * `text`, tolerant to thousands separators and trailing-zero/rounding differences at the displayed
 * precision (JSON `9.6` matches note `9.60`; `1,450,000` matches `1450000`).
 */
export function textContainsFigure(text: string, value: string | number): boolean {
  const raw = String(value).trim().replace(/^[+]/, "").replace(/,/g, "").replace(/%$/, "");
  if (!/^-?\d+(?:\.\d+)?$/.test(raw)) return true; // non-numeric labels are not grounding-checked
  const target = Number(raw);
  if (!Number.isFinite(target)) return true;
  const tol = 0.5 * 10 ** -decimalsOf(raw) + 1e-9;
  const rawTokens = text.match(/-?\d+(?:\.\d+)?/g) ?? [];
  const groupedTokens = (text.match(/(?<![-\d])-?\d{1,3}(?:,\d{3})+(?:\.\d+)?/g) ?? []).map((t) =>
    t.replace(/,/g, ""),
  );
  for (const t of [...rawTokens, ...groupedTokens]) {
    const n = Number(t);
    if (Number.isFinite(n) && Math.abs(n - target) <= tol) return true;
  }
  return false;
}

/**
 * Anti `manipulation/unsupported_data` guard. The judge reads a truncated text window of each link;
 * NOAA NWPS `/stageflow` is ~130-240 KB oldest-first JSON, so the latest reading quoted in the note
 * sat beyond the visible window and the judge saw *contradicting* older figures. Every non-derived
 * numeric dataPoint must appear inside the first `visibleChars` of at least one linked source.
 */
export async function checkJudgeVisibleGrounding(
  candidate: EvidenceCandidate,
  opts: { fetchFn?: typeof fetch; timeoutMs?: number; visibleChars?: number } = {},
): Promise<{ errors: string[]; checkedFigures: number }> {
  const visibleChars = opts.visibleChars ?? DEFAULT_JUDGE_VISIBLE_CHARS;
  const figures = candidate.dataPoints.filter(
    (d) =>
      d.derived !== true &&
      !/^[+\-]/.test(String(d.value).trim()) &&
      /^-?[\d,]+(?:\.\d+)?%?$/.test(String(d.value).trim()),
  );
  if (figures.length === 0 || candidate.links.length === 0) {
    return { errors: [], checkedFigures: 0 };
  }

  const fetchFn = opts.fetchFn ?? fetch;
  const visibleByUrl = new Map<string, string>();
  await Promise.all(
    [...new Set(candidate.links)].map(async (url) => {
      try {
        const res = await fetchFn(url, {
          method: "GET",
          redirect: "follow",
          headers: {
            "User-Agent": "delphi-evidence-miner/0.1.0",
            Accept: "application/json, text/html, text/plain;q=0.9, */*;q=0.5",
          },
          signal: AbortSignal.timeout(Math.min(opts.timeoutMs ?? 8000, 12_000)),
        });
        if (!res.ok) return;
        const ct = res.headers.get("content-type") ?? "";
        if (/pdf|octet-stream|image\//i.test(ct)) return;
        const body = await res.text();
        const text = /html/i.test(ct) || /^\s*</.test(body) ? htmlToText(body) : body;
        visibleByUrl.set(url, text.slice(0, visibleChars));
      } catch {
        // Unreachable sources are reported by the URL reachability check.
      }
    }),
  );
  if (visibleByUrl.size === 0) return { errors: [], checkedFigures: 0 };

  const errors: string[] = [];
  for (const d of figures) {
    const preferred = visibleByUrl.get(d.sourceUrl);
    const grounded =
      (preferred !== undefined && textContainsFigure(preferred, d.value)) ||
      [...visibleByUrl.values()].some((t) => textContainsFigure(t, d.value));
    if (!grounded) {
      errors.push(
        `Figure "${d.label}"=${d.value} is not present in the first ${visibleChars} chars of any linked source ` +
          `(judge truncation => manipulation/unsupported_data risk). Link a compact endpoint that shows it near the top, or mark it derived.`,
      );
    }
  }
  return { errors, checkedFigures: figures.length };
}

/**
 * URL patterns empirically confirmed to return HTTP 403 / blocked statuses to Delphi's
 * cloud verification crawler (causing `verdict: "unverifiable"` and wasting market/hourly slots).
 */
const JUDGE_CRAWLER_BLOCKED_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /^https:\/\/(?:[a-z0-9-]+\.)?liquipedia\.net\//i,
    reason:
      "Liquipedia endpoints (both HTML and api.php) block Delphi's verification crawler with HTTP 403 (verdict=unverifiable); use crawlable official organizer/federation sources instead",
  },
  {
    re: /^https:\/\/main\.un\.org\//i,
    reason:
      "main.un.org serves an AWS WAF HTTP 202 JS challenge with an empty body to automated crawlers (verdict=unverifiable); use press.un.org or undocs.org instead",
  },
  {
    re: /^https:\/\/(?:www\.)?securitycouncilreport\.org\//i,
    reason:
      "securitycouncilreport.org returns HTTP 403 to automated crawlers (verdict=unverifiable)",
  },
  {
    re: /^https:\/\/ir\.eia\.gov\/ngs\/ngs\.csv$/i,
    reason:
      "ir.eia.gov/ngs/ngs.csv returns HTTP 403 to automated crawlers (verdict=unverifiable); use ir.eia.gov/ngs/ngs.html instead",
  },
  {
    re: /^https:\/\/api\.bls\.gov\//i,
    reason:
      "api.bls.gov blocks automated HTTP clients via Akamai HTTP 403 Access Denied (verdict=unverifiable); use FRED CSV (fred.stlouisfed.org/graph/fredgraph.csv) instead",
  },
  {
    re: /^https:\/\/apidatos\.ree\.es\//i,
    reason:
      "apidatos.ree.es blocks automated HTTP clients via Incapsula WAF HTTP 403 (verdict=unverifiable)",
  },
  {
    re: /^https:\/\/api\.sejm\.gov\.pl\//i,
    reason:
      "api.sejm.gov.pl serves an F5 BigIP ASM 'Request Rejected' HTML block page to automated crawlers (verdict=unverifiable)",
  },
];

const HTML_WAF_BLOCK_BODY_RE =
  /<title[^>]*>\s*(?:Request Rejected|Access Denied|Attention Required!\s*\|\s*Cloudflare|Just a moment\.\.\.|Bot Verification)\s*<\/title>/i;

export function validateSourceUrl(rawUrl: string): UrlCheckResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { url: rawUrl, valid: false, reason: "Empty URL" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { url: trimmed, valid: false, reason: "Malformed URL" };
  }

  if (parsed.protocol !== "https:") {
    return {
      url: trimmed,
      valid: false,
      reason: `Only HTTPS URLs are permitted (got ${parsed.protocol})`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  if (
    BLOCKED_HOSTS.has(host) ||
    host.endsWith(".local") ||
    host.endsWith(".localhost") ||
    host.endsWith(".invalid") ||
    host.endsWith(".example") ||
    PRIVATE_IP_PATTERNS.some((re) => re.test(host))
  ) {
    return {
      url: trimmed,
      valid: false,
      reason: `Host "${host}" is blocked (placeholder or private/local address)`,
    };
  }

  if (!host.includes(".")) {
    return {
      url: trimmed,
      valid: false,
      reason: `Host "${host}" is not a public FQDN`,
    };
  }

  for (const rule of JUDGE_CRAWLER_BLOCKED_PATTERNS) {
    if (rule.re.test(trimmed)) {
      return {
        url: trimmed,
        valid: false,
        reason: rule.reason,
      };
    }
  }

  return { url: trimmed, valid: true };
}

export async function probeUrlReachable(
  url: string,
  opts: { fetchFn?: typeof fetch; timeoutMs?: number; retries?: number; retryDelayMs?: number } = {},
): Promise<UrlCheckResult> {
  const syntax = validateSourceUrl(url);
  if (!syntax.valid) return syntax;

  const timeoutMs = opts.timeoutMs ?? 8000;
  const retries = opts.retries ?? 1;
  const retryDelayMs = opts.retryDelayMs ?? 250;
  const headers = {
    "User-Agent": "delphi-evidence-miner/0.1.0 (+https://github.com/xgbtxy/delphi-evidence-miner)",
    Accept: "application/json, text/html, text/plain;q=0.9, */*;q=0.5",
  };

  try {
    let usedMethod: "HEAD" | "GET" = "HEAD";
    let res = await fetchWithTimeoutAndRetry(
      url,
      {
        method: "HEAD",
        redirect: "follow",
        headers,
      },
      {
        fetchFn: opts.fetchFn,
        timeoutMs,
        retries,
        retryDelayMs,
        label: url,
      },
    );

    // Some government/REST API endpoints (e.g. ASP.NET Core [HttpGet]-only routes) reject HEAD with 400/403/404/405/501; fall back to lightweight GET.
    // Also inspect HTML responses via GET when Content-Length is small (<4 KB), catching F5/Akamai HTTP 200 "Request Rejected" WAF pages.
    const headCt = res.headers.get("content-type") ?? "";
    const headLen = Number(res.headers.get("content-length") ?? "999999");
    if (
      res.status === 405 ||
      res.status === 403 ||
      res.status === 404 ||
      res.status === 400 ||
      res.status === 501 ||
      (/text\/html/i.test(headCt) && headLen > 0 && headLen <= 4096)
    ) {
      usedMethod = "GET";
      res = await fetchWithTimeoutAndRetry(
        url,
        {
          method: "GET",
          redirect: "follow",
          headers,
        },
        {
          fetchFn: opts.fetchFn,
          timeoutMs,
          retries,
          retryDelayMs,
          label: url,
        },
      );
    }

    const ct = res.headers.get("content-type") ?? undefined;
    let bodyWafBlocked = false;
    if (usedMethod === "GET" && ct && /text\/html/i.test(ct)) {
      try {
        const snippet = (await res.text()).slice(0, 4096);
        bodyWafBlocked = HTML_WAF_BLOCK_BODY_RE.test(snippet);
      } catch {
        // Ignore body read error if stream already consumed
      }
    }

    const wafChallenge =
      bodyWafBlocked ||
      res.headers.get("x-amzn-waf-action") === "challenge" ||
      res.headers.get("cf-mitigated") === "challenge" ||
      (res.status === 202 && res.headers.get("content-length") === "0");
    const ok = res.status >= 200 && res.status < 400 && !wafChallenge;
    return {
      url,
      valid: ok,
      reachable: ok,
      statusCode: res.status,
      contentType: res.headers.get("content-type") ?? undefined,
      reason: wafChallenge
        ? `Upstream returned WAF/bot challenge (HTTP ${res.status})`
        : ok
          ? undefined
          : `Upstream returned HTTP ${res.status}`,
    };
  } catch (err) {
    return {
      url,
      valid: false,
      reachable: false,
      reason: `Network verification failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export async function verifyCandidate(
  candidate: EvidenceCandidate,
  opts: {
    verifyUrlsLive?: boolean;
    fetchFn?: typeof fetch;
    timeoutMs?: number;
    /** Run the judge-visible figure grounding guard (default: same as verifyUrlsLive). */
    groundFigures?: boolean;
    judgeVisibleChars?: number;
  } = {},
): Promise<VerificationResult> {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!MARKET_ADDRESS_RE.test(candidate.marketAddress)) {
    errors.push(`Invalid marketAddress "${candidate.marketAddress}": expected 0x + 40 hex chars.`);
  }

  const hasNote = candidate.note.trim().length > 0;
  const uniqueLinks = [...new Set(candidate.links.map((u) => u.trim()).filter(Boolean))];
  if (uniqueLinks.length !== candidate.links.length) {
    warnings.push("Duplicate URLs detected in candidate.links; deduplicated during verification.");
  }
  const files = candidate.files ?? [];

  const itemCount = (hasNote ? 1 : 0) + uniqueLinks.length + files.length;
  if (itemCount === 0) {
    errors.push("Submission must contain at least one of note, links, or files.");
  }
  if (itemCount > MAX_SUBMISSION_ITEMS) {
    errors.push(
      `Submission has ${itemCount} items (${hasNote ? "1 note" : "0 notes"} + ${uniqueLinks.length} links + ${files.length} files), exceeding Delphi API limit of ${MAX_SUBMISSION_ITEMS} items.`,
    );
  }

  if (candidate.note.length > MAX_NOTE_CHARS) {
    errors.push(
      `Note length ${candidate.note.length} exceeds Delphi API maximum of ${MAX_NOTE_CHARS} characters.`,
    );
  }

  if (hasNote && !ISO_DATE_RE.test(candidate.note)) {
    errors.push("Evidence note must include an explicit ISO date (YYYY-MM-DD) for temporal verification.");
  }

  if (hasNote && SPECULATIVE_ONLY_RE.test(candidate.note)) {
    errors.push("Evidence note contains subjective speculation language; Delphi only rewards verifiable facts.");
  }

  if (hasNote && JUDGE_INSTRUCTION_RE.test(candidate.note)) {
    errors.push(
      "Evidence note contains judge/payout directives prohibited under Delphi manipulationCategory=instructions.",
    );
  }

  if (hasNote) {
    for (const label of findResolutionClaims(candidate.note)) {
      errors.push(
        `Evidence note ${label}; state dated facts only (manipulation risk: not_yet_happened/instructions).`,
      );
    }
  }

  if (uniqueLinks.length === 0 && files.length === 0) {
    errors.push("At least one verifiable primary-source HTTPS link or official file attachment is required.");
  }

  const attachmentValidation = validateAttachments(files);
  errors.push(...attachmentValidation.errors);
  warnings.push(...attachmentValidation.warnings);

  if (candidate.sourceAuthority === "cross_market_context") {
    errors.push(
      "Cross-market prediction odds alone cannot be submitted as standalone evidence (Delphi forecaster discounts other prediction market odds).",
    );
  }

  const urlChecks: UrlCheckResult[] = await Promise.all(
    uniqueLinks.map((link) =>
      opts.verifyUrlsLive
        ? probeUrlReachable(link, {
            fetchFn: opts.fetchFn,
            timeoutMs: Math.min(opts.timeoutMs ?? 8000, 8000),
          })
        : Promise.resolve(validateSourceUrl(link)),
    ),
  );
  for (const check of urlChecks) {
    if (!check.valid) {
      errors.push(`URL check failed for ${check.url}: ${check.reason ?? "invalid"}`);
    }
  }

  const groundFigures = opts.groundFigures ?? opts.verifyUrlsLive ?? false;
  if (groundFigures && errors.length === 0 && uniqueLinks.length > 0) {
    const grounding = await checkJudgeVisibleGrounding(
      { ...candidate, links: uniqueLinks },
      {
        fetchFn: opts.fetchFn,
        timeoutMs: opts.timeoutMs,
        visibleChars: opts.judgeVisibleChars,
      },
    );
    errors.push(...grounding.errors);
  }

  return {
    passed: errors.length === 0,
    errors,
    warnings,
    itemCount,
    noteLength: candidate.note.length,
    urlChecks,
    fileChecks: attachmentValidation.checks,
  };
}
