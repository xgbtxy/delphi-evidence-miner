import { config as loadDotenv } from "dotenv";
import type { MinerConfig } from "./types.js";

const ASCII_HEADER_RE = /^[\x20-\x7E]{1,64}$/;
const PLACEHOLDER_KEY_PATTERNS = [
  /^your[_-]/i,
  /^replace[_-]/i,
  /^changeme/i,
  /^example/i,
  /^test_placeholder/i,
];

export function validateAgentHeader(name: string, value: string): string {
  const trimmed = value.trim();
  if (!ASCII_HEADER_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${name}: must be 1 to 64 printable ASCII characters (received length ${trimmed.length})`,
    );
  }
  return trimmed;
}

export function isPlaceholderApiKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed || trimmed.length < 8) return true;
  return PLACEHOLDER_KEY_PATTERNS.some((re) => re.test(trimmed));
}

function parseNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Invalid numeric value for ${name}: "${raw}"`);
  }
  return n;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  return fallback;
}

export function loadConfig(
  argv: string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
  skipDotenv = false,
): MinerConfig {
  if (!skipDotenv) {
    loadDotenv({ quiet: true });
  }

  let mode: MinerConfig["mode"] = "dry-run";
  let maxSubmissionsPerRun = parseNumber(env.MAX_SUBMISSIONS_PER_RUN, 5, "MAX_SUBMISSIONS_PER_RUN");
  let minQualityScore = parseNumber(env.MIN_QUALITY_SCORE, 0.62, "MIN_QUALITY_SCORE");
  let stateFile = env.STATE_FILE || ".state/miner-state.json";
  let filterMarketAddress: string | undefined;
  let filterCategory: string | undefined;
  let fixturePath: string | undefined;
  let waitForJudgement = parseBool(env.WAIT_FOR_JUDGEMENT, false);
  let verifyUrlsLive = parseBool(env.VERIFY_URLS_LIVE, true);
  let submitDelayMs = parseNumber(env.SUBMIT_DELAY_MS, 0, "SUBMIT_DELAY_MS");
  let jsonOutput = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      mode = "dry-run";
    } else if (arg === "--live") {
      mode = "live";
    } else if (arg === "--markets") {
      mode = "markets";
    } else if (arg === "--status") {
      mode = "status";
    } else if (arg === "--sync") {
      mode = "sync";
    } else if (arg === "--wait") {
      waitForJudgement = true;
    } else if (arg === "--no-url-verify") {
      verifyUrlsLive = false;
    } else if (arg === "--delay-ms" && argv[i + 1]) {
      submitDelayMs = parseNumber(argv[++i], submitDelayMs, "--delay-ms");
    } else if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--max-submits" && argv[i + 1]) {
      maxSubmissionsPerRun = parseNumber(argv[++i], maxSubmissionsPerRun, "--max-submits");
    } else if (arg === "--min-score" && argv[i + 1]) {
      minQualityScore = parseNumber(argv[++i], minQualityScore, "--min-score");
    } else if (arg === "--state-file" && argv[i + 1]) {
      stateFile = argv[++i]!;
    } else if (arg === "--market" && argv[i + 1]) {
      filterMarketAddress = argv[++i]!.trim();
    } else if (arg === "--category" && argv[i + 1]) {
      filterCategory = argv[++i]!.trim();
    } else if (arg === "--fixture" && argv[i + 1]) {
      fixturePath = argv[++i]!.trim();
    }
  }

  const rawApiKey = (env.DELPHI_API_ACCESS_KEY || env.DELPHI_API_KEY || "").trim();
  const apiKey = rawApiKey && !isPlaceholderApiKey(rawApiKey) ? rawApiKey : undefined;

  if ((mode === "live" || mode === "sync") && !apiKey) {
    const label = mode === "sync" ? "Sync mode (--sync)" : "Live mode (--live)";
    throw new Error(
      `${label} requires a valid DELPHI_API_ACCESS_KEY (or DELPHI_API_KEY). ` +
        "Obtain one at https://api-access.delphi.fyi/ — no private key or wallet seed is ever needed.",
    );
  }

  const agentId = validateAgentHeader("AGENT_ID", env.AGENT_ID || "delphi-evidence-miner");
  const agentHarness = validateAgentHeader(
    "AGENT_HARNESS",
    env.AGENT_HARNESS || "delphi-evidence-miner/0.1.0",
  );
  const agentModel = validateAgentHeader(
    "AGENT_MODEL",
    env.AGENT_MODEL || "deterministic-primary-source-pipeline",
  );

  const oddsMin = parseNumber(env.ODDS_MIN, 0.15, "ODDS_MIN");
  const oddsMax = parseNumber(env.ODDS_MAX, 0.85, "ODDS_MAX");
  if (oddsMin < 0 || oddsMax > 1 || oddsMin >= oddsMax) {
    throw new Error(`Invalid odds band [${oddsMin}, ${oddsMax}]: require 0 <= oddsMin < oddsMax <= 1`);
  }

  return {
    mode,
    apiUrl: (env.DELPHI_API_URL || "https://delphi.fyi/v1").replace(/\/+$/, ""),
    competitionSiteUrl: (env.COMPETITION_SITE_URL || "https://competition.delphi.fyi").replace(
      /\/+$/,
      "",
    ),
    apiKey,
    walletAddress: env.DELPHI_WALLET_ADDRESS?.trim() || undefined,
    acceptTerms: env.ACCEPT_TERMS?.trim() || undefined,
    agentId,
    agentHarness,
    agentModel,
    stateFile,
    minQualityScore,
    maxSubmissionsPerRun: Math.max(1, Math.floor(maxSubmissionsPerRun)),
    maxSubmissionsPerMarket: Math.max(
      1,
      Math.floor(parseNumber(env.MAX_SUBMISSIONS_PER_MARKET, 3, "MAX_SUBMISSIONS_PER_MARKET")),
    ),
    oddsMin,
    oddsMax,
    minJudgementPotUsdc: parseNumber(env.MIN_JUDGEMENT_POT_USDC, 0.5, "MIN_JUDGEMENT_POT_USDC"),
    minCutoffBufferMinutes: parseNumber(
      env.MIN_CUTOFF_BUFFER_MINUTES,
      15,
      "MIN_CUTOFF_BUFFER_MINUTES",
    ),
    waitForJudgement,
    verifyUrlsLive,
    submitDelayMs: Math.max(0, Math.floor(submitDelayMs)),
    httpTimeoutMs: Math.max(2000, parseNumber(env.HTTP_TIMEOUT_MS, 10000, "HTTP_TIMEOUT_MS")),
    filterMarketAddress,
    filterCategory,
    fixturePath,
    jsonOutput,
  };
}
