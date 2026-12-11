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

const GITHUB_TO_PYPI_MAP: Readonly<Record<string, string>> = {
  "huggingface/transformers": "transformers",
  "vllm-project/vllm": "vllm",
  "pytorch/pytorch": "torch",
  "scikit-learn/scikit-learn": "scikit-learn",
  "pandas-dev/pandas": "pandas",
};

export function parseGitHubReleasesAtom(xml: string, repo?: string): GitHubReleaseRow[] {
  const rows: GitHubReleaseRow[] = [];
  for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const block = m[1] ?? "";
    const title = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? "";
    const updated = block.match(/<updated>\s*([^<]+?)\s*<\/updated>/i)?.[1]?.trim();
    const hrefMatch = block.match(/<link[^>]+href="([^"]+)"/i);
    const htmlUrl = hrefMatch?.[1]?.trim();
    const tagFromHref = htmlUrl?.match(/\/releases\/tag\/([^/?#]+)/i)?.[1];
    const tag = tagFromHref ? decodeURIComponent(tagFromHref) : title.match(/(v?\d+\.\d+\.\d+(?:[-+._][A-Za-z0-9.-]+)?)/i)?.[1];
    if (!tag) continue;
    const isPre =
      parsePrerelease(tag) !== null ||
      /\b(pre-?release|alpha|beta|rc)\b/i.test(title) ||
      /\d+\.\d+\.\d+[-.]?(?:a|b|rc|dev)\d+/i.test(tag);
    rows.push({
      tag_name: tag,
      name: title || tag,
      published_at: updated,
      html_url: htmlUrl ?? (repo ? `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}` : undefined),
      prerelease: isPre,
      draft: false,
    });
  }
  return rows;
}

interface PypiProjectJson {
  info?: {
    version?: string;
  };
  releases?: Record<string, Array<{ upload_time_iso_8601?: string; yanked?: boolean }>>;
}

function parsePypiProjectReleases(data: PypiProjectJson, pkg: string): { latestVersion: string; rows: GitHubReleaseRow[] } | null {
  if (!data || typeof data !== "object" || Array.isArray(data) || typeof data.info?.version !== "string") {
    return null;
  }
  const latestVersion = data.info.version;
  const rows: GitHubReleaseRow[] = [];
  for (const [ver, files] of Object.entries(data.releases ?? {})) {
    if (!parseSemver(ver)) continue;
    const validFiles = Array.isArray(files) ? files.filter((f) => !f?.yanked) : [];
    const uploadIso = validFiles[0]?.upload_time_iso_8601 ?? files?.[0]?.upload_time_iso_8601;
    const isPre =
      parsePrerelease(ver) !== null ||
      /\d+\.\d+\.\d+(?:a|b|rc|\.dev|\.post)\d*/i.test(ver);
    rows.push({
      tag_name: `v${ver.replace(/^v/i, "")}`,
      name: ver,
      published_at: uploadIso,
      html_url: `https://pypi.org/project/${encodeURIComponent(pkg)}/${encodeURIComponent(ver)}/`,
      prerelease: isPre,
      draft: false,
    });
  }
  rows.sort((a, b) => {
    const ta = a.published_at ? Date.parse(a.published_at) : 0;
    const tb = b.published_at ? Date.parse(b.published_at) : 0;
    if (Number.isFinite(tb) && Number.isFinite(ta) && tb !== ta) return tb - ta;
    const sa = parseSemver(a.tag_name);
    const sb = parseSemver(b.tag_name);
    if (sa && sb) return compareSemver(sb, sa);
    return 0;
  });
  return rows.length > 0 ? { latestVersion, rows: rows.slice(0, 15) } : null;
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

export function extractNpmPackageName(market: CompetitionMarket): string | null {
  for (const s of [...market.dataSources, market.question]) {
    const m = s.match(/(?:npmjs\.com\/package|registry\.npmjs\.org(?:\/-\/package)?)\/(@[a-z0-9_.-]+\/[a-z0-9_.-]+|[a-z0-9_.-]+)/i);
    if (m?.[1]) return m[1];
  }
  const npmQ = market.question.match(/\bnpm\s+(?:package\s+)?([a-z0-9@][a-z0-9_./-]{0,60})\b/i);
  if (npmQ?.[1] && !/^(release|version|publish|registry)$/i.test(npmQ[1])) {
    return npmQ[1];
  }
  return null;
}

export function extractPypiPackageName(market: CompetitionMarket): string | null {
  for (const s of [...market.dataSources, market.question]) {
    const m = s.match(/pypi\.org\/(?:project|pypi|rss\/project)\/([a-z0-9_.-]+)/i);
    if (m?.[1]) return m[1];
  }
  const pypiQ = market.question.match(/\bpypi\s+(?:package\s+)?([a-z0-9][a-z0-9_.-]{0,60})\b/i);
  if (pypiQ?.[1] && !/^(release|version|publish)$/i.test(pypiQ[1])) {
    return pypiQ[1];
  }
  return null;
}

export function extractCargoCrateName(market: CompetitionMarket): string | null {
  for (const s of [...market.dataSources, market.question]) {
    const m = s.match(/crates\.io\/(?:api\/v1\/)?crates\/([a-z0-9_-]+)/i);
    if (m?.[1]) return m[1];
  }
  const crateQ = market.question.match(/\bcrate\s+([a-z0-9][a-z0-9_-]{0,60})\b/i);
  if (crateQ?.[1] && !/^(release|version|publish|on)$/i.test(crateQ[1])) {
    return crateQ[1];
  }
  return null;
}

export function matchesSoftwareReleases(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (
    market.category === "releases_standards" ||
    combined.includes("nodejs.org/dist/index.json") ||
    combined.includes("go.dev/doc/devel/release") ||
    (combined.includes("github.com/") && combined.includes("/releases")) ||
    isDrupalReleaseMarket(market) ||
    extractNpmPackageName(market) !== null ||
    extractPypiPackageName(market) !== null ||
    extractCargoCrateName(market) !== null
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
      derived: true,
      label: "Days elapsed since latest v" + targetVer[0] + ".x release",
      value: daysSinceLatest,
      unit: "days",
      observedAt: nowIso,
      sourceUrl: url,
    },
  ];
  if (avgIntervalDays !== undefined) {
    dataPoints.push({
      derived: true,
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
      ? `Target version ${matching.row.version} (>= ${targetLabel}) is published with date ${matching.row.date}.`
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
  const m = raw.match(/\d+\.\d+\.\d+-(alpha|beta|rc|dev|next|canary|preview)(?:\.?(\d+))?/i);
  if (!m?.[1]) return null;
  return { stage: m[1].toLowerCase(), num: m[2] ? Number(m[2]) : 0 };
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
  const apiUrl = `https://api.github.com/repos/${repo}/releases?per_page=10`;
  const atomUrl = `https://github.com/${repo}/releases.atom`;
  const pypiPkg = GITHUB_TO_PYPI_MAP[repo.toLowerCase()];
  const pypiJsonUrl = pypiPkg ? `https://pypi.org/pypi/${encodeURIComponent(pypiPkg)}/json` : undefined;

  let rows: GitHubReleaseRow[] = [];
  let sourceLabel = "GitHub Releases API";
  let primaryFeedUrl = apiUrl;

  try {
    const res = await ctx.fetchFn(apiUrl, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "delphi-evidence-miner/0.1.0",
      },
      signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, 6500)),
    });
    if (res.ok) {
      const parsed = (await res.json()) as GitHubReleaseRow[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        rows = parsed;
      }
    }
  } catch {
    // Fall back to GitHub releases Atom feed or PyPI JSON below
  }

  if (rows.length === 0) {
    try {
      const atomRes = await ctx.fetchFn(atomUrl, {
        headers: {
          Accept: "application/atom+xml, application/xml, text/xml;q=0.9",
          "User-Agent": "delphi-evidence-miner/0.1.0",
        },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, 7500)),
      });
      if (atomRes.ok) {
        const contentType = atomRes.headers.get("content-type") ?? "";
        const bodyText = await atomRes.text();
        if (contentType.includes("json") || bodyText.trim().startsWith("[")) {
          const parsed = JSON.parse(bodyText) as GitHubReleaseRow[];
          if (Array.isArray(parsed) && parsed.length > 0) rows = parsed;
        } else {
          const parsedAtom = parseGitHubReleasesAtom(bodyText, repo);
          if (parsedAtom.length > 0) {
            rows = parsedAtom;
            sourceLabel = "GitHub Releases Atom feed";
            primaryFeedUrl = atomUrl;
          }
        }
      }
    } catch {
      // Continue to PyPI JSON fallback if mapped
    }
  }

  let pypiCrossCheck: { latestVersion: string; rows: GitHubReleaseRow[] } | null = null;
  if (pypiPkg && pypiJsonUrl) {
    try {
      const pypiRes = await ctx.fetchFn(pypiJsonUrl, {
        headers: {
          Accept: "application/json",
          "User-Agent": "delphi-evidence-miner/0.1.0",
        },
        signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, 6500)),
      });
      if (pypiRes.ok) {
        const pypiData = (await pypiRes.json()) as PypiProjectJson;
        pypiCrossCheck = parsePypiProjectReleases(pypiData, pypiPkg);
      }
    } catch {
      // Optional cross-check/fallback
    }
  }

  if (rows.length === 0 && pypiCrossCheck) {
    rows = pypiCrossCheck.rows;
    sourceLabel = `PyPI JSON API (${pypiPkg})`;
    primaryFeedUrl = pypiJsonUrl!;
  }
  if (rows.length === 0) return null;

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

  // Compute recent same-minor cadence, or minor-to-minor (.0) cadence when targeting a new minor release
  let avgIntervalDays: number | undefined;
  let recentMinorCadenceDays: number | undefined;
  const computeAvgIntervals = (items: typeof eligible, limit = 4): number | undefined => {
    if (items.length < 2) return undefined;
    const diffs: number[] = [];
    for (let i = 0; i < Math.min(limit, items.length - 1); i++) {
      const d1 = items[i]!.row.published_at ? Date.parse(items[i]!.row.published_at!) : NaN;
      const d2 = items[i + 1]!.row.published_at ? Date.parse(items[i + 1]!.row.published_at!) : NaN;
      if (Number.isFinite(d1) && Number.isFinite(d2) && d1 > d2) {
        diffs.push((d1 - d2) / 86_400_000);
      }
    }
    return diffs.length > 0 ? Number((diffs.reduce((s, d) => s + d, 0) / diffs.length).toFixed(1)) : undefined;
  };
  if (sameMinor.length >= 2) {
    avgIntervalDays = computeAvgIntervals(sameMinor);
  } else if (targetVer[2] === 0) {
    const minorReleases = eligible.filter((x) => !x.row.prerelease && x.semver[2] === 0);
    avgIntervalDays = computeAvgIntervals(minorReleases);
    recentMinorCadenceDays = computeAvgIntervals(minorReleases, 2);
  }

  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);
  const targetLabel = `v${targetVer.join(".")}${targetPre ? `-${targetPre.stage}.${targetPre.num}` : ""}`;
  const daysSinceLatest = latest.row.published_at
    ? Number(Math.max(0, (ctx.nowMs - Date.parse(latest.row.published_at)) / 86_400_000).toFixed(1))
    : undefined;

  const isNearExpectedMinorRelease =
    !matching &&
    !targetPre &&
    recentMinorCadenceDays !== undefined &&
    daysSinceLatest !== undefined &&
    daysSinceLatest >= recentMinorCadenceDays * 0.85;

  const direction: EvidenceDirection = matching ? "YES" : targetPre || isNearExpectedMinorRelease ? "NEUTRAL" : "NO";
  const impliedYesProbability = matching
    ? 0.98
    : targetPre || isNearExpectedMinorRelease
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
  const pypiNote = pypiCrossCheck
    ? ` PyPI JSON (${pypiPkg}) confirms latest="${pypiCrossCheck.latestVersion}".`
    : "";
  const summary = matching
    ? `GitHub ${repo} published ${matching.row.tag_name} on ${matching.row.published_at ?? factDate}, satisfying ${targetLabel}.`
    : `${sourceLabel} for ${repo} shows latest ${releaseKind} ${latest.row.tag_name} (${latest.row.published_at ?? "unknown date"}); ${targetLabel} is not yet published.`;

  const cadenceNote =
    avgIntervalDays !== undefined
      ? sameMinor.length >= 2
        ? ` Recent v${targetVer[0]}.${targetVer[1]}.x releases averaged ${avgIntervalDays} days between tags.`
        : ` Recent minor (.0) releases averaged ${avgIntervalDays} days apart` +
          (recentMinorCadenceDays !== undefined ? ` (last 2 transitions avg ${recentMinorCadenceDays} days).` : ".")
      : "";

  const note =
    `As of ${factDate} (${nowIso}): Official ${sourceLabel} for ${repo} shows latest ${releaseKind} ` +
    `${latest.row.tag_name} published at ${latest.row.published_at ?? "unknown"}` +
    (daysSinceLatest !== undefined ? ` (${daysSinceLatest} days ago).` : ".") +
    ` Target ${targetLabel} is ${matching ? `published (${matching.row.tag_name})` : "not yet present in releases"}.` +
    pypiNote +
    cadenceNote;

  // Prefer fast, reliable non-HTML endpoints (PyPI JSON / releases.atom / exact release tag URL) so verifier never stalls on heavy /releases HTML.
  const candidateLinks = pypiCrossCheck && pypiJsonUrl
    ? [pypiJsonUrl, primaryFeedUrl !== apiUrl ? primaryFeedUrl : atomUrl]
    : [matching?.row.html_url ?? latest.row.html_url ?? atomUrl, primaryFeedUrl !== apiUrl ? primaryFeedUrl : atomUrl];
  const links = candidateLinks.filter((v, idx, arr) => Boolean(v) && arr.indexOf(v) === idx);

  const dataPoints: QuantDataPoint[] = [
    {
      label: `Latest GitHub release for ${repo}`,
      value: latest.row.tag_name,
      threshold: targetLabel,
      observedAt: latest.row.published_at ?? nowIso,
      sourceUrl: primaryFeedUrl,
    },
  ];
  if (pypiCrossCheck && pypiJsonUrl) {
    dataPoints.push({
      label: `PyPI ${pypiPkg} latest version`,
      value: pypiCrossCheck.latestVersion,
      threshold: targetLabel,
      observedAt: nowIso,
      sourceUrl: pypiJsonUrl,
    });
  }
  if (daysSinceLatest !== undefined) {
    dataPoints.push({
      derived: true,
      label: `Days elapsed since ${latest.row.tag_name}`,
      value: daysSinceLatest,
      unit: "days",
      observedAt: nowIso,
      sourceUrl: primaryFeedUrl,
    });
  }
  if (avgIntervalDays !== undefined) {
    dataPoints.push({
      derived: true,
      label: `Recent ${repo} release cadence`,
      value: avgIntervalDays,
      unit: "days",
      observedAt: nowIso,
      sourceUrl: primaryFeedUrl,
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
    derived: true,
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

export interface PypiRssItem {
  version: string;
  semver: [number, number, number];
  prerelease: { stage: string; num: number } | null;
  pubDateIso: string | null;
  link?: string;
}

export function parsePypiRssItems(xml: string): PypiRssItem[] {
  const items: PypiRssItem[] = [];
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = m[1] ?? "";
    const title = block.match(/<title>\s*([^<]+?)\s*<\/title>/i)?.[1]?.trim();
    if (!title) continue;
    const semver = parseSemver(title);
    if (!semver) continue;
    const prerelease = parsePrerelease(title) ?? parseDrupalPrereleaseTag(title.match(/^\d+\.\d+\.\d+[-.]?(a|b|rc)(\d+)$/i)
      ? `${title.replace(/^\d+\.\d+\.\d+[-.]?(a|b|rc)(\d+)$/i, (_, s, n) => `${s === "a" ? "alpha" : s === "b" ? "beta" : "rc"}.${n}`)}`
      : null);
    const link = block.match(/<link>\s*([^<]+?)\s*<\/link>/i)?.[1]?.trim();
    const rawDate = block.match(/<pubDate>\s*([^<]+?)\s*<\/pubDate>/i)?.[1]?.trim();
    const parsedMs = rawDate ? Date.parse(rawDate) : NaN;
    items.push({
      version: title,
      semver,
      prerelease,
      pubDateIso: Number.isFinite(parsedMs) ? new Date(parsedMs).toISOString() : null,
      link,
    });
  }
  return items;
}

async function mineNpmRelease(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const pkg = extractNpmPackageName(market);
  const targetVer = parseSemver(market.question);
  if (!pkg || !targetVer) return null;
  const targetPre = parsePrerelease(market.question);

  const apiUrl = `https://registry.npmjs.org/-/package/${encodeURIComponent(pkg)}/dist-tags`;
  const pageUrl = `https://www.npmjs.com/package/${pkg}`;
  const res = await ctx.fetchFn(apiUrl, {
    headers: { Accept: "application/json", "User-Agent": "delphi-evidence-miner/0.1.0" },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const tags = (await res.json()) as Record<string, string>;
  if (!tags || typeof tags !== "object") return null;

  const entries = Object.entries(tags)
    .map(([tag, ver]) => ({ tag, ver, semver: parseSemver(ver), pre: parsePrerelease(ver) }))
    .filter((x): x is { tag: string; ver: string; semver: [number, number, number]; pre: { stage: string; num: number } | null } =>
      x.semver !== null && (targetPre !== null || (x.pre === null && !/\d+\.\d+\.\d+-[A-Za-z0-9]/.test(x.ver))),
    );
  const matching = entries.find((x) => {
    const cmp = compareSemver(x.semver, targetVer);
    if (cmp > 0) return true;
    if (cmp < 0) return false;
    return comparePrerelease(x.pre, targetPre) >= 0;
  });
  const latestTag = tags.latest;
  if (!latestTag) return null;

  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);
  const targetLabel = `${targetVer.join(".")}${targetPre ? `-${targetPre.stage}.${targetPre.num}` : ""}`;
  const direction: EvidenceDirection = matching ? "YES" : targetPre ? "NEUTRAL" : "NO";
  const impliedYesProbability = matching ? 0.98 : targetPre ? 0.5 : 0.35;
  const confidence = matching ? 0.98 : 0.72;

  const summary = matching
    ? `npm registry dist-tags for ${pkg} lists ${matching.tag}="${matching.ver}", meeting ${targetLabel}.`
    : `npm registry dist-tags for ${pkg} shows latest="${latestTag}"; ${targetLabel} is not yet tagged.`;
  const note =
    `As of ${factDate} (${nowIso}): Official npm registry dist-tags for "${pkg}" report latest="${latestTag}"` +
    (tags.next ? `, next="${tags.next}"` : "") +
    (tags.rc ? `, rc="${tags.rc}"` : "") +
    `. Target ${targetLabel} is ${matching ? `published under dist-tag "${matching.tag}" (${matching.ver})` : "not yet present in dist-tags"}.`;

  const links = [apiUrl, pageUrl];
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
        label: `npm ${pkg} latest dist-tag`,
        value: latestTag,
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

async function minePypiRelease(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const pkg = extractPypiPackageName(market);
  const targetVer = parseSemver(market.question);
  if (!pkg || !targetVer) return null;
  const targetPre = parsePrerelease(market.question);

  const rssUrl = `https://pypi.org/rss/project/${encodeURIComponent(pkg)}/releases.xml`;
  const res = await ctx.fetchFn(rssUrl, {
    headers: { Accept: "application/rss+xml, application/xml, text/xml;q=0.9", "User-Agent": "delphi-evidence-miner/0.1.0" },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const xml = await res.text();
  const rows = parsePypiRssItems(xml).filter((r) => targetPre !== null || r.prerelease === null);
  if (rows.length === 0) return null;

  const matching = rows.find((r) => {
    const cmp = compareSemver(r.semver, targetVer);
    if (cmp > 0) return true;
    if (cmp < 0) return false;
    return comparePrerelease(r.prerelease, targetPre) >= 0;
  });
  const latest = rows[0]!;
  const nowIso = new Date(ctx.nowMs).toISOString();
  const factDate = nowIso.slice(0, 10);
  const targetLabel = `${targetVer.join(".")}${targetPre ? `-${targetPre.stage}.${targetPre.num}` : ""}`;
  const direction: EvidenceDirection = matching ? "YES" : targetPre ? "NEUTRAL" : "NO";
  const impliedYesProbability = matching ? 0.98 : targetPre ? 0.5 : 0.35;
  const confidence = matching ? 0.98 : 0.72;

  const summary = matching
    ? `PyPI releases feed for ${pkg} lists ${matching.version} (${matching.pubDateIso ?? factDate}), meeting ${targetLabel}.`
    : `PyPI releases feed for ${pkg} latest release is ${latest.version} (${latest.pubDateIso ?? "date n/a"}); ${targetLabel} is not yet listed.`;
  const note =
    `As of ${factDate} (${nowIso}): Official PyPI release RSS feed for "${pkg}" shows latest release ` +
    `${latest.version} (published ${latest.pubDateIso ?? "unknown"}). Target ${targetLabel} is ` +
    `${matching ? `published (${matching.version} at ${matching.pubDateIso ?? "unknown"})` : "not yet listed"}.`;

  const links = matching?.link ? [rssUrl, matching.link] : [rssUrl];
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
        label: `PyPI ${pkg} latest release`,
        value: latest.version,
        threshold: targetLabel,
        observedAt: latest.pubDateIso ?? nowIso,
        sourceUrl: rssUrl,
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

async function mineCratesIoRelease(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const crateName = extractCargoCrateName(market);
  const targetVer = parseSemver(market.question);
  if (!crateName || !targetVer) return null;
  const targetPre = parsePrerelease(market.question);

  const apiUrl = `https://crates.io/api/v1/crates/${encodeURIComponent(crateName)}`;
  const pageUrl = `https://crates.io/crates/${encodeURIComponent(crateName)}`;
  const res = await ctx.fetchFn(apiUrl, {
    headers: {
      Accept: "application/json",
      "User-Agent": "delphi-evidence-miner/0.1.0 (+https://github.com/xgbtxy/delphi-evidence-miner)",
    },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as {
    crate?: {
      max_stable_version?: string | null;
      max_version?: string | null;
      newest_version?: string | null;
      updated_at?: string | null;
    };
  };
  const crateInfo = body.crate;
  if (!crateInfo) return null;

  const candidateVers = [
    crateInfo.max_stable_version,
    crateInfo.newest_version,
    crateInfo.max_version,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
  if (candidateVers.length === 0) return null;

  const parsed = candidateVers
    .map((ver) => ({ ver, semver: parseSemver(ver), pre: parsePrerelease(ver) }))
    .filter(
      (x): x is { ver: string; semver: [number, number, number]; pre: { stage: string; num: number } | null } =>
        x.semver !== null && (targetPre !== null || (x.pre === null && !/\d+\.\d+\.\d+-[A-Za-z0-9]/.test(x.ver))),
    );
  if (parsed.length === 0) return null;

  const matching = parsed.find((x) => {
    const cmp = compareSemver(x.semver, targetVer);
    if (cmp > 0) return true;
    if (cmp < 0) return false;
    return comparePrerelease(x.pre, targetPre) >= 0;
  });

  const latestVer = matching?.ver ?? crateInfo.max_stable_version ?? parsed[0]!.ver;
  const nowIso = new Date(ctx.nowMs).toISOString();
  const observedAt =
    crateInfo.updated_at && Number.isFinite(Date.parse(crateInfo.updated_at))
      ? new Date(Date.parse(crateInfo.updated_at)).toISOString()
      : nowIso;
  const factDate = nowIso.slice(0, 10);
  const targetLabel = `${targetVer.join(".")}${targetPre ? `-${targetPre.stage}.${targetPre.num}` : ""}`;

  const direction: EvidenceDirection = matching ? "YES" : targetPre ? "NEUTRAL" : "NO";
  const impliedYesProbability = matching ? 0.98 : targetPre ? 0.5 : 0.32;
  const confidence = matching ? 0.98 : 0.74;

  const summary = matching
    ? `crates.io API for "${crateName}" lists published version ${matching.ver} (updated ${observedAt}), meeting target ${targetLabel}.`
    : `crates.io API for "${crateName}" reports max_stable_version="${crateInfo.max_stable_version ?? latestVer}"; target ${targetLabel} is not yet published.`;
  const note =
    `As of ${factDate} (${nowIso}): Official Rust crates.io Registry API for crate "${crateName}" reports ` +
    `max_stable_version="${crateInfo.max_stable_version ?? "none"}", max_version="${crateInfo.max_version ?? latestVer}" ` +
    `(updated_at=${crateInfo.updated_at ?? observedAt}). Target ${targetLabel} is ` +
    `${matching ? `published (${matching.ver})` : "not yet published"}.`;

  const links = [apiUrl, pageUrl];
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "software-releases",
    direction,
    observedAt,
    factDate,
    summary,
    note,
    links,
    dataPoints: [
      {
        label: `crates.io ${crateName} max_stable_version`,
        value: latestVer,
        threshold: targetLabel,
        observedAt,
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
  if (extractNpmPackageName(market) !== null) {
    return mineNpmRelease(market, ctx);
  }
  if (extractPypiPackageName(market) !== null) {
    return minePypiRelease(market, ctx);
  }
  if (extractCargoCrateName(market) !== null) {
    return mineCratesIoRelease(market, ctx);
  }
  if (combined.includes("github.com/")) {
    return mineGitHubRelease(market, ctx);
  }
  return null;
}
