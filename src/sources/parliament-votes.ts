import { computeFactFingerprint } from "../state.js";
import type { CompetitionMarket, EvidenceCandidate, EvidenceDirection, QuantDataPoint } from "../types.js";
import type { SourceAdapterContext } from "./noaa-hydrology.js";

const USER_AGENT = "delphi-evidence-miner/0.1.0";

interface CommonsDivisionRow {
  DivisionId: number;
  Date?: string;
  Title?: string;
  AyeCount?: number;
  NoCount?: number;
  IsDeferred?: boolean;
}

interface SenadoMovimentacaoResponse {
  MovimentacaoMateria?: {
    Materia?: {
      IdentificacaoMateria?: {
        CodigoMateria?: string;
        DescricaoIdentificacaoMateria?: string;
        IndicadorTramitando?: string;
      };
      OrdensDoDia?: {
        OrdemDoDia?: Array<{
          DataSessao?: string;
          DescricaoResultado?: string;
          DescricaoTipoSessao?: string;
        }>;
      };
      Movimentacoes?: {
        Movimentacao?: Array<{
          DataMovimentacao?: string;
          DescricaoMovimentacao?: string;
          Situacao?: { DescricaoSituacao?: string };
        }>;
      };
    };
  };
}

function isUkCommonsMarket(market: CompetitionMarket): boolean {
  const combined = `${market.question} ${market.dataSources.join(" ")}`.toLowerCase();
  return (
    combined.includes("commonsvotes") ||
    combined.includes("votes.parliament.uk") ||
    ((combined.includes("house of commons") || combined.includes("uk parliament")) &&
      /\b(vote|division|pass|approve)\b/i.test(combined))
  );
}

function extractSearchQueryFromQuestion(question: string): string {
  const quoted = question.match(/["“]([^"”]{4,60})["”]/)?.[1];
  if (quoted) return quoted;
  const cleaned = question
    .replace(/^will\s+(?:the\s+)?/i, "")
    .replace(/\b(uk|house of commons|parliament|pass|approve|vote|in|on|by|the|a|an|bill|motion|before|after)\b/gi, " ")
    .replace(/\b(20\d{2}|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\b/gi, " ")
    .replace(/[?.,()]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.split(" ").slice(0, 4).join(" ");
}

async function mineUkCommonsDivisions(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const term = extractSearchQueryFromQuestion(market.question);
  const apiUrl = term
    ? `https://commonsvotes-api.parliament.uk/data/divisions.json/search?searchTerm=${encodeURIComponent(term)}&take=5`
    : "https://commonsvotes-api.parliament.uk/data/divisions.json/search?take=5";
  const res = await ctx.fetchFn(apiUrl, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const rows = (await res.json()) as CommonsDivisionRow[];
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const latest = rows[0]!;
  if (!latest.Title || typeof latest.AyeCount !== "number" || typeof latest.NoCount !== "number") return null;

  const nowIso = new Date(ctx.nowMs).toISOString();
  const observedAt = latest.Date ? new Date(Date.parse(latest.Date)).toISOString() : nowIso;
  const factDate = observedAt.slice(0, 10);
  const passed = latest.AyeCount > latest.NoCount;

  // Only take directional YES/NO when the matched division clearly post-dates market listing
  const listedMs = market.listedAt ? Date.parse(market.listedAt) : NaN;
  const divMs = Date.parse(observedAt);
  const isPostListing = Number.isFinite(listedMs) && Number.isFinite(divMs) && divMs > listedMs;
  const direction: EvidenceDirection = isPostListing ? (passed ? "YES" : "NO") : "NEUTRAL";
  const impliedYesProbability = isPostListing ? (passed ? 0.94 : 0.06) : undefined;
  const confidence = isPostListing ? 0.9 : 0.68;

  const summary = `UK Commons Division #${latest.DivisionId} ("${latest.Title.slice(0, 80)}") on ${factDate}: Aye=${latest.AyeCount}, No=${latest.NoCount}.`;
  const note =
    `As of ${factDate} (${observedAt}): Official UK Parliament Commons Votes API records Division ${latest.DivisionId} ` +
    `("${latest.Title}") held on ${latest.Date ?? factDate} with AyeCount=${latest.AyeCount}, NoCount=${latest.NoCount}.`;

  const links = [apiUrl];
  const dataPoints: QuantDataPoint[] = [
    {
      label: `UK Commons Division ${latest.DivisionId} Ayes`,
      value: latest.AyeCount,
      observedAt,
      sourceUrl: apiUrl,
    },
    {
      label: `UK Commons Division ${latest.DivisionId} Noes`,
      value: latest.NoCount,
      observedAt,
      sourceUrl: apiUrl,
    },
  ];

  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "parliament-votes",
    direction,
    observedAt,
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

function extractSenadoMateriaId(market: CompetitionMarket): string | null {
  for (const s of market.dataSources) {
    const m = s.match(/materia(?:\/movimentacoes)?\/(\d{4,8})\b/i);
    if (m?.[1]) return m[1];
  }
  return null;
}

async function mineBrazilSenado(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  const materiaId = extractSenadoMateriaId(market);
  if (!materiaId) return null;

  const apiUrl = `https://legis.senado.leg.br/dadosabertos/materia/movimentacoes/${materiaId}.json`;
  const res = await ctx.fetchFn(apiUrl, {
    headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(ctx.timeoutMs),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as SenadoMovimentacaoResponse;
  const mat = body.MovimentacaoMateria?.Materia;
  if (!mat) return null;

  const ident = mat.IdentificacaoMateria;
  const movs = mat.Movimentacoes?.Movimentacao ?? [];
  const ordens = mat.OrdensDoDia?.OrdemDoDia ?? [];
  const latestMov = movs[0];
  const latestOrdem = ordens[0];
  if (!latestMov && !latestOrdem) return null;

  const rawDate = latestOrdem?.DataSessao ?? latestMov?.DataMovimentacao;
  const nowIso = new Date(ctx.nowMs).toISOString();
  const observedAt =
    rawDate && Number.isFinite(Date.parse(rawDate)) ? new Date(Date.parse(rawDate)).toISOString() : nowIso;
  const factDate = observedAt.slice(0, 10);

  const outcomeText = `${latestOrdem?.DescricaoResultado ?? ""} ${latestMov?.DescricaoMovimentacao ?? ""}`.trim();
  const listedMs = market.listedAt ? Date.parse(market.listedAt) : NaN;
  const actMs = Date.parse(observedAt);
  const isPostListing = Number.isFinite(listedMs) && Number.isFinite(actMs) && actMs > listedMs;

  let direction: EvidenceDirection = "NEUTRAL";
  let impliedYesProbability: number | undefined;
  let confidence = 0.72;
  if (isPostListing && /\b(aprovad[oa]|approved)\b/i.test(outcomeText)) {
    direction = "YES";
    impliedYesProbability = 0.94;
    confidence = 0.92;
  } else if (isPostListing && /\b(rejeitad[oa]|arquivad[oa]|rejected)\b/i.test(outcomeText)) {
    direction = "NO";
    impliedYesProbability = 0.06;
    confidence = 0.92;
  }

  const label = ident?.DescricaoIdentificacaoMateria ?? `Materia ${materiaId}`;
  const summary = `Senado Federal ${label} (${factDate}): ${outcomeText.slice(0, 140)}.`;
  const note =
    `As of ${factDate} (${observedAt}): Official Brazilian Federal Senate Open Data (CodigoMateria ${materiaId}, ${label}, ` +
    `IndicadorTramitando=${ident?.IndicadorTramitando ?? "n/a"}) records: ` +
    (latestOrdem ? `OrdemDoDia ${latestOrdem.DataSessao ?? ""}: "${latestOrdem.DescricaoResultado ?? "scheduled"}". ` : "") +
    (latestMov ? `Latest Movimentacao (${latestMov.DataMovimentacao ?? factDate}): "${latestMov.DescricaoMovimentacao ?? ""}".` : "");

  const links = [apiUrl];
  const dataPoints: QuantDataPoint[] = [
    {
      label: `Senado ${label} status`,
      value: latestMov?.Situacao?.DescricaoSituacao ?? ident?.IndicadorTramitando ?? "active",
      observedAt,
      sourceUrl: apiUrl,
    },
  ];

  return {
    marketAddress: market.address,
    marketQuestion: market.question,
    adapter: "parliament-votes",
    direction,
    observedAt,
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

export function matchesParliamentVotes(market: CompetitionMarket): boolean {
  return isUkCommonsMarket(market) || extractSenadoMateriaId(market) !== null;
}

export async function mineParliamentVotesEvidence(
  market: CompetitionMarket,
  ctx: SourceAdapterContext,
): Promise<EvidenceCandidate | null> {
  if (isUkCommonsMarket(market)) return mineUkCommonsDivisions(market, ctx);
  if (extractSenadoMateriaId(market) !== null) return mineBrazilSenado(market, ctx);
  return null;
}
