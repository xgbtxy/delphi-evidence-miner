import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import type { SourceAdapterContext } from "./noaa-hydrology.js";

interface NodeReleaseRow {
  version: string;
  date: string;
  lts?: string | false;
}

interface GoReleaseRow {
  version: string;
  stable: boolean;
}

interface GitHubReleaseRow {
  tag_name: string;
  name?: string;
  published_at?: string;
  html_url?: string;
  prerelease?: boolean;
  draft?: boolean;
}

export interface DrupalReleaseRow {
  version: string;
  semver: [number, number, number];
  prereleaseTag: string | null;
  isStable: boolean;
  dateEpochSec: number | null;
  dateIso: string | null;
  status?: string;
}

const DRUPAL_XML_URL = "https://updates.drupal.org/release-history/drupal/current";
const DRUPAL_RELEASES_PAGE_URL = "https://www.drupal.org/project/drupal/releases";

export function parseDrupalReleaseHistoryXml(xml: string): DrupalReleaseRow[] {
  const rows: DrupalReleaseRow[] = [];
  const releaseBlockRe = /<release\b[^>]*>([\s\S]*?)<\/release>/gi;
  for (const match of xml.matchAll(releaseBlockRe)) {
    const block = match[1] ?? "";
    const versionMatch = block.match(/<version>\s*([^<]+?)\s*<\/version>/i);
    if (!versionMatch?.[1]) continue;
    const version = versionMatch[1].trim();

    const statusMatch = block.match(/<status>\s*([^<]+?)\s*<\/status>/i);
    const status = statusMatch?.[1]?.trim().toLowerCase();
    if (status === "unpublished") continue;

    const stableMatch = version.match(/^(\d+)\.(\d+)\.(\d+)$/);
    const preMatch = version.match(/^(\d+)\.(\d+)\.(\d+)-([A-Za-z0-9._-]+)$/);
    let semver: [number, number, number];
    let prereleaseTag: string | null;
    let isStable: boolean;
    if (stableMatch?.[1] && stableMatch[2] && stableMatch[3]) {
      semver = [Number(stableMatch[1]), Number(stableMatch[2]), Number(stableMatch[3])];
      prereleaseTag = null;
      isStable = true;
    } else if (preMatch?.[1] && preMatch[2] && preMatch[3] && preMatch[4]) {
      semver = [Number(preMatch[1]), Number(preMatch[2]), Number(preMatch[3])];
      prereleaseTag = preMatch[4].toLowerCase();
      isStable = false;
    } else {
      continue;
    }

    const dateMatch = block.match(/<date>\s*(\d+)\s*<\/date>/i);
    const epochSec = dateMatch?.[1] ? Number(dateMatch[1]) : NaN;
    const dateEpochSec = Number.isFinite(epochSec) && epochSec > 0 ? epochSec : null;
    const dateIso = dateEpochSec !== null ? new Date(dateEpochSec * 1000).toISOString() : null;

    rows.push({
      version,
      semver,
      prereleaseTag,
      isStable,
      dateEpochSec,
      dateIso,
      status,
    });
  }
  return rows;
}

function isDrupalReleaseMarket(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  const hasDrupal = combined.includes("drupal");
  const hasReleaseSignal =
    combined.includes("release") ||
    combined.includes("published") ||
    combined.includes("drupal.org");
  return hasDrupal && hasReleaseSignal && parseSemver(market.question) !== null;
}

export function parseSemver(raw: string): [number, number, number] | null {
  const m = raw.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

export function matchesSoftwareReleases(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (
    market.category === "releases_standards" ||
    combined.includes("nodejs.org/dist/index.json") ||
    combined.includes("go.dev/doc/devel/release") ||
    (combined.includes("github.com/") && combined.includes("/releases")) ||
    isDrupalReleaseMarket(market)
  );
}

async function mineNodeRelease(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const targetVer = parseSemver(market.question);
  if (!targetVer) return null;
  const url = "https://nodejs.org/dist/index.json";
  const res = await ctx.fetchFn(url, {
    headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const releases = (await res.json()) as NodeReleaseRow[];
  if (!Array.isArray(releases) || releases.length === 0) return null;

  const sameMajor = releases
    .map((r) => ({ row: r, semver: parseSemver(r.version) }))
    .filter((x): x is { row: NodeReleaseRow; semver: [number, number, number] } =>
      x.semver !== null && x.semver[0] === targetVer[0] && !x.row.version.includes("alpha") && !x.row.version.includes("rc"),
    );

  const matching = sameMajor.find((x) => compareSemver(x.semver, targetVer) >= 0);
  const latest = sameMajor[0];
  if (!latest) return null;

  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);
  const targetLabel = `v${targetVer.join(".")}`;

  // Calculate historical cadence between consecutive minor/patch releases in this major line
  let avgIntervalDays: number | undefined;
  if (sameMajor.length >= 3) {
    const diffs: number[] = [];
    for (let i = 0; i < Math.min(4, sameMajor.length - 1); i++) {
      const d1 = Date.parse(sameMajor[i]!.row.date);
      const d2 = Date.parse(sameMajor[i + 1]!.row.date);
      if (Number.isFinite(d1) && Number.isFinite(d2) && d1 > d2) {
        diffs.push((d1 - d2) / 86_400_000);
      }
    }
    if (diffs.length > 0) {
      avgIntervalDays = Number((diffs.reduce((s, d) => s + d, 0) / diffs.length).toFixed(1));
    }
  }

  const daysSinceLatest = Number(
    Math.max(0, (ctx.nowMs - Date.parse(latest.row.date)) / 86_400_000).toFixed(1),
  );
  const direction: EvidenceDirection = matching ? "YES" : daysSinceLatest < 6 ? "NO" : "NEUTRAL";
  const impliedYesProbability = matching ? 0.98 : avgIntervalDays && daysSinceLatest >= avgIntervalDays * 0.75 ? 0.65 : 0.35;
  const confidence = matching ? 0.98 : 0.74;

  const dataPoints: QuantDataPoint[] = [
    {
      label: `Latest Node.js v${targetVer[0]}.x release in dist/index.json`,
      value: latest.row.version,
      observedAt: `${latest.row.date}T00:00:00Z`,
      threshold: targetLabel,
      sourceUrl: url,
    },
    {
      label: "Days elapsed since latest v" + targetVer[0] + ".x release",
      value: daysSinceLatest,
      unit: "days",
      observedAt: nowIso,
      sourceUrl: url,
    },
  ];
  if (avgIntervalDays !== undefined) {
    dataPoints.push({
      label: `Recent Node.js v${targetVer[0]}.x average release cadence`,
      value: avgIntervalDays,
      unit: "days",
      observedAt: nowIso,
      sourceUrl: url,
    });
  }

  const summary = matching
    ? `nodejs.org/dist/index.json lists ${matching.row.version} released ${matching.row.date}, meeting target ${targetLabel}.`
    : `nodejs.org/dist/index.json latest v${targetVer[0]}.x release is ${latest.row.version} (${latest.row.date}, ${daysSinceLatest}d ago); ${targetLabel} is not yet listed.`;

  const note =
    `As of ${factDate} (${nowIso}): Official Node.js release index (nodejs.org/dist/index.json) shows latest v${targetVer[0]}.x release ` +
    `${latest.row.version} dated ${latest.row.date} (${daysSinceLatest} days ago). ` +
    (matching
      ? `Target version ${matching.row.version} (>= ${targetLabel}) is ALREADY published with date ${matching.row.date}.`
      : `Target ${targetLabel} is not yet published.` +
        (avgIntervalDays !== undefined
          ? ` Recent v${targetVer[0]}.x releases averaged ${avgIntervalDays} days between tags.`
          : ""));

  const links = [url, "https://github.com/nodejs/node/releases"];
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "software-releases",
    direction,
    observedAt: nowIso,
    factDate,
    summary,
    note,
    links,
    dataPoints,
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

async function mineGoRelease(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const targetVer = parseSemver(market.question);
  if (!targetVer) return null;
  const apiUrl = "https://go.dev/dl/?mode=json";
  const docUrl = "https://go.dev/doc/devel/release";
  const res = await ctx.fetchFn(apiUrl, {
    headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const rows = (await res.json()) as GoReleaseRow[];
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const sameMinor = rows
    .map((r) => ({ row: r, semver: parseSemver(r.version) }))
    .filter((x): x is { row: GoReleaseRow; semver: [number, number, number] } =>
      x.semver !== null && x.semver[0] === targetVer[0] && x.semver[1] === targetVer[1],
    );
  const matching = sameMinor.find((x) => compareSemver(x.semver, targetVer) >= 0);
  const latest = sameMinor[0] ?? { row: rows[0]!, semver: parseSemver(rows[0]!.version) };

  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);
  const targetLabel = `go${targetVer.join(".")}`;
  const direction: EvidenceDirection = matching ? "YES" : "NO";
  const impliedYesProbability = matching ? 0.98 : 0.42;
  const confidence = matching ? 0.98 : 0.72;

  const summary = matching
    ? `go.dev/dl/?mode=json lists ${matching.row.version} as a published stable release, meeting ${targetLabel}.`
    : `go.dev/dl/?mode=json latest listed release on the go${targetVer[0]}.${targetVer[1]} branch is ${latest.row.version}; ${targetLabel} is not yet published.`;

  const note =
    `As of ${factDate} (${nowIso}): Official Go download manifest (go.dev/dl/?mode=json) reports latest stable release ` +
    `${latest.row.version} (stable=${String(latest.row.stable)}). Target ${targetLabel} is ${matching ? "PUBLISHED" : "not yet listed"}.`;

  const links = [apiUrl, docUrl];
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "software-releases",
    direction,
    observedAt: nowIso,
    factDate,
    summary,
    note,
    links,
    dataPoints: [
      {
        label: "Latest Go release in go.dev/dl/?mode=json",
        value: latest.row.version,
        threshold: targetLabel,
        observedAt: nowIso,
        sourceUrl: apiUrl,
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

export function parsePrerelease(raw: string): { stage: string; num: number } | null {
  const m = raw.match(/\d+\.\d+\.\d+-(alpha|beta|rc)\.(\d+)/i);
  if (!m?.[1] || !m[2]) return null;
  return { stage: m[1].toLowerCase(), num: Number(m[2]) };
}

function comparePrerelease(
  a: { stage: string; num: number } | null,
  b: { stage: string; num: number } | null,
): number {
  const rank = (p: { stage: string; num: number } | null): number => {
    if (!p) return 1_000_000; // stable release > any prerelease
    const base = p.stage === "rc" ? 30_000 : p.stage === "beta" ? 20_000 : 10_000;
    return base + p.num;
  };
  return rank(a) - rank(b);
}

async function mineGitHubRelease(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const combined = `${market.question} ${market.dataSources.join(" ")}`;
  const repoMatch = combined.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/releases/i);
  const targetVer = parseSemver(market.question);
  if (!repoMatch?.[1] || !targetVer) return null;
  const targetPre = parsePrerelease(market.question);

  const repo = repoMatch[1];
  const apiUrl = `https://api.github.com/repos/${repo}/releases?per_page=15`;
  const htmlUrl = `https://github.com/${repo}/releases`;

  const res = await ctx.fetchFn(apiUrl, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "delphi-evidence-miner/0.1.0",
    },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const rows = (await res.json()) as GitHubReleaseRow[];
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const eligible = rows
    .filter((r) => !r.draft && (targetPre !== null || !r.prerelease))
    .map((r) => ({ row: r, semver: parseSemver(r.tag_name), pre: parsePrerelease(r.tag_name) }))
    .filter(
      (x): x is { row: GitHubReleaseRow; semver: [number, number, number]; pre: { stage: string; num: number } | null } =>
        x.semver !== null,
    );
  if (eligible.length === 0) return null;

  const sameMinor = eligible.filter((x) => x.semver[0] === targetVer[0] && x.semver[1] === targetVer[1]);
  const pool = sameMinor.length > 0 ? sameMinor : eligible;
  const matching = pool.find((x) => {
    const cmp = compareSemver(x.semver, targetVer);
    if (cmp > 0) return true;
    if (cmp < 0) return false;
    return comparePrerelease(x.pre, targetPre) >= 0;
  });
  const latest = pool[0]!;

  // Compute recent same-minor release cadence when multiple historical releases exist
  let avgIntervalDays: number | undefined;
  if (sameMinor.length >= 2) {
    const diffs: number[] = [];
    for (let i = 0; i < Math.min(4, sameMinor.length - 1); i++) {
      const d1 = sameMinor[i]!.row.published_at ? Date.parse(sameMinor[i]!.row.published_at!) : NaN;
      const d2 = sameMinor[i + 1]!.row.published_at ? Date.parse(sameMinor[i + 1]!.row.published_at!) : NaN;
      if (Number.isFinite(d1) && Number.isFinite(d2) && d1 > d2) {
        diffs.push((d1 - d2) / 86_400_000);
      }
    }
    if (diffs.length > 0) {
      avgIntervalDays = Number((diffs.reduce((s, d) => s + d, 0) / diffs.length).toFixed(1));
    }
  }

  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);
  const targetLabel = `v${targetVer.join(".")}${targetPre ? `-${targetPre.stage}.${targetPre.num}` : ""}`;
  const daysSinceLatest = latest.row.published_at
    ? Number(Math.max(0, (ctx.nowMs - Date.parse(latest.row.published_at)) / 86_400_000).toFixed(1))
    : undefined;

  const direction: EvidenceDirection = matching ? "YES" : targetPre ? "NEUTRAL" : "NO";
  const impliedYesProbability = matching
    ? 0.98
    : targetPre
      ? 0.5
      : avgIntervalDays !== undefined && daysSinceLatest !== undefined && daysSinceLatest < avgIntervalDays * 0.55
        ? 0.24
        : 0.38;
  const confidence = matching
    ? 0.98
    : avgIntervalDays !== undefined && daysSinceLatest !== undefined && daysSinceLatest < avgIntervalDays * 0.55
      ? 0.82
      : 0.72;

  const releaseKind = targetPre ? "release/prerelease" : "stable release";
  const summary = matching
    ? `GitHub ${repo} published ${matching.row.tag_name} on ${matching.row.published_at ?? factDate}, satisfying ${targetLabel}.`
    : `GitHub ${repo} latest ${releaseKind} is ${latest.row.tag_name} (${latest.row.published_at ?? "unknown date"}); ${targetLabel} is not yet published.`;

  const note =
    `As of ${factDate} (${nowIso}): Official GitHub Releases API for ${repo} shows latest ${releaseKind} ` +
    `${latest.row.tag_name} published at ${latest.row.published_at ?? "unknown"}` +
    (daysSinceLatest !== undefined ? ` (${daysSinceLatest} days ago).` : ".") +
    ` Target ${targetLabel} is ${matching ? `ALREADY PUBLISHED (${matching.row.tag_name})` : "not yet present in releases"}.` +
    (avgIntervalDays !== undefined
      ? ` Recent v${targetVer[0]}.${targetVer[1]}.x releases averaged ${avgIntervalDays} days between tags.`
      : "");

  const links = [matching?.row.html_url ?? latest.row.html_url ?? htmlUrl, htmlUrl].filter(
    (v, idx, arr) => arr.indexOf(v) === idx,
  );

  const dataPoints: QuantDataPoint[] = [
    {
      label: `Latest GitHub release for ${repo}`,
      value: latest.row.tag_name,
      threshold: targetLabel,
      observedAt: latest.row.published_at ?? nowIso,
      sourceUrl: htmlUrl,
    },
  ];
  if (daysSinceLatest !== undefined) {
    dataPoints.push({
      label: `Days elapsed since ${latest.row.tag_name}`,
      value: daysSinceLatest,
      unit: "days",
      observedAt: nowIso,
      sourceUrl: htmlUrl,
    });
  }
  if (avgIntervalDays !== undefined) {
    dataPoints.push({
      label: `Recent ${repo} v${targetVer[0]}.${targetVer[1]}.x release cadence`,
      value: avgIntervalDays,
      unit: "days",
      observedAt: nowIso,
      sourceUrl: htmlUrl,
    });
  }

  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "software-releases",
    direction,
    observedAt: nowIso,
    factDate,
    summary,
    note,
    links,
    dataPoints,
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

function parseDrupalPrereleaseTag(tag: string | null): { stage: string; num: number } | null {
  if (!tag) return null;
  const m = tag.match(/^(alpha|beta|rc)\.?(\d+)$/i);
  if (!m?.[1] || !m[2]) return null;
  return { stage: m[1].toLowerCase(), num: Number(m[2]) };
}

async function mineDrupalRelease(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const targetVer = parseSemver(market.question);
  if (!targetVer) return null;

  const targetPreMatch = market.question.match(
    new RegExp(`${targetVer[0]}\\.${targetVer[1]}\\.${targetVer[2]}-(alpha|beta|rc)\\.?(\\d+)`, "i"),
  );
  const targetPre =
    targetPreMatch?.[1] && targetPreMatch[2]
      ? { stage: targetPreMatch[1].toLowerCase(), num: Number(targetPreMatch[2]) }
      : null;

  const res = await ctx.fetchFn(DRUPAL_XML_URL, {
    headers: {
      Accept: "application/xml, text/xml;q=0.9, */*;q=0.5",
      "User-Agent": "delphi-evidence-miner/0.1.0",
    },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const xml = await res.text();
  const releases = parseDrupalReleaseHistoryXml(xml);
  if (releases.length === 0) return null;

  const stableReleases = releases
    .filter((r) => r.isStable)
    .sort((a, b) => {
      const cmp = compareSemver(b.semver, a.semver);
      if (cmp !== 0) return cmp;
      return (b.dateEpochSec ?? 0) - (a.dateEpochSec ?? 0);
    });

  const targetMajorPrereleases = releases
    .filter((r) => !r.isStable && r.semver[0] === targetVer[0])
    .sort((a, b) => {
      const cmp = compareSemver(b.semver, a.semver);
      if (cmp !== 0) return cmp;
      const preCmp = comparePrerelease(
        parseDrupalPrereleaseTag(b.prereleaseTag),
        parseDrupalPrereleaseTag(a.prereleaseTag),
      );
      if (preCmp !== 0) return preCmp;
      return (b.dateEpochSec ?? 0) - (a.dateEpochSec ?? 0);
    });

  const matching = targetPre
    ? releases.find((r) => {
        const cmp = compareSemver(r.semver, targetVer);
        if (cmp > 0) return r.isStable;
        if (cmp < 0) return false;
        if (r.isStable) return true;
        const rowPre = parseDrupalPrereleaseTag(r.prereleaseTag);
        return rowPre !== null && comparePrerelease(rowPre, targetPre) >= 0;
      })
    : stableReleases.find((r) => compareSemver(r.semver, targetVer) >= 0);

  const latestStable = stableReleases[0];
  const latestTargetPre = targetMajorPrereleases[0];

  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);
  const targetLabel = `${targetVer.join(".")}${targetPre ? `-${targetPre.stage}${targetPre.num}` : ""}`;

  const hasTargetRc =
    latestTargetPre !== undefined &&
    compareSemver(latestTargetPre.semver, targetVer) === 0 &&
    /^rc/i.test(latestTargetPre.prereleaseTag ?? "");

  const direction: EvidenceDirection = matching
    ? "YES"
    : hasTargetRc || targetPre !== null
      ? "NEUTRAL"
      : "NO";
  const impliedYesProbability = matching
    ? 0.98
    : hasTargetRc
      ? 0.5
      : latestTargetPre
        ? 0.32
        : 0.25;
  const confidence = matching ? 0.98 : hasTargetRc ? 0.78 : 0.8;

  const latestStableDesc = latestStable
    ? `${latestStable.version} (${latestStable.dateIso ?? "date n/a"})`
    : "none listed";
  const latestPreDesc = latestTargetPre
    ? `${latestTargetPre.version} (${latestTargetPre.dateIso ?? "date n/a"})`
    : undefined;

  const targetKind = targetPre ? "release/prerelease" : "stable release";
  const summary = matching
    ? `updates.drupal.org/release-history/drupal/current lists Drupal ${matching.version} published on ${matching.dateIso ?? factDate}, satisfying target Drupal ${targetLabel}.`
    : `updates.drupal.org/release-history/drupal/current shows latest stable Drupal ${latestStableDesc}` +
      (latestPreDesc ? ` and latest Drupal ${targetVer[0]}.x prerelease ${latestPreDesc}` : "") +
      `; stable target Drupal ${targetLabel} is not yet published.`;

  const note =
    `As of ${factDate} (${nowIso}): Official Drupal Core update XML (updates.drupal.org/release-history/drupal/current) ` +
    (matching
      ? `confirms ${targetKind} Drupal ${matching.version} published at ${matching.dateIso ?? "unknown UTC"}` +
        (matching.dateEpochSec !== null ? ` (Unix ${matching.dateEpochSec})` : "") +
        `, satisfying target Drupal ${targetLabel}.`
      : `lists latest stable release ${latestStableDesc}` +
        (latestPreDesc ? ` and prerelease ${latestPreDesc}` : "") +
        `. Target ${targetKind} Drupal ${targetLabel} is not yet listed as published in the official release feed.`);

  const links = [DRUPAL_XML_URL, DRUPAL_RELEASES_PAGE_URL];
  const dataPoints: QuantDataPoint[] = [];
  if (matching) {
    dataPoints.push({
      label: `Published Drupal Core ${targetKind}`,
      value: matching.version,
      threshold: targetLabel,
      observedAt: matching.dateIso ?? nowIso,
      sourceUrl: DRUPAL_XML_URL,
    });
  } else if (latestStable) {
    dataPoints.push({
      label: "Latest stable Drupal Core release in official XML",
      value: latestStable.version,
      threshold: targetLabel,
      observedAt: latestStable.dateIso ?? nowIso,
      sourceUrl: DRUPAL_XML_URL,
    });
  }
  if (latestTargetPre) {
    dataPoints.push({
      label: `Latest Drupal ${targetVer[0]}.x prerelease in official XML`,
      value: latestTargetPre.version,
      threshold: targetLabel,
      observedAt: latestTargetPre.dateIso ?? nowIso,
      sourceUrl: DRUPAL_XML_URL,
    });
  }
  dataPoints.push({
    label: "Total parsed Drupal Core releases in update XML",
    value: releases.length,
    unit: "releases",
    observedAt: nowIso,
    sourceUrl: DRUPAL_XML_URL,
  });

  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "software-releases",
    direction,
    observedAt: nowIso,
    factDate,
    summary,
    note,
    links,
    dataPoints,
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

export async function mineSoftwareReleaseEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  if (combined.includes("nodejs.org/dist/index.json")) {
    return mineNodeRelease(market, ctx);
  }
  if (combined.includes("go.dev/doc/devel/release") || /\bgo\s+\d+\.\d+\.\d+/i.test(market.question)) {
    return mineGoRelease(market, ctx);
  }
  if (isDrupalReleaseMarket(market)) {
    return mineDrupalRelease(market, ctx);
  }
  if (combined.includes("github.com/")) {
    return mineGitHubRelease(market, ctx);
  }
  return null;
}
