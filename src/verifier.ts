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
 * URL patterns empirically confirmed to return HTTP 403 / blocked statuses to Delphi's
 * cloud verification crawler (causing `verdict: "unverifiable"` and wasting market/hourly slots).
 */
const JUDGE_CRAWLER_BLOCKED_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /^https:\/\/(?:[a-z0-9-]+\.)?liquipedia\.net\/.*\/api\.php\b/i,
    reason:
      "Liquipedia MediaWiki api.php endpoints block Delphi's verification crawler (verdict=unverifiable); use crawlable official organizer/federation sources instead",
  },
];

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
    if (
      res.status === 405 ||
      res.status === 403 ||
      res.status === 404 ||
      res.status === 400 ||
      res.status === 501
    ) {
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

    const ok = res.status >= 200 && res.status < 400;
    return {
      url,
      valid: ok,
      reachable: ok,
      statusCode: res.status,
      contentType: res.headers.get("content-type") ?? undefined,
      reason: ok ? undefined : `Upstream returned HTTP ${res.status}`,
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
