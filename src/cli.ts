#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import {
  buildDiscoveryOptionsFromConfig,
  fetchCompetitionMarkets,
  rankMarkets,
} from "./discovery.js";
import { buildMarketRadar, formatRadarText } from "./radar.js";
import { matchAdaptersForMarket } from "./sources/index.js";
import { MinerStateStore } from "./state.js";
import { createDelphiEvidenceClient, runEvidenceMiner, type MinerRunReport } from "./submitter.js";

function formatReportText(report: MinerRunReport): string {
  const lines: string[] = [];
  lines.push(`=== Delphi Evidence Miner (${report.mode.toUpperCase()}) ===`);
  lines.push(
    `Markets: ${report.totalMarketsFetched} fetched | ${report.eligibleMarketsCount} eligible | ${report.evaluatedCount} evaluated`,
  );
  if (report.limitsSnapshot) {
    lines.push(
      `Account Limits: submitsLeftThisHour=${report.limitsSnapshot.submitsLeftThisHour}, ` +
        `perMarket=${report.limitsSnapshot.submissionsPerMarket}, ` +
        `dailyCapLeft=$${report.limitsSnapshot.dailyCapLeftUsdc.toFixed(2)}` +
        (report.limitsSnapshot.standingTier ? `, standing=${report.limitsSnapshot.standingTier}` : ""),
    );
  }
  if (report.termsRequired) {
    lines.push(
      `[ACTION REQUIRED] Read evidence terms at ${report.termsRequired.url}, then re-run with ACCEPT_TERMS=${report.termsRequired.version}`,
    );
  }
  lines.push(
    `Result: submitted=${report.submittedCount}, dryRunReady=${report.wouldSubmitCount} | ` +
      `Qualification: ${report.qualification.distinctMarkets}/${report.qualification.minDistinctMarkets} markets, ` +
      `${report.qualification.judgedSubmissions}/${report.qualification.minJudgedSubmissions} judged`,
  );
  lines.push("");

  for (const ev of report.evaluations) {
    const m = ev.ranked.market;
    const tag = ev.action.toUpperCase();
    lines.push(
      `[${tag}] ${m.address} | EV=${ev.ranked.evScore.toFixed(3)} | pot=$${ev.ranked.judgementPotRemainingUsdc.toFixed(2)} | yes=${(m.odds.yes * 100).toFixed(1)}%`,
    );
    lines.push(`  Q: ${m.question}`);
    lines.push(`  Detail: ${ev.detail}`);
    if (ev.candidate && (ev.action === "would_submit_dry_run" || ev.action === "submitted_live")) {
      lines.push(`  Adapter: ${ev.candidate.adapter} | Direction: ${ev.candidate.direction} | Score: ${ev.score?.total.toFixed(3)}`);
      lines.push(`  Links (${ev.candidate.links.length}): ${ev.candidate.links.join(" , ")}`);
      if (ev.candidate.files && ev.candidate.files.length > 0) {
        lines.push(
          `  Files (${ev.candidate.files.length}): ${ev.candidate.files.map((f) => `${f.name} (${f.contentType}, ${f.sizeBytes}B)`).join(" , ")}`,
        );
      }
      lines.push(`  Note: ${ev.candidate.note}`);
      if (ev.idempotencyKey) {
        lines.push(`  Idempotency-Key: ${ev.idempotencyKey}`);
      }
    }
  }
  return lines.join("\n");
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const config = loadConfig(argv);
  const stateStore = await MinerStateStore.load(config.stateFile);

  if (config.mode === "sync") {
    const client = createDelphiEvidenceClient(config);
    const allItems: never[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const { data } = await client.listSubmissions({ limit: 50, ...(cursor ? { cursor } : {}) });
      allItems.push(...(data.items as never[]));
      if (!data.nextCursor || data.items.length === 0) break;
      cursor = data.nextCursor;
    }
    let marketQuestionsByAddress: Record<string, string> | undefined;
    try {
      const catalog = await fetchCompetitionMarkets({
        siteUrl: config.competitionSiteUrl,
        fixturePath: config.fixturePath,
        timeoutMs: config.httpTimeoutMs,
      });
      marketQuestionsByAddress = Object.fromEntries(
        catalog.map((m) => [m.address.toLowerCase(), m.question]),
      );
    } catch {
      // Best-effort catalog question enrichment; proceed with submission reconciliation if offline.
    }
    const updated = stateStore.reconcileRemoteSubmissions(allItems, marketQuestionsByAddress);
    await stateStore.save();
    const progress = stateStore.getQualificationProgress();
    const verdicts = stateStore.getVerdictSummary();
    if (config.jsonOutput) {
      console.log(JSON.stringify({ updated, remoteCount: allItems.length, progress, verdicts }, null, 2));
      return;
    }
    console.log(`Synced ${updated} audit record(s) from ${allItems.length} remote submission(s).`);
    console.log(
      `Qualification: ${progress.distinctMarkets}/${progress.minDistinctMarkets} markets, ` +
        `${progress.judgedSubmissions}/${progress.minJudgedSubmissions} judged, ` +
        `qualified=${progress.qualified}, bounties=$${progress.totalBountyUsdc.toFixed(4)} USDC`,
    );
    console.log(
      `Verdicts: accepted=${verdicts.accepted} (paid=${verdicts.paidAccepted}, below_minimum=${verdicts.belowMinimumZeroPay}), ` +
        `duplicate=${verdicts.duplicate} (refunded=${verdicts.duplicateRefunded}), ` +
        `unverifiable=${verdicts.unverifiable}, manipulation=${verdicts.manipulation}, pending=${verdicts.pending}`,
    );
    return;
  }

  if (config.mode === "status") {
    const progress = stateStore.getQualificationProgress();
    const verdicts = stateStore.getVerdictSummary();
    const snapshot = stateStore.getSnapshot();
    if (config.jsonOutput) {
      console.log(JSON.stringify({ progress, verdicts, markets: snapshot.markets, recentHistory: snapshot.history.slice(-10) }, null, 2));
      return;
    }
    console.log("=== Delphi Evidence Miner Status ===");
    console.log(
      `Qualification: ${progress.distinctMarkets}/${progress.minDistinctMarkets} markets, ` +
        `${progress.judgedSubmissions}/${progress.minJudgedSubmissions} judged, ` +
        `qualified=${progress.qualified}, bounties=$${progress.totalBountyUsdc.toFixed(4)} USDC`,
    );
    console.log(
      `Verdicts: accepted=${verdicts.accepted} (paid=${verdicts.paidAccepted}, below_minimum=${verdicts.belowMinimumZeroPay}), ` +
        `duplicate=${verdicts.duplicate} (refunded=${verdicts.duplicateRefunded}), ` +
        `unverifiable=${verdicts.unverifiable}, manipulation=${verdicts.manipulation}, pending=${verdicts.pending}`,
    );
    console.log(`Tracked markets: ${Object.keys(snapshot.markets).length} | Total audit records: ${snapshot.history.length}`);
    for (const m of Object.values(snapshot.markets)) {
      console.log(`  - ${m.marketAddress} | locked=${m.lockedDirection ?? "NONE"} | submits=${m.submissionCount} | ${m.marketQuestion}`);
    }
    return;
  }

  if (config.mode === "radar") {
    const markets = await fetchCompetitionMarkets({
      siteUrl: config.competitionSiteUrl,
      fixturePath: config.fixturePath,
      timeoutMs: config.httpTimeoutMs,
    });
    const radar = buildMarketRadar(markets, {
      minJudgementPotUsdc: config.minJudgementPotUsdc,
      maxSubmissionsPerMarket: config.maxSubmissionsPerMarket,
      unsubmittedOnly: config.radarUnsubmittedOnly,
      horizonHours: config.radarHorizonHours,
      filterCategory: config.filterCategory,
      filterMarketAddress: config.filterMarketAddress,
      stateStore,
      matchAdapters: matchAdaptersForMarket,
    });
    if (config.jsonOutput) {
      console.log(JSON.stringify(radar, null, 2));
      return;
    }
    console.log(formatRadarText(radar));
    return;
  }

  if (config.mode === "markets") {
    const markets = await fetchCompetitionMarkets({
      siteUrl: config.competitionSiteUrl,
      fixturePath: config.fixturePath,
      timeoutMs: config.httpTimeoutMs,
    });
    const ranked = rankMarkets(
      markets,
      buildDiscoveryOptionsFromConfig(config, matchAdaptersForMarket, stateStore),
    );
    if (config.jsonOutput) {
      console.log(JSON.stringify(ranked, null, 2));
      return;
    }
    console.log(`=== Top Eligible Delphi Competition Markets (${ranked.length}/${markets.length}) ===`);
    for (const r of ranked.slice(0, 15)) {
      console.log(
        `EV=${r.evScore.toFixed(3)} | pot=$${r.judgementPotRemainingUsdc.toFixed(2)}/$${r.settlementPotRemainingUsdc.toFixed(0)} | ` +
          `yes=${(r.market.odds.yes * 100).toFixed(1)}% | cutoff=${r.hoursToCutoff.toFixed(1)}h | ` +
          `adapters=[${r.matchedAdapters.join(",")}] | ${r.market.address}`,
      );
      console.log(`  ${r.market.question}`);
    }
    return;
  }

  const report = await runEvidenceMiner(config, { stateStore });
  if (config.jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReportText(report));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[delphi-evidence-miner] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
