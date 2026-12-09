import type {
  EntryState,
  EvidenceLimits,
  SubmissionMarket,
} from "@gensyn-ai/gensyn-delphi-sdk";

export type EvidenceDirection = "YES" | "NO" | "NEUTRAL";

export type SourceAuthorityTier =
  | "primary_official"
  | "primary_api"
  | "secondary_verified"
  | "cross_market_context";

/**
 * Full shape of an entry in `https://competition.delphi.fyi/markets.json`.
 * Superset of the minimal `MarketCard` shown in the SDK starter example.
 */
export interface CompetitionMarket {
  address: string;
  question: string;
  delphiUrl?: string;
  category: string;
  categoryLabel?: string;
  marketTier?: string;
  wave?: number;
  status: string;
  odds: {
    yes: number;
    no: number;
  };
  closesAt?: string;
  evidenceCutoffAt: string;
  pots?: {
    judgement: string;
    settlement: string;
  };
  evidenceOpen?: boolean;
  potsRemaining?: {
    judgement: string;
    settlement: string;
  };
  listedAt?: string;
  resolutionCriteria?: string;
  dataSources: string[];
  settled?: boolean;
}

export interface RankedMarket {
  market: CompetitionMarket;
  evScore: number;
  judgementPotRemainingUsdc: number;
  settlementPotRemainingUsdc: number;
  hoursToCutoff: number;
  uncertaintyLeverage: number;
  matchedAdapters: string[];
  alreadySubmittedCount: number;
}

export interface QuantDataPoint {
  label: string;
  value: string | number;
  unit?: string;
  threshold?: string | number;
  observedAt: string;
  sourceUrl: string;
  /**
   * True when the value is computed locally (delta, margin, aggregate) and therefore does not
   * appear verbatim in the linked source. Non-derived numeric values must be literally present in
   * the judge-visible window of a linked source (anti `manipulation/unsupported_data` guard).
   */
  derived?: boolean;
}

export interface EvidenceFileAttachment {
  name: string;
  contentType: string;
  sizeBytes: number;
  sourcePath?: string;
  blob: Blob;
  pdfPageCount?: number;
  sha256?: string;
  textPreview?: string;
}

export interface FileCheckResult {
  name: string;
  contentType: string;
  sizeBytes: number;
  valid: boolean;
  pdfPageCount?: number;
  reason?: string;
}

export interface EvidenceCandidate {
  marketAddress: string;
  marketQuestion: string;
  adapter: string;
  direction: EvidenceDirection;
  observedAt: string;
  factDate: string;
  summary: string;
  note: string;
  links: string[];
  files?: EvidenceFileAttachment[];
  dataPoints: QuantDataPoint[];
  sourceAuthority: SourceAuthorityTier;
  /** Internal confidence in the directional / factual signal (0..1). */
  confidence: number;
  /** Optional estimated probability implied by primary data (0..1) for scoring edge. */
  impliedYesProbability?: number;
  /** Optional cross-market calibration note (never submitted as standalone evidence). */
  dislocationNote?: string;
  /** Deterministic SHA-256 fingerprint for deduplication and Idempotency-Key generation. */
  factFingerprint: string;
}

export interface UrlCheckResult {
  url: string;
  valid: boolean;
  reachable?: boolean;
  statusCode?: number;
  contentType?: string;
  reason?: string;
}

export interface VerificationResult {
  passed: boolean;
  errors: string[];
  warnings: string[];
  itemCount: number;
  noteLength: number;
  urlChecks: UrlCheckResult[];
  fileChecks?: FileCheckResult[];
}

export interface QualityScoreBreakdown {
  total: number;
  authorityScore: number;
  quantitativeScore: number;
  recencyScore: number;
  uncertaintyScore: number;
  edgeScore: number;
  specificityScore: number;
  passedThreshold: boolean;
  threshold: number;
  reasons: string[];
}

export type StandingTier =
  | "blocked"
  | "restricted"
  | "standard"
  | "trusted"
  | "expert"
  | "oracle";

export type RestrictedReason =
  | "low_yield"
  | "negative_reputation"
  | "thresholds_changed";

/**
 * Standing telemetry returned by `GET /v1/limits` and `GET /v1/markets/{market}/entry-state`
 * per live `https://delphi.fyi/v1/openapi.json` (not yet typed in SDK v2.6.2).
 */
export interface StandingInfo {
  tier: StandingTier;
  submissionsPerMarket: number;
  restrictedReasons: RestrictedReason[];
  yield: {
    judgedPairs: number;
    windowPairs: number;
    minPairs: number;
    value: number;
    floor: number;
  };
  reputation: {
    settledPairs: number;
    minSettled: number;
    value: number;
    floor: number;
  };
  strikes: {
    inWindow: number;
    windowSeconds: number;
    blockAt: number;
  };
}

export interface ExtendedEvidenceLimits extends EvidenceLimits {
  duplicateRefundsLeft?: number;
  duplicateRefundsResetAt?: string | null;
  standing?: StandingInfo;
}

export interface ExtendedEntryState extends EntryState {
  standing?: StandingInfo;
}

export interface ExtendedSubmissionMarket extends SubmissionMarket {
  refunded?: boolean;
  manipulationCategory?: "instructions" | "unsupported_data" | "not_yet_happened" | "hidden_text" | string;
  bounty:
    | {
        amount: string;
        state: "held" | "paid" | "voided" | "none";
        voidReason?: "near_duplicate" | "later_information" | "admin";
      }
    | null;
}

export interface SubmissionAuditRecord {
  id: string;
  idempotencyKey: string;
  marketAddress: string;
  marketQuestion: string;
  adapter: string;
  direction: EvidenceDirection;
  factFingerprint: string;
  links: string[];
  files?: { name: string | null; contentType: string; sizeBytes: number }[];
  notePreview: string;
  qualityScore: number;
  mode: "dry-run" | "live";
  status: string;
  verdict?: string | null;
  verdictReason?: string | null;
  /** Only on a `manipulation` verdict: instructions | unsupported_data | not_yet_happened | hidden_text. */
  manipulationCategory?: string | null;
  code?: string | null;
  zeroPayReason?: string | null;
  refunded?: boolean;
  bountyState?: string | null;
  bountyAmountBaseUnits?: string | null;
  settlementUpToBaseUnits?: string | null;
  submittedAt: string;
}

export interface VerdictSummary {
  accepted: number;
  paidAccepted: number;
  belowMinimumZeroPay: number;
  duplicate: number;
  duplicateRefunded: number;
  unverifiable: number;
  manipulation: number;
  pending: number;
}

export interface MarketStateRecord {
  marketAddress: string;
  marketQuestion: string;
  lockedDirection: "YES" | "NO" | null;
  submissionCount: number;
  seenFingerprints: string[];
  seenUrls: string[];
  lastSubmittedAt: string;
}

export interface MinerStateFile {
  schemaVersion: 1;
  updatedAt: string;
  markets: Record<string, MarketStateRecord>;
  history: SubmissionAuditRecord[];
}

export interface QualificationProgress {
  distinctMarkets: number;
  minDistinctMarkets: number;
  totalLiveSubmissions: number;
  judgedSubmissions: number;
  minJudgedSubmissions: number;
  qualified: boolean;
  totalBountyUsdc: number;
}

export interface RadarOptions {
  nowMs?: number;
  minJudgementPotUsdc?: number;
  maxSubmissionsPerMarket?: number;
  unsubmittedOnly?: boolean;
  horizonHours?: number;
  filterCategory?: string;
  filterMarketAddress?: string;
}

export interface RadarMarketEntry {
  market: CompetitionMarket;
  listedAt: string | null;
  listedAgeHours: number | null;
  isFreshUnder1h: boolean;
  isFreshUnder6h: boolean;
  judgementPotInitialUsdc: number;
  judgementPotRemainingUsdc: number;
  settlementPotRemainingUsdc: number;
  potRetentionRatio: number;
  hoursToCutoff: number;
  cutoffUtc: string;
  cutoffCst: string;
  uncertaintyLeverage: number;
  alreadySubmittedCount: number;
  remainingSlots: number;
  lockedDirection: "YES" | "NO" | null;
  matchedAdapters: string[];
}

export interface RadarCatalystEntry {
  triggerKind: "scheduled_catalyst" | "evidence_cutoff";
  triggerAtIso: string;
  triggerUtc: string;
  triggerCst: string;
  hoursUntilTrigger: number;
  entry: RadarMarketEntry;
}

export interface RadarReport {
  generatedAt: string;
  generatedUtc: string;
  generatedCst: string;
  totalMarketsFetched: number;
  openActionableCount: number;
  freshUnder1hCount: number;
  freshUnder6hCount: number;
  highPot15PlusUnsubmittedCount: number;
  horizonHours: number;
  freshListings: RadarMarketEntry[];
  highPotUnsubmitted: RadarMarketEntry[];
  upcomingCatalysts: RadarCatalystEntry[];
}

export interface MinerConfig {
  mode: "dry-run" | "live" | "markets" | "radar" | "status" | "sync";
  apiUrl: string;
  competitionSiteUrl: string;
  apiKey?: string;
  walletAddress?: string;
  acceptTerms?: string;
  agentId: string;
  agentHarness: string;
  agentModel: string;
  stateFile: string;
  minQualityScore: number;
  maxSubmissionsPerRun: number;
  maxSubmissionsPerMarket: number;
  oddsMin: number;
  oddsMax: number;
  minJudgementPotUsdc: number;
  minCutoffBufferMinutes: number;
  maxMarketAgeHours?: number;
  waitForJudgement: boolean;
  verifyUrlsLive: boolean;
  /**
   * Minimum |impliedYes - marketYes| an auto-mined (non-curated) candidate must show before it is
   * submitted. Status-quo telemetry the forecaster already priced earns `below_minimum`.
   */
  minEdge: number;
  /** Allow the generic `primary-datasource` fallback to submit live (default false: zero-information). */
  allowGenericFallback: boolean;
  /** Judge-visible character window used by the source-grounding guard. */
  judgeVisibleChars: number;
  submitDelayMs: number;
  httpTimeoutMs: number;
  filterMarketAddress?: string;
  filterCategory?: string;
  fixturePath?: string;
  attachmentFilePaths?: string[];
  manualNote?: string;
  manualNoteFile?: string;
  manualLinks?: string[];
  manualDirection?: EvidenceDirection;
  radarUnsubmittedOnly?: boolean;
  radarHorizonHours?: number;
  jsonOutput: boolean;
}
