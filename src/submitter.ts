import { readFile } from "node:fs/promises";
import {
  EvidenceApiError,
  EvidenceClient,
  TermsNotAcceptedError,
  type Submission,
} from "@gensyn-ai/gensyn-delphi-sdk";
import { loadAttachmentFiles } from "./attachments.js";
import {
  baseUnitsToUsdc,
  buildDiscoveryOptionsFromConfig,
  fetchCompetitionMarkets,
  rankMarkets,
} from "./discovery.js";
import { createRetryingFetch } from "./http.js";
import { scoreEvidenceCandidate } from "./scoring.js";
import { matchAdaptersForMarket, mineEvidenceForMarket } from "./sources/index.js";
import { buildIdempotencyKey, computeFactFingerprint, MinerStateStore } from "./state.js";
import type {
  CompetitionMarket,
  EvidenceCandidate,
  EvidenceFileAttachment,
  ExtendedEntryState,
  ExtendedEvidenceLimits,
  ExtendedSubmissionMarket,
  MinerConfig,
  QualityScoreBreakdown,
  QualificationProgress,
  RankedMarket,
  SubmissionAuditRecord,
  VerificationResult,
} from "./types.js";
import { MAX_SUBMISSION_ITEMS, verifyCandidate } from "./verifier.js";

export interface CandidateEvaluation {
  ranked: RankedMarket;
  candidate: EvidenceCandidate | null;
  verification?: VerificationResult;
  score?: QualityScoreBreakdown;
  action:
    | "submitted_live"
    | "would_submit_dry_run"
    | "skipped_no_evidence"
    | "skipped_verification_failed"
    | "skipped_below_quality_threshold"
    | "blocked_conflict_or_dedupe"
    | "skipped_remote_entry_state"
    | "skipped_remote_duplicate"
    | "error_api";
  detail: string;
  idempotencyKey?: string;
  submission?: Submission;
}

export interface MinerRunReport {
  mode: "dry-run" | "live";
  startedAt: string;
  finishedAt: string;
  totalMarketsFetched: number;
  eligibleMarketsCount: number;
  evaluatedCount: number;
  submittedCount: number;
  wouldSubmitCount: number;
  termsRequired?: { version: string; url: string };
  limitsSnapshot?: {
    submitsLeftThisHour: number;
    submissionsPerMarket: number;
    dailyCapLeftUsdc: number;
    standingTier?: string;
    strikesInWindow?: number;
  };
  qualification: QualificationProgress;
  evaluations: CandidateEvaluation[];
}

export interface RunMinerDeps {
  fetchFn?: typeof fetch;
  client?: EvidenceClient;
  stateStore?: MinerStateStore;
  nowMs?: number;
  mineFn?: (market: CompetitionMarket) => Promise<EvidenceCandidate | null>;
}

export function createDelphiEvidenceClient(
  config: MinerConfig,
  fetchFn?: typeof fetch,
): EvidenceClient {
  if (!config.apiKey) {
    throw new Error("Cannot create EvidenceClient without apiKey.");
  }
  const effectiveFetch =
    fetchFn ??
    createRetryingFetch(fetch, {
      timeoutMs: Math.max(config.httpTimeoutMs, 15_000),
      retries: 2,
      retryDelayMs: 400,
      retryIdempotentPost: true,
    });
  return new EvidenceClient({
    baseUrl: config.apiUrl,
    apiKey: config.apiKey,
    agentId: config.agentId,
    agentHarness: config.agentHarness,
    agentModel: config.agentModel,
    fetch: effectiveFetch,
  });
}

function summarizeRemoteNoteOverlap(
  candidate: EvidenceCandidate,
  remoteItems: {
    note: string | null;
    links: string[];
    files?: { name: string | null; sizeBytes: number }[];
  }[],
): boolean {
  const candLinks = new Set(candidate.links.map((u) => u.trim().toLowerCase()));
  const candSummary = candidate.summary.trim().toLowerCase();
  const candFiles = new Set(
    (candidate.files ?? []).map((f) => `${f.name.trim().toLowerCase()}:${f.sizeBytes}`),
  );
  for (const item of remoteItems) {
    if (candSummary && item.note && item.note.toLowerCase().includes(candSummary)) {
      return true;
    }
    const matchingLinks = item.links.filter((l) => candLinks.has(l.trim().toLowerCase()));
    if (matchingLinks.length > 0 && item.note && item.note.includes(candidate.factDate)) {
      return true;
    }
    if (candFiles.size > 0 && Array.isArray(item.files)) {
      const hasMatchingFile = item.files.some(
        (rf) => rf.name && candFiles.has(`${rf.name.trim().toLowerCase()}:${rf.sizeBytes}`),
      );
      if (hasMatchingFile) return true;
    }
  }
  return false;
}

function buildCuratedCandidate(opts: {
  market: CompetitionMarket;
  note: string;
  links: string[];
  files?: EvidenceFileAttachment[];
  direction: EvidenceCandidate["direction"];
  nowMs: number;
}): EvidenceCandidate {
  const observedAt = new Date(opts.nowMs).toISOString();
  const dateMatch = opts.note.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  const factDate = dateMatch?.[1] ?? observedAt.slice(0, 10);
  const summary = (
    opts.note ||
    (opts.files ?? []).map((f) => f.name).join(", ") ||
    opts.links.join(", ")
  )
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  const primarySourceUrl =
    opts.links[0] ?? opts.market.dataSources[0] ?? "https://competition.delphi.fyi";
  const numericTokens = [...opts.note.matchAll(/[-+]?\d+(?:,\d{3})*(?:\.\d+)?%?/g)]
    .slice(0, 3)
    .map((m, idx) => ({
      label: `Primary figure #${idx + 1}`,
      value: m[0]!,
      observedAt,
      sourceUrl: primarySourceUrl,
    }));
  const dataPoints =
    numericTokens.length > 0
      ? numericTokens
      : (opts.files ?? []).map((f) => ({
          label: `Attached primary document (${f.name})`,
          value: f.sizeBytes,
          unit: "bytes",
          observedAt,
          sourceUrl: primarySourceUrl,
        }));

  return {
    marketAddress: opts.market.address,
    marketQuestion: opts.market.question,
    adapter: opts.files && opts.files.length > 0 ? "curated-attachment" : "curated-primary",
    direction: opts.direction,
    observedAt,
    factDate,
    summary,
    note: opts.note,
    links: opts.links,
    files: opts.files,
    dataPoints,
    sourceAuthority: "primary_official",
    confidence: 0.92,
    impliedYesProbability:
      opts.direction === "YES" ? 0.85 : opts.direction === "NO" ? 0.15 : undefined,
    factFingerprint: computeFactFingerprint({
      marketAddress: opts.market.address,
      direction: opts.direction,
      factDate,
      summary,
      links: opts.links,
      fileDigests: opts.files?.map((f) => f.sha256 ?? `${f.name}:${f.sizeBytes}`),
    }),
  };
}

export async function runEvidenceMiner(
  config: MinerConfig,
  deps: RunMinerDeps = {},
): Promise<MinerRunReport> {
  const startedAt = new Date(deps.nowMs ?? Date.now()).toISOString();
  const nowMs = deps.nowMs ?? Date.now();
  const fetchFn = deps.fetchFn ?? fetch;
  const stateStore = deps.stateStore ?? (await MinerStateStore.load(config.stateFile));

  const hasCuratedPayload = Boolean(
    config.attachmentFilePaths?.length ||
      config.manualNote ||
      config.manualNoteFile ||
      config.manualLinks?.length,
  );
  if (hasCuratedPayload && !config.filterMarketAddress) {
    throw new Error(
      "--files, --note, --note-file, and --link/--links require an explicit --market <0xAddress> target.",
    );
  }

  const loadedAttachments =
    config.attachmentFilePaths && config.attachmentFilePaths.length > 0
      ? await loadAttachmentFiles(config.attachmentFilePaths)
      : undefined;
  const resolvedManualNote = config.manualNoteFile
    ? (await readFile(config.manualNoteFile, "utf8")).trim()
    : config.manualNote?.trim();

  const markets = await fetchCompetitionMarkets({
    siteUrl: config.competitionSiteUrl,
    fixturePath: config.fixturePath,
    fetchFn,
    timeoutMs: config.httpTimeoutMs,
  });

  const discoveryOpts = buildDiscoveryOptionsFromConfig(config, matchAdaptersForMarket, stateStore);
  discoveryOpts.nowMs = nowMs;
  const rankedMarkets = rankMarkets(markets, discoveryOpts);

  const report: MinerRunReport = {
    mode: config.mode === "live" ? "live" : "dry-run",
    startedAt,
    finishedAt: startedAt,
    totalMarketsFetched: markets.length,
    eligibleMarketsCount: rankedMarkets.length,
    evaluatedCount: 0,
    submittedCount: 0,
    wouldSubmitCount: 0,
    qualification: stateStore.getQualificationProgress(),
    evaluations: [],
  };

  let client: EvidenceClient | undefined;
  let effectivePerMarketCap = config.maxSubmissionsPerMarket;
  let remainingHourlySubmits = config.maxSubmissionsPerRun;

  if (config.mode === "live") {
    client = deps.client ?? createDelphiEvidenceClient(config, deps.fetchFn);

    // 1. Check account limits & standing circuit-breakers
    const { data: rawLimits } = await client.getLimits();
    const limits = rawLimits as ExtendedEvidenceLimits;
    effectivePerMarketCap = Math.min(config.maxSubmissionsPerMarket, limits.submissionsPerMarket);
    remainingHourlySubmits = Math.min(config.maxSubmissionsPerRun, limits.submitsLeftThisHour);

    report.limitsSnapshot = {
      submitsLeftThisHour: limits.submitsLeftThisHour,
      submissionsPerMarket: limits.submissionsPerMarket,
      dailyCapLeftUsdc: baseUnitsToUsdc(limits.dailyCapLeft),
      standingTier: limits.standing?.tier,
      strikesInWindow: limits.standing?.strikes?.inWindow,
    };

    if (limits.standing?.tier === "blocked") {
      report.finishedAt = new Date().toISOString();
      throw new Error("Account standing is 'blocked'; refusing to submit.");
    }
    if (
      limits.standing?.strikes &&
      limits.standing.strikes.inWindow >= Math.max(1, limits.standing.strikes.blockAt - 1)
    ) {
      report.finishedAt = new Date().toISOString();
      throw new Error(
        `Strike safety circuit-breaker triggered: ${limits.standing.strikes.inWindow}/${limits.standing.strikes.blockAt} strikes in rolling window.`,
      );
    }
    if (limits.submitsLeftThisHour <= 0) {
      report.finishedAt = new Date().toISOString();
      return report;
    }

    // 2. Verify / explicitly accept evidence terms
    const { data: terms } = await client.getTerms();
    if (terms.acceptedAt === null) {
      if (config.acceptTerms !== terms.version) {
        report.termsRequired = { version: terms.version, url: terms.url };
        report.finishedAt = new Date().toISOString();
        return report;
      }
      await client.acceptTerms(terms.version);
    }
  }

  // Evaluate top-ranked markets (prioritizing those with specialized real-time adapters first)
  const prioritizedMarkets = [
    ...rankedMarkets.filter((r) => r.matchedAdapters.some((a) => a !== "primary-datasource")),
    ...rankedMarkets.filter((r) => !r.matchedAdapters.some((a) => a !== "primary-datasource")),
  ];
  const scanBudget = Math.min(prioritizedMarkets.length, Math.max(config.maxSubmissionsPerRun * 4, 15));
  let acceptedThisRun = 0;

  for (let i = 0; i < scanBudget && acceptedThisRun < remainingHourlySubmits; i++) {
    const ranked = prioritizedMarkets[i]!;
    report.evaluatedCount += 1;

    let candidate: EvidenceCandidate | null;
    if (resolvedManualNote !== undefined || config.manualLinks?.length) {
      candidate = buildCuratedCandidate({
        market: ranked.market,
        note: resolvedManualNote ?? "",
        links: config.manualLinks ?? [],
        files: loadedAttachments,
        direction: config.manualDirection ?? "NEUTRAL",
        nowMs,
      });
    } else {
      const mined = deps.mineFn
        ? await deps.mineFn(ranked.market)
        : await mineEvidenceForMarket(ranked.market, {
            fetchFn: deps.fetchFn,
            timeoutMs: config.httpTimeoutMs,
            nowMs,
          });
      if (mined && loadedAttachments && loadedAttachments.length > 0) {
        const noteSlot = mined.note.trim().length > 0 ? 1 : 0;
        const maxLinksAllowed = Math.max(
          0,
          MAX_SUBMISSION_ITEMS - noteSlot - loadedAttachments.length,
        );
        const trimmedLinks = mined.links.slice(0, maxLinksAllowed);
        candidate = {
          ...mined,
          links: trimmedLinks,
          files: loadedAttachments,
          factFingerprint: computeFactFingerprint({
            marketAddress: mined.marketAddress,
            direction: mined.direction,
            factDate: mined.factDate,
            summary: mined.summary,
            links: trimmedLinks,
            fileDigests: loadedAttachments.map((f) => f.sha256 ?? `${f.name}:${f.sizeBytes}`),
          }),
        };
      } else {
        candidate = mined;
      }
    }

    if (!candidate) {
      report.evaluations.push({
        ranked,
        candidate: null,
        action: "skipped_no_evidence",
        detail: `No fresh verifiable primary-source evidence produced (matched adapters: ${ranked.matchedAdapters.join(", ") || "none"}).`,
      });
      continue;
    }

    // Hard local state check: opposing direction block + duplicate fact block + per-market cap
    const guard = stateStore.checkSubmissionAllowed(candidate, effectivePerMarketCap);
    if (!guard.allowed) {
      report.evaluations.push({
        ranked,
        candidate,
        action: "blocked_conflict_or_dedupe",
        detail: guard.reason ?? `Blocked by state guard (${guard.code}).`,
      });
      continue;
    }

    // Payload & verifiable HTTPS URL check
    const verification = await verifyCandidate(candidate, {
      verifyUrlsLive: config.verifyUrlsLive,
      fetchFn,
      timeoutMs: config.httpTimeoutMs,
    });
    if (!verification.passed) {
      report.evaluations.push({
        ranked,
        candidate,
        verification,
        action: "skipped_verification_failed",
        detail: verification.errors.join("; "),
      });
      continue;
    }

    // Quality & information-gain scoring gate
    const score = scoreEvidenceCandidate(candidate, ranked.market, {
      nowMs,
      minThreshold: config.minQualityScore,
    });
    if (!score.passedThreshold) {
      report.evaluations.push({
        ranked,
        candidate,
        verification,
        score,
        action: "skipped_below_quality_threshold",
        detail: `Quality score ${score.total.toFixed(3)} < threshold ${score.threshold.toFixed(3)} (${score.reasons.join(", ")}).`,
      });
      continue;
    }

    const idempotencyKey = buildIdempotencyKey(candidate.marketAddress, candidate.factFingerprint);

    if (config.mode !== "live") {
      report.wouldSubmitCount += 1;
      acceptedThisRun += 1;
      report.evaluations.push({
        ranked,
        candidate,
        verification,
        score,
        idempotencyKey,
        action: "would_submit_dry_run",
        detail: `READY (${candidate.adapter}, dir=${candidate.direction}, score=${score.total.toFixed(3)}, pot=$${ranked.judgementPotRemainingUsdc.toFixed(2)}).`,
      });
      continue;
    }

    // Live submission pre-flight: remote entry-state + remote account dedupe
    try {
      const { data: rawEntry } = await client!.getEntryState(candidate.marketAddress);
      const entry = rawEntry as ExtendedEntryState;
      const remotePotUsdc = baseUnitsToUsdc(entry.judgementPotRemainingBaseUnits);

      if (!entry.canSubmit || entry.remainingOnMarket <= 0) {
        report.evaluations.push({
          ranked,
          candidate,
          verification,
          score,
          action: "skipped_remote_entry_state",
          detail: `Remote entry-state denied: canSubmit=${entry.canSubmit}, remaining=${entry.remainingOnMarket}, reason=${entry.reason ?? "unknown"}.`,
        });
        continue;
      }

      if (remotePotUsdc < config.minJudgementPotUsdc) {
        report.evaluations.push({
          ranked,
          candidate,
          verification,
          score,
          action: "skipped_remote_entry_state",
          detail: `Remote judgement pot $${remotePotUsdc.toFixed(2)} below min $${config.minJudgementPotUsdc.toFixed(2)}.`,
        });
        continue;
      }

      // Check existing account submissions on this market to avoid cross-agent duplicates
      const { data: remoteList } = await client!.listSubmissions({
        market: candidate.marketAddress,
        limit: 20,
      });
      if (summarizeRemoteNoteOverlap(candidate, remoteList.items)) {
        report.evaluations.push({
          ranked,
          candidate,
          verification,
          score,
          action: "skipped_remote_duplicate",
          detail: "Matching fact or source already exists in remote account submissions for this market.",
        });
        continue;
      }

      const { data: submitted } = await client!.submitEvidence({
        marketAddress: candidate.marketAddress,
        ...(candidate.note ? { note: candidate.note } : {}),
        ...(candidate.links.length > 0 ? { links: candidate.links } : {}),
        ...(candidate.files && candidate.files.length > 0
          ? { files: candidate.files.map((f) => f.blob) }
          : {}),
        idempotencyKey,
      });

      let finalResult = submitted;
      if (config.waitForJudgement && submitted.status !== "rejected") {
        try {
          finalResult = (await client!.waitForSubmission(submitted.id)).data;
        } catch {
          // Live judging can take up to judgingEstimateSeconds (~300s); preserve queued record instead of aborting batch.
          finalResult = submitted;
        }
      }

      const marketLine = finalResult.markets[0] as ExtendedSubmissionMarket | undefined;
      const rawFinal = finalResult as Submission & { code?: string | null };
      const recordedFiles =
        finalResult.files && finalResult.files.length > 0
          ? finalResult.files
          : candidate.files?.map((f) => ({
              name: f.name,
              contentType: f.contentType,
              sizeBytes: f.sizeBytes,
            }));
      const audit: SubmissionAuditRecord = {
        id: finalResult.id,
        idempotencyKey,
        marketAddress: candidate.marketAddress.toLowerCase(),
        marketQuestion: candidate.marketQuestion,
        adapter: candidate.adapter,
        direction: candidate.direction,
        factFingerprint: candidate.factFingerprint,
        links: candidate.links,
        ...(recordedFiles && recordedFiles.length > 0 ? { files: recordedFiles } : {}),
        notePreview: candidate.note.slice(0, 220),
        qualityScore: score.total,
        mode: "live",
        status: finalResult.status,
        verdict: marketLine?.verdict ?? null,
        verdictReason: marketLine?.reason ?? null,
        code: rawFinal.code ?? null,
        zeroPayReason: marketLine?.zeroPayReason ?? null,
        refunded: marketLine?.refunded ?? false,
        bountyState: marketLine?.bounty?.state ?? null,
        bountyAmountBaseUnits: marketLine?.bounty?.amount ?? null,
        settlementUpToBaseUnits: marketLine?.settlementUpTo ?? null,
        submittedAt: finalResult.createdAt || new Date().toISOString(),
      };

      // Persist directional lock unless refunded duplicate
      const shouldLock = !(finalResult.status === "rejected" && marketLine?.refunded === true);
      stateStore.recordSubmission(audit, shouldLock);
      await stateStore.save();

      report.submittedCount += 1;
      acceptedThisRun += 1;
      report.evaluations.push({
        ranked,
        candidate,
        verification,
        score,
        idempotencyKey,
        submission: finalResult,
        action: "submitted_live",
        detail: `Submitted ${finalResult.id} (status=${finalResult.status}, dir=${candidate.direction}, score=${score.total.toFixed(3)}).`,
      });
      if (config.submitDelayMs > 0 && acceptedThisRun < remainingHourlySubmits) {
        await new Promise((r) => setTimeout(r, config.submitDelayMs));
      }
    } catch (err) {
      if (err instanceof TermsNotAcceptedError) {
        report.termsRequired = err.terms;
        report.evaluations.push({
          ranked,
          candidate,
          verification,
          score,
          action: "error_api",
          detail: `Terms not accepted: read ${err.terms.url} and set ACCEPT_TERMS=${err.terms.version}.`,
        });
        break;
      }
      if (err instanceof EvidenceApiError) {
        report.evaluations.push({
          ranked,
          candidate,
          verification,
          score,
          action: "error_api",
          detail: `EvidenceApiError ${err.status} (${err.code}${err.limit ? `/${err.limit}` : ""}): ${err.message} [req=${err.requestId ?? "n/a"}]`,
        });
        if (err.code === "rate_limited" || err.code === "unauthorized" || err.code === "forbidden") {
          break;
        }
        continue;
      }
      throw err;
    }
  }

  report.qualification = stateStore.getQualificationProgress();
  report.finishedAt = new Date().toISOString();
  return report;
}
