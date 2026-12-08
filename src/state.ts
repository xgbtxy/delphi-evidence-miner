import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  EvidenceCandidate,
  EvidenceDirection,
  MarketStateRecord,
  MinerStateFile,
  QualificationProgress,
  SubmissionAuditRecord,
} from "./types.js";
import { baseUnitsToUsdc } from "./discovery.js";

export const MIN_QUALIFYING_MARKETS = 3;
export const MIN_QUALIFYING_JUDGED = 10;

export interface GuardDecision {
  allowed: boolean;
  code?:
    | "CONFLICTING_DIRECTION"
    | "DUPLICATE_FACT"
    | "DUPLICATE_PRIMARY_SOURCE"
    | "MARKET_CAP_REACHED";
  reason?: string;
}

export function computeFactFingerprint(parts: {
  marketAddress: string;
  direction: EvidenceDirection;
  factDate: string;
  summary: string;
  links: string[];
}): string {
  const normalized = JSON.stringify({
    m: parts.marketAddress.toLowerCase(),
    d: parts.direction,
    dt: parts.factDate,
    s: parts.summary.trim().toLowerCase().replace(/\s+/g, " "),
    l: [...parts.links].map((u) => u.trim().toLowerCase()).sort(),
  });
  return createHash("sha256").update(normalized).digest("hex");
}

/**
 * Deterministic UUID-v4-shaped Idempotency-Key derived from `(marketAddress, factFingerprint)`
 * so retrying the same evidence after a network timeout cannot duplicate a submission.
 */
export function buildIdempotencyKey(marketAddress: string, factFingerprint: string): string {
  const hex = createHash("sha256")
    .update(`${marketAddress.toLowerCase()}:${factFingerprint}`)
    .digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `a${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

function emptyState(): MinerStateFile {
  return {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    markets: {},
    history: [],
  };
}

export class MinerStateStore {
  private state: MinerStateFile;
  private readonly filePath: string;

  constructor(filePath: string, initial?: MinerStateFile) {
    this.filePath = filePath;
    this.state = initial ?? emptyState();
  }

  static async load(filePath: string): Promise<MinerStateStore> {
    try {
      const raw = await readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as MinerStateFile;
      if (parsed && parsed.schemaVersion === 1 && parsed.markets && Array.isArray(parsed.history)) {
        return new MinerStateStore(filePath, parsed);
      }
      return new MinerStateStore(filePath, emptyState());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        return new MinerStateStore(filePath, emptyState());
      }
      throw err;
    }
  }

  async save(): Promise<void> {
    this.state.updatedAt = new Date().toISOString();
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmpPath, JSON.stringify(this.state, null, 2) + "\n", "utf8");
    await rename(tmpPath, this.filePath);
  }

  getMarket(marketAddress: string): MarketStateRecord | undefined {
    return this.state.markets[marketAddress.toLowerCase()];
  }

  getHistory(): readonly SubmissionAuditRecord[] {
    return this.state.history;
  }

  getSnapshot(): MinerStateFile {
    return structuredClone(this.state);
  }

  /**
   * Hard-coded competition compliance guard:
   * 1. FORBIDS opposing directional submissions (YES vs NO) on the same market
   *    (Delphi anti-collusion rule cancels out opposing sides in rankings).
   * 2. FORBIDS duplicate fact fingerprints on the same market (protects rolling duplicate refund cap & yield).
   * 3. FORBIDS exceeding per-market submission cap.
   */
  checkSubmissionAllowed(
    candidate: EvidenceCandidate,
    maxSubmissionsPerMarket = 3,
  ): GuardDecision {
    const key = candidate.marketAddress.toLowerCase();
    const record = this.state.markets[key];
    if (!record) {
      return { allowed: true };
    }

    // Rule 1: Hard block opposing directions on the same market.
    if (
      record.lockedDirection !== null &&
      candidate.direction !== "NEUTRAL" &&
      record.lockedDirection !== candidate.direction
    ) {
      return {
        allowed: false,
        code: "CONFLICTING_DIRECTION",
        reason:
          `Hard-blocked opposing evidence on ${candidate.marketAddress}: market is locked to ` +
          `${record.lockedDirection}, refusing ${candidate.direction} (competition rule cancels opposing sides).`,
      };
    }

    // Rule 2: Hard block duplicate fact fingerprint.
    if (record.seenFingerprints.includes(candidate.factFingerprint)) {
      return {
        allowed: false,
        code: "DUPLICATE_FACT",
        reason: `Duplicate evidence fingerprint ${candidate.factFingerprint.slice(0, 12)} already submitted on ${candidate.marketAddress}.`,
      };
    }

    // Rule 3: Hard block per-market cap exhaustion.
    if (record.submissionCount >= maxSubmissionsPerMarket) {
      return {
        allowed: false,
        code: "MARKET_CAP_REACHED",
        reason: `Local market submission cap reached (${record.submissionCount}/${maxSubmissionsPerMarket}) on ${candidate.marketAddress}.`,
      };
    }

    return { allowed: true };
  }

  /**
   * Records a live submission (and locks directional polarity if YES or NO).
   * Dry-run simulations should NOT lock live market slots unless explicitly requested.
   */
  recordSubmission(record: SubmissionAuditRecord, persistLock = true): void {
    this.state.history.push(record);
    if (!persistLock) return;

    const key = record.marketAddress.toLowerCase();
    const existing = this.state.markets[key];
    const nextLocked: "YES" | "NO" | null =
      existing?.lockedDirection ?? (record.direction === "NEUTRAL" ? null : record.direction);

    if (!existing) {
      this.state.markets[key] = {
        marketAddress: key,
        marketQuestion: record.marketQuestion,
        lockedDirection: nextLocked,
        submissionCount: 1,
        seenFingerprints: [record.factFingerprint],
        seenUrls: [...record.links],
        lastSubmittedAt: record.submittedAt,
      };
    } else {
      existing.lockedDirection = nextLocked;
      existing.submissionCount += 1;
      if (!existing.seenFingerprints.includes(record.factFingerprint)) {
        existing.seenFingerprints.push(record.factFingerprint);
      }
      for (const link of record.links) {
        if (!existing.seenUrls.includes(link)) {
          existing.seenUrls.push(link);
        }
      }
      existing.lastSubmittedAt = record.submittedAt;
    }
  }

  /**
   * Synchronizes remote account submissions (from `EvidenceClient.listSubmissions`) into local state
   * so multiple agents/runs on the same account never re-submit identical content or exceed caps.
   */
  syncRemoteSubmission(opts: {
    marketAddress: string;
    marketQuestion?: string;
    links: string[];
    note: string | null;
    inferredDirection?: EvidenceDirection;
    submittedAt: string;
  }): void {
    const key = opts.marketAddress.toLowerCase();
    const existing = this.state.markets[key];
    const fp = createHash("sha256")
      .update(`${key}:${(opts.note ?? "").trim().toLowerCase()}:${opts.links.join(",")}`)
      .digest("hex");

    if (!existing) {
      this.state.markets[key] = {
        marketAddress: key,
        marketQuestion: opts.marketQuestion ?? key,
        lockedDirection:
          opts.inferredDirection && opts.inferredDirection !== "NEUTRAL"
            ? opts.inferredDirection
            : null,
        submissionCount: 1,
        seenFingerprints: [fp],
        seenUrls: [...opts.links],
        lastSubmittedAt: opts.submittedAt,
      };
      return;
    }

    if (!existing.seenFingerprints.includes(fp)) {
      existing.seenFingerprints.push(fp);
      existing.submissionCount += 1;
    }
    for (const u of opts.links) {
      if (!existing.seenUrls.includes(u)) {
        existing.seenUrls.push(u);
      }
    }
    if (!existing.lockedDirection && opts.inferredDirection && opts.inferredDirection !== "NEUTRAL") {
      existing.lockedDirection = opts.inferredDirection;
    }
  }

  /**
   * Reconciles live statuses, verdicts, bounties, and refunded duplicate slots from
   * `GET /v1/submissions` into local audit history (updating existing records and
   * backfilling any remote submissions missing from local state).
   */
  reconcileRemoteSubmissions(
    remoteItems: Array<{
      id: string;
      createdAt?: string;
      agentId?: string | null;
      note?: string | null;
      links?: string[];
      status: string;
      code?: string | null;
      markets?: Array<{
        marketAddress?: string;
        status?: string;
        verdict?: string | null;
        refunded?: boolean;
        zeroPayReason?: string | null;
        bounty?: { amount?: string; state?: string } | null;
        settlementUpTo?: string | null;
      }>;
    }>,
  ): number {
    let updated = 0;
    const byId = new Map(remoteItems.map((item) => [item.id, item]));
    const existingIds = new Set(this.state.history.map((h) => h.id));

    for (const rec of this.state.history) {
      const remote = byId.get(rec.id);
      if (!remote) continue;
      const ml =
        remote.markets?.find(
          (m) => m.marketAddress?.toLowerCase() === rec.marketAddress.toLowerCase(),
        ) ?? remote.markets?.[0];
      const nextStatus = remote.status;
      const nextVerdict = ml?.verdict ?? rec.verdict ?? null;
      const nextCode = remote.code ?? rec.code ?? null;
      const nextZeroPay = ml?.zeroPayReason ?? rec.zeroPayReason ?? null;
      const nextRefunded = ml?.refunded ?? rec.refunded ?? false;
      const nextBounty = ml?.bounty?.amount ?? rec.bountyAmountBaseUnits ?? null;
      const nextSettlement = ml?.settlementUpTo ?? rec.settlementUpToBaseUnits ?? null;

      if (
        rec.status !== nextStatus ||
        rec.verdict !== nextVerdict ||
        rec.code !== nextCode ||
        rec.zeroPayReason !== nextZeroPay ||
        Boolean(rec.refunded) !== Boolean(nextRefunded) ||
        rec.bountyAmountBaseUnits !== nextBounty ||
        rec.settlementUpToBaseUnits !== nextSettlement
      ) {
        rec.status = nextStatus;
        rec.verdict = nextVerdict;
        rec.code = nextCode;
        rec.zeroPayReason = nextZeroPay;
        rec.refunded = nextRefunded;
        rec.bountyAmountBaseUnits = nextBounty;
        rec.settlementUpToBaseUnits = nextSettlement;
        updated += 1;
      }
    }

    for (const remote of remoteItems) {
      if (existingIds.has(remote.id)) continue;
      const ml = remote.markets?.[0];
      const marketAddress = (ml?.marketAddress ?? "").toLowerCase();
      if (!marketAddress) continue;
      const note = remote.note ?? "";
      const links = Array.isArray(remote.links) ? [...remote.links] : [];
      const submittedAt = remote.createdAt ?? new Date().toISOString();
      const fp = createHash("sha256")
        .update(`${marketAddress}:${note.trim().toLowerCase()}:${links.join(",")}`)
        .digest("hex");

      this.state.history.push({
        id: remote.id,
        idempotencyKey: buildIdempotencyKey(marketAddress, fp),
        marketAddress,
        marketQuestion: this.state.markets[marketAddress]?.marketQuestion ?? marketAddress,
        adapter: remote.agentId || "remote-sync",
        direction: "NEUTRAL",
        factFingerprint: fp,
        links,
        notePreview: note.slice(0, 220),
        qualityScore: 0,
        mode: "live",
        status: remote.status,
        verdict: ml?.verdict ?? null,
        code: remote.code ?? null,
        zeroPayReason: ml?.zeroPayReason ?? null,
        refunded: ml?.refunded ?? false,
        bountyAmountBaseUnits: ml?.bounty?.amount ?? null,
        settlementUpToBaseUnits: ml?.settlementUpTo ?? null,
        submittedAt,
      });
      this.syncRemoteSubmission({
        marketAddress,
        links,
        note: remote.note ?? null,
        submittedAt,
      });
      existingIds.add(remote.id);
      updated += 1;
    }

    return updated;
  }

  getQualificationProgress(): QualificationProgress {
    const liveRecords = this.state.history.filter((h) => h.mode === "live");
    const distinctSet = new Set(liveRecords.map((h) => h.marketAddress.toLowerCase()));
    const judged = liveRecords.filter((h) => h.status === "judged");
    let bountyBaseUnits = 0n;
    for (const rec of liveRecords) {
      if (rec.bountyAmountBaseUnits && /^\d+$/.test(rec.bountyAmountBaseUnits)) {
        bountyBaseUnits += BigInt(rec.bountyAmountBaseUnits);
      }
    }
    const distinctMarkets = distinctSet.size;
    const judgedSubmissions = judged.length;
    return {
      distinctMarkets,
      minDistinctMarkets: MIN_QUALIFYING_MARKETS,
      totalLiveSubmissions: liveRecords.length,
      judgedSubmissions,
      minJudgedSubmissions: MIN_QUALIFYING_JUDGED,
      qualified: distinctMarkets >= MIN_QUALIFYING_MARKETS && judgedSubmissions >= MIN_QUALIFYING_JUDGED,
      totalBountyUsdc: baseUnitsToUsdc(bountyBaseUnits.toString()),
    };
  }
}
