import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildIdempotencyKey,
  computeFactFingerprint,
  MinerStateStore,
} from "../src/state.js";
import type { EvidenceCandidate, EvidenceDirection } from "../src/types.js";

function mkCandidate(
  marketAddress: string,
  direction: EvidenceDirection,
  summary: string,
): EvidenceCandidate {
  const links = ["https://api.water.noaa.gov/nwps/v1/gauges/EADM7/stageflow"];
  return {
    marketAddress,
    marketQuestion: "Sample river market",
    adapter: "noaa-hydrology",
    direction,
    observedAt: "2026-12-07T03:00:00Z",
    factDate: "2026-12-07",
    summary,
    note: `As of 2026-12-07: ${summary}`,
    links,
    dataPoints: [],
    sourceAuthority: "primary_official",
    confidence: 0.85,
    factFingerprint: computeFactFingerprint({
      marketAddress,
      direction,
      factDate: "2026-12-07",
      summary,
      links,
    }),
  };
}

describe("MinerStateStore conflict & dedupe guard", () => {
  const MARKET_A = "0xe438f9d45b47f15bfabc3c845208312d4d1f3c8b";

  it("HARD-BLOCKS opposing directional evidence (YES -> NO and NO -> YES) on the same market", () => {
    const store = new MinerStateStore("mem.json");
    const yesCand = mkCandidate(MARKET_A, "YES", "Observed stage 5.1 ft exceeds 4.2 ft.");
    const noCand = mkCandidate(MARKET_A, "NO", "Updated forecast shows stage dropping to 3.7 ft.");

    expect(store.checkSubmissionAllowed(yesCand).allowed).toBe(true);
    store.recordSubmission({
      id: "sub-yes-1",
      idempotencyKey: buildIdempotencyKey(MARKET_A, yesCand.factFingerprint),
      marketAddress: MARKET_A,
      marketQuestion: yesCand.marketQuestion,
      adapter: yesCand.adapter,
      direction: "YES",
      factFingerprint: yesCand.factFingerprint,
      links: yesCand.links,
      notePreview: yesCand.note,
      qualityScore: 0.85,
      mode: "live",
      status: "judged",
      submittedAt: "2026-12-07T03:05:00Z",
    });

    const conflict = store.checkSubmissionAllowed(noCand);
    expect(conflict.allowed).toBe(false);
    expect(conflict.code).toBe("CONFLICTING_DIRECTION");
    expect(conflict.reason).toContain("locked to YES");

    // Reverse lock check (NO -> YES)
    const MARKET_B = "0xe5127be6d9168bb0227fd39431182bf56c1c2a14";
    const noB = mkCandidate(MARKET_B, "NO", "Kaub level falling below 75 cm.");
    const yesB = mkCandidate(MARKET_B, "YES", "Kaub level rising above 75 cm.");
    store.recordSubmission({
      id: "sub-no-1",
      idempotencyKey: buildIdempotencyKey(MARKET_B, noB.factFingerprint),
      marketAddress: MARKET_B,
      marketQuestion: noB.marketQuestion,
      adapter: noB.adapter,
      direction: "NO",
      factFingerprint: noB.factFingerprint,
      links: noB.links,
      notePreview: noB.note,
      qualityScore: 0.82,
      mode: "live",
      status: "judged",
      submittedAt: "2026-12-07T03:06:00Z",
    });
    const reverseConflict = store.checkSubmissionAllowed(yesB);
    expect(reverseConflict.allowed).toBe(false);
    expect(reverseConflict.code).toBe("CONFLICTING_DIRECTION");
  });

  it("blocks duplicate fingerprints and enforces per-market cap while allowing new same-direction facts", () => {
    const store = new MinerStateStore("mem.json");
    const c1 = mkCandidate(MARKET_A, "YES", "Fact 1: observed stage 5.0 ft.");
    const c2 = mkCandidate(MARKET_A, "YES", "Fact 2: RFC noon update shows 5.4 ft.");
    const c3 = mkCandidate(MARKET_A, "YES", "Fact 3: upstream tributary rose +1.2 ft.");

    store.recordSubmission({
      id: "s1",
      idempotencyKey: "k1",
      marketAddress: MARKET_A,
      marketQuestion: "Q",
      adapter: "noaa-hydrology",
      direction: "YES",
      factFingerprint: c1.factFingerprint,
      links: c1.links,
      notePreview: c1.note,
      qualityScore: 0.8,
      mode: "live",
      status: "judged",
      submittedAt: "2026-12-07T03:00:00Z",
    });

    // Exact duplicate blocked
    const dup = store.checkSubmissionAllowed(c1, 2);
    expect(dup.allowed).toBe(false);
    expect(dup.code).toBe("DUPLICATE_FACT");

    // Distinct same-direction fact allowed
    expect(store.checkSubmissionAllowed(c2, 2).allowed).toBe(true);
    store.recordSubmission({
      id: "s2",
      idempotencyKey: "k2",
      marketAddress: MARKET_A,
      marketQuestion: "Q",
      adapter: "noaa-hydrology",
      direction: "YES",
      factFingerprint: c2.factFingerprint,
      links: c2.links,
      notePreview: c2.note,
      qualityScore: 0.82,
      mode: "live",
      status: "judged",
      submittedAt: "2026-12-07T04:00:00Z",
    });

    // 3rd submission blocked when cap=2
    const cap = store.checkSubmissionAllowed(c3, 2);
    expect(cap.allowed).toBe(false);
    expect(cap.code).toBe("MARKET_CAP_REACHED");
  });

  it("persists atomically to disk and computes competition qualification progress (>=3 markets, >=10 judged)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "delphi-miner-state-"));
    try {
      const path = join(dir, "state.json");
      const store = await MinerStateStore.load(path);
      const markets = [
        "0x0000000000000000000000000000000000000001",
        "0x0000000000000000000000000000000000000002",
        "0x0000000000000000000000000000000000000003",
      ];
      for (let i = 0; i < 10; i++) {
        const addr = markets[i % 3]!;
        store.recordSubmission({
          id: `live-${i}`,
          idempotencyKey: `ik-${i}`,
          marketAddress: addr,
          marketQuestion: `Market ${i % 3}`,
          adapter: "noaa-hydrology",
          direction: "YES",
          factFingerprint: `fp-${i}`,
          links: ["https://water.noaa.gov/gauges/eadm7"],
          notePreview: `Fact ${i}`,
          qualityScore: 0.8,
          mode: "live",
          status: "judged",
          bountyAmountBaseUnits: "500000", // $0.50
          submittedAt: "2026-12-07T03:00:00Z",
        });
      }
      await store.save();

      const reloaded = await MinerStateStore.load(path);
      const progress = reloaded.getQualificationProgress();
      expect(progress.distinctMarkets).toBe(3);
      expect(progress.judgedSubmissions).toBe(10);
      expect(progress.qualified).toBe(true);
      expect(progress.totalBountyUsdc).toBe(5);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("generates deterministic UUIDv4-formatted Idempotency-Keys", () => {
    const k1 = buildIdempotencyKey(MARKET_A, "abc123");
    const k2 = buildIdempotencyKey(MARKET_A.toUpperCase(), "abc123");
    const k3 = buildIdempotencyKey(MARKET_A, "def456");
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(k1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("reconciles async remote statuses, verdicts, bounties, and rejection codes", () => {
    const store = new MinerStateStore("mem.json");
    store.recordSubmission({
      id: "sub-async-1",
      idempotencyKey: "ik-async-1",
      marketAddress: MARKET_A,
      marketQuestion: "Sample",
      adapter: "noaa-hydrology",
      direction: "YES",
      factFingerprint: "fp-a",
      links: ["https://water.noaa.gov/gauges/eadm7"],
      notePreview: "Fact",
      qualityScore: 0.9,
      mode: "live",
      status: "queued",
      submittedAt: "2026-12-07T07:35:00Z",
    });
    store.recordSubmission({
      id: "sub-async-2",
      idempotencyKey: "ik-async-2",
      marketAddress: MARKET_A,
      marketQuestion: "Sample",
      adapter: "noaa-hydrology",
      direction: "YES",
      factFingerprint: "fp-b",
      links: ["https://water.noaa.gov/gauges/eadm7"],
      notePreview: "Fact 2",
      qualityScore: 0.9,
      mode: "live",
      status: "queued",
      submittedAt: "2026-12-07T07:36:00Z",
    });

    const updated = store.reconcileRemoteSubmissions([
      {
        id: "sub-async-1",
        status: "judged",
        markets: [
          {
            marketAddress: MARKET_A,
            verdict: "accepted",
            bounty: { amount: "1250000", state: "held" },
            settlementUpTo: "5000000",
          },
        ],
      },
      {
        id: "sub-async-2",
        status: "rejected",
        code: "manipulation",
        markets: [],
      },
    ]);

    expect(updated).toBe(2);
    const snap = store.getSnapshot();
    expect(snap.history[0]?.status).toBe("judged");
    expect(snap.history[0]?.verdict).toBe("accepted");
    expect(snap.history[0]?.bountyAmountBaseUnits).toBe("1250000");
    expect(snap.history[1]?.status).toBe("rejected");
    expect(snap.history[1]?.code).toBe("manipulation");
    expect(store.getQualificationProgress().judgedSubmissions).toBe(1);
    expect(store.getQualificationProgress().totalBountyUsdc).toBe(1.25);

    // Backfills remote submissions that originated outside this local store and enriches catalog questions
    const MARKET_B = "0x0000000000000000000000000000000000000099";
    const backfilled = store.reconcileRemoteSubmissions(
      [
        {
          id: "sub-remote-new",
          createdAt: "2026-12-08T01:00:00Z",
          note: "Remote telemetry note",
          links: ["https://api.water.noaa.gov/nwps/v1/gauges/VCKM6/stageflow"],
          status: "judged",
          markets: [
            {
              marketAddress: MARKET_B,
              verdict: "accepted",
              reason: "Reviewed against market question.",
              bounty: { amount: "750000", state: "paid" },
              settlementUpTo: "2000000",
            },
          ],
        },
      ],
      { [MARKET_B]: "Will VCKM6 read >= 11.0 ft?" },
    );
    expect(backfilled).toBe(1);
    expect(store.getMarket(MARKET_B)?.submissionCount).toBe(1);
    expect(store.getMarket(MARKET_B)?.marketQuestion).toBe("Will VCKM6 read >= 11.0 ft?");
    const latestRec = store.getHistory().find((h) => h.id === "sub-remote-new");
    expect(latestRec?.verdictReason).toBe("Reviewed against market question.");
    expect(latestRec?.bountyState).toBe("paid");
    expect(store.getQualificationProgress().judgedSubmissions).toBe(2);
    expect(store.getQualificationProgress().totalBountyUsdc).toBe(2);
    expect(store.getVerdictSummary()).toMatchObject({
      accepted: 2,
      paidAccepted: 2,
      manipulation: 1,
    });
  });
});
