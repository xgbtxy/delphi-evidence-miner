import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, validateAgentHeader } from "../src/config.js";
import { computeFactFingerprint, MinerStateStore } from "../src/state.js";
import { runEvidenceMiner } from "../src/submitter.js";
import type { CompetitionMarket, EvidenceCandidate } from "../src/types.js";

const NOW = Date.parse("2026-12-07T04:00:00Z");
const FIXTURE = resolve("fixtures/sample-markets.json");

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function makeFakeCandidate(market: CompetitionMarket): EvidenceCandidate {
  const links = ["https://api.water.noaa.gov/nwps/v1/gauges/EADM7/stageflow"];
  const summary = `Verified official reading on ${market.address.slice(0, 10)} exceeds threshold.`;
  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "noaa-hydrology",
    direction: "YES",
    observedAt: "2026-12-07T03:00:00Z",
    factDate: "2026-12-07",
    summary,
    note: `As of 2026-12-07 (2026-12-07T03:00:00Z): ${summary} Official telemetry confirms 5.10 ft vs 4.20 ft.`,
    links,
    dataPoints: [
      {
        label: "Observed reading",
        value: 5.1,
        unit: "ft",
        threshold: 4.2,
        observedAt: "2026-12-07T03:00:00Z",
        sourceUrl: links[0]!,
      },
      {
        label: "Forecast reading",
        value: 4.9,
        unit: "ft",
        threshold: 4.2,
        observedAt: "2026-12-07T03:00:00Z",
        sourceUrl: links[0]!,
      },
    ],
    sourceAuthority: "primary_official",
    confidence: 0.88,
    impliedYesProbability: 0.84,
    factFingerprint: computeFactFingerprint({
      marketAddress: market.address,
      direction: "YES",
      factDate: "2026-12-07",
      summary,
      links,
    }),
  };
}

describe("config & SDK submitter end-to-end", () => {
  it("validates agent headers and blocks --live with missing/placeholder API key", () => {
    expect(validateAgentHeader("AGENT_ID", "delphi-evidence-miner")).toBe("delphi-evidence-miner");
    expect(() => validateAgentHeader("AGENT_ID", "x".repeat(65))).toThrow();
    expect(() => validateAgentHeader("AGENT_ID", "bad\nheader")).toThrow();

    expect(() =>
      loadConfig(["--live"], { DELPHI_API_ACCESS_KEY: "your_delphi_mainnet_api_key_here" }, true),
    ).toThrow(/Live mode/);

    const cfg = loadConfig(
      ["--live"],
      { DELPHI_API_KEY: "delphi_live_real_key_123456" },
      true,
    );
    expect(cfg.apiKey).toBe("delphi_live_real_key_123456");
    expect(cfg.mode).toBe("live");
  });

  it("runs complete --dry-run e2e pipeline without an API key and locks zero live state", async () => {
    const dir = await mkdtemp(join(tmpdir(), "delphi-dry-"));
    try {
      const stateFile = join(dir, "state.json");
      const cfg = loadConfig(
        ["--dry-run", "--max-submits", "3", "--no-url-verify", "--fixture", FIXTURE, "--state-file", stateFile],
        {},
        true,
      );

      const report = await runEvidenceMiner(cfg, {
        nowMs: NOW,
        mineFn: async (m) => makeFakeCandidate(m),
      });

      expect(report.mode).toBe("dry-run");
      expect(report.totalMarketsFetched).toBe(6);
      expect(report.wouldSubmitCount).toBe(3);
      expect(report.submittedCount).toBe(0);
      expect(report.evaluations.filter((e) => e.action === "would_submit_dry_run")).toHaveLength(3);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("pauses safely when account has not accepted terms and ACCEPT_TERMS is not set", async () => {
    const cfg = loadConfig(
      ["--live", "--no-url-verify", "--fixture", FIXTURE],
      { DELPHI_API_ACCESS_KEY: "delphi_live_test_key_999" },
      true,
    );

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/limits")) {
        return jsonRes({
          submitsPerHour: 10,
          submissionsPerMarket: 3,
          submitsLeftThisHour: 10,
          hourEndsAt: "2026-12-07T05:00:00Z",
          dailyCapLeft: "50000000",
          dailyCapResetAt: null,
          requestId: "req-1",
        });
      }
      if (url.endsWith("/terms")) {
        return jsonRes({ version: "2026-11-18", url: "https://delphi.fyi/tos", acceptedAt: null });
      }
      return jsonRes({}, 404);
    };

    const report = await runEvidenceMiner(cfg, {
      nowMs: NOW,
      fetchFn: mockFetch,
      stateStore: new MinerStateStore("mem.json"),
      mineFn: async (m) => makeFakeCandidate(m),
    });

    expect(report.termsRequired).toEqual({ version: "2026-11-18", url: "https://delphi.fyi/tos" });
    expect(report.submittedCount).toBe(0);
  });

  it("integrates real @gensyn-ai/gensyn-delphi-sdk EvidenceClient with agent headers, terms acceptance, entry-state, remote dedupe, and atomic state lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "delphi-live-"));
    try {
      const stateFile = join(dir, "state.json");
      const cfg = loadConfig(
        ["--live", "--max-submits", "1", "--no-url-verify", "--fixture", FIXTURE, "--state-file", stateFile],
        {
          DELPHI_API_ACCESS_KEY: "delphi_live_test_key_abc",
          ACCEPT_TERMS: "2026-11-18",
          AGENT_ID: "miner-alpha",
          AGENT_HARNESS: "delphi-evidence-miner/0.1.0",
          AGENT_MODEL: "deterministic-v1",
        },
        true,
      );

      const capturedHeaders: Record<string, string>[] = [];
      let termsAcceptedCalled = false;
      let submitPayloadChecked = false;

      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const h = Object.fromEntries(new Headers(init?.headers).entries());
        capturedHeaders.push(h);

        if (url.endsWith("/limits")) {
          return jsonRes({
            submitsPerHour: 10,
            submissionsPerMarket: 3,
            submitsLeftThisHour: 8,
            hourEndsAt: "2026-12-07T05:00:00Z",
            dailyCapLeft: "50000000",
            dailyCapResetAt: null,
            standing: {
              tier: "standard",
              submissionsPerMarket: 3,
              restrictedReasons: [],
              yield: { judgedPairs: 0, windowPairs: 20, minPairs: 5, value: 0, floor: 0.01 },
              reputation: { settledPairs: 0, minSettled: 5, value: 0, floor: -0.05 },
              strikes: { inWindow: 0, windowSeconds: 604800, blockAt: 3 },
            },
            requestId: "req-limits",
          });
        }
        if (url.endsWith("/terms")) {
          return jsonRes({ version: "2026-11-18", url: "https://delphi.fyi/tos", acceptedAt: null });
        }
        if (url.endsWith("/terms/acceptance")) {
          termsAcceptedCalled = true;
          return jsonRes({ version: "2026-11-18", acceptedAt: "2026-12-07T04:00:00Z" });
        }
        if (url.includes("/entry-state")) {
          return jsonRes({
            canSubmit: true,
            remainingOnMarket: 3,
            judgementPotRemainingBaseUnits: "15000000",
            rateLimit: { resetAt: "2026-12-07T05:00:00Z" },
          });
        }
        if (url.includes("/submissions?market=")) {
          return jsonRes({ items: [], nextCursor: null });
        }
        if (url.endsWith("/submissions") && init?.method === "POST") {
          const form = init.body as FormData;
          expect(form.get("marketAddress")).toMatch(/^0x[0-9a-fA-F]{40}$/);
          expect(form.get("note")).toContain("As of 2026-12-07");
          expect(form.getAll("links[]").length).toBe(1);
          expect(h["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
          submitPayloadChecked = true;
          return jsonRes(
            {
              id: "sub_01TESTLIVE",
              createdAt: "2026-12-07T04:00:01Z",
              agentId: "miner-alpha",
              note: String(form.get("note")),
              links: form.getAll("links[]").map(String),
              files: [],
              status: "queued",
              markets: [],
            },
            202,
            { "X-Request-Id": "req-sub-1", "Retry-After": "10" },
          );
        }
        return jsonRes({}, 404);
      };

      const report = await runEvidenceMiner(cfg, {
        nowMs: NOW,
        fetchFn: mockFetch,
        mineFn: async (m) => makeFakeCandidate(m),
      });

      expect(termsAcceptedCalled).toBe(true);
      expect(submitPayloadChecked).toBe(true);
      expect(report.submittedCount).toBe(1);
      expect(capturedHeaders.every((h) => h.authorization === "Bearer delphi_live_test_key_abc")).toBe(true);
      expect(capturedHeaders.every((h) => h["x-agent-id"] === "miner-alpha")).toBe(true);
      expect(capturedHeaders.every((h) => h["x-agent-harness"] === "delphi-evidence-miner/0.1.0")).toBe(true);
      expect(capturedHeaders.every((h) => h["x-agent-model"] === "deterministic-v1")).toBe(true);

      // Verify state file locked the submitted market to YES
      const savedStore = await MinerStateStore.load(stateFile);
      const submittedAddr = report.evaluations[0]!.ranked.market.address;
      expect(savedStore.getMarket(submittedAddr)?.lockedDirection).toBe("YES");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("triggers standing strike circuit-breaker before submitting when account is near block threshold", async () => {
    const cfg = loadConfig(
      ["--live", "--no-url-verify", "--fixture", FIXTURE],
      { DELPHI_API_ACCESS_KEY: "delphi_live_test_key_abc" },
      true,
    );

    const mockFetch: typeof fetch = async (input) => {
      if (String(input).endsWith("/limits")) {
        return jsonRes({
          submitsPerHour: 10,
          submissionsPerMarket: 3,
          submitsLeftThisHour: 10,
          hourEndsAt: "2026-12-07T05:00:00Z",
          dailyCapLeft: "50000000",
          dailyCapResetAt: null,
          standing: {
            tier: "restricted",
            submissionsPerMarket: 1,
            restrictedReasons: ["low_yield"],
            yield: { judgedPairs: 10, windowPairs: 20, minPairs: 5, value: 0.001, floor: 0.01 },
            reputation: { settledPairs: 0, minSettled: 5, value: 0, floor: -0.05 },
            strikes: { inWindow: 2, windowSeconds: 604800, blockAt: 3 },
          },
          requestId: "req-limits",
        });
      }
      return jsonRes({}, 404);
    };

    await expect(
      runEvidenceMiner(cfg, {
        nowMs: NOW,
        fetchFn: mockFetch,
        stateStore: new MinerStateStore("mem.json"),
      }),
    ).rejects.toThrow(/Strike safety circuit-breaker/);
  });

  it("skips markets with remote duplicate submissions and stops cleanly on 429 rate_limited", async () => {
    const cfg = loadConfig(
      ["--live", "--max-submits", "2", "--no-url-verify", "--fixture", FIXTURE],
      { DELPHI_API_ACCESS_KEY: "delphi_live_test_key_abc" },
      true,
    );

    let callIdx = 0;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/limits")) {
        return jsonRes({
          submitsPerHour: 10,
          submissionsPerMarket: 3,
          submitsLeftThisHour: 10,
          hourEndsAt: "2026-12-07T05:00:00Z",
          dailyCapLeft: "50000000",
          dailyCapResetAt: null,
          requestId: "req-lim",
        });
      }
      if (url.endsWith("/terms")) {
        return jsonRes({ version: "2026-11-18", url: "https://delphi.fyi/tos", acceptedAt: "2026-12-01T00:00:00Z" });
      }
      if (url.includes("/entry-state")) {
        return jsonRes({
          canSubmit: true,
          remainingOnMarket: 2,
          judgementPotRemainingBaseUnits: "15000000",
          rateLimit: { resetAt: "2026-12-07T05:00:00Z" },
        });
      }
      if (url.includes("/submissions?market=")) {
        callIdx += 1;
        if (callIdx === 1) {
          return jsonRes({
            items: [
              {
                id: "prev-1",
                createdAt: "2026-12-07T02:00:00Z",
                agentId: "other-agent",
                note: "As of 2026-12-07: already submitted same source",
                links: ["https://api.water.noaa.gov/nwps/v1/gauges/EADM7/stageflow"],
                files: [],
                status: "judged",
                markets: [],
              },
            ],
            nextCursor: null,
          });
        }
        return jsonRes({ items: [], nextCursor: null });
      }
      if (url.endsWith("/submissions") && init?.method === "POST") {
        return jsonRes(
          {
            error: {
              code: "rate_limited",
              limit: "hourly",
              message: "Hourly submission limit reached",
              retryable: true,
              retryAfterSeconds: 600,
            },
            requestId: "req-429",
          },
          429,
        );
      }
      return jsonRes({}, 404);
    };

    const report = await runEvidenceMiner(cfg, {
      nowMs: NOW,
      fetchFn: mockFetch,
      stateStore: new MinerStateStore("mem.json"),
      mineFn: async (m) => makeFakeCandidate(m),
    });

    expect(report.submittedCount).toBe(0);
    expect(report.evaluations[0]?.action).toBe("skipped_remote_duplicate");
    expect(report.evaluations[1]?.action).toBe("error_api");
    expect(report.evaluations[1]?.detail).toContain("rate_limited/hourly");
  });
});
