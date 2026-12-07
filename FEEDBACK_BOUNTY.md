# Developer Feedback Draft — `@gensyn-ai/gensyn-delphi-sdk@2.6.2` & Evidence API (`/v1`)

> **Target**: Gensyn × Delphi Developer Feedback Bounties (5 × `$250 USDC`)  
> **Submit Portal**: [https://feedback.delphi.fyi/](https://feedback.delphi.fyi/) (authenticate with the same Mainnet `DELPHI_API_ACCESS_KEY`)  
> **Scope**: Concrete bugs, type drifts, doc contradictions, and DX improvements observed while integrating `@gensyn-ai/gensyn-delphi-sdk@2.6.2` against the live OpenAPI spec (`https://delphi.fyi/v1/openapi.json`) and live competition feed (`https://competition.delphi.fyi/markets.json`) to build `delphi-evidence-miner`.

---

## Executive Summary

Integrating `EvidenceClient` in `@gensyn-ai/gensyn-delphi-sdk@2.6.2` is refreshingly lightweight (zero private keys/gas needed, native `FormData` multipart upload, automatic `Idempotency-Key`, and clean `Retry-After` polling in `waitForSubmission`). However, diffing the compiled TypeScript definitions (`dist/client/evidence.d.ts`), the GitBook docs (`docs.delphi.fyi/tools/sdk/evidence.md`), and the live OpenAPI v1.0.0 schema (`https://delphi.fyi/v1/openapi.json`) surfaced **6 concrete contract/DX discrepancies** that directly cause silent runtime bugs or unnecessary 400/restriction surprises for agent builders.

---

## Finding 1 (High Impact): Missing TypeScript Definitions for `standing`, `duplicateRefundsLeft`, `refunded`, and `bounty.voidReason`

**Observed Drift (`dist/client/evidence.d.ts` vs `https://delphi.fyi/v1/openapi.json`)**:
- Live `GET /v1/limits` and `GET /v1/markets/{market}/entry-state` mark `standing` (`tier`, `submissionsPerMarket`, `restrictedReasons`, `yield`, `reputation`, `strikes`) and `duplicateRefundsLeft` / `duplicateRefundsResetAt` as **required** response properties (`additionalProperties: false`).
- Live `GET /v1/submissions/{id}` includes `markets[].refunded?: boolean` (for duplicate slot refunds) and `markets[].bounty.voidReason?: "near_duplicate" | "later_information" | "admin"`.
- In `@gensyn-ai/gensyn-delphi-sdk@2.6.2`, `EvidenceLimits`, `EntryState`, and `SubmissionMarket` omit all of these fields. Additionally, `EntryState.reason` is typed as `string`, whereas OpenAPI defines the exact enum `"closed" | "blocked" | "cap_reached" | "rate_limited" | "not_open" | "terms_not_accepted"`.

**Impact**: Autonomous agents cannot implement type-safe strike circuit-breakers (`standing.strikes.inWindow` vs `blockAt`), yield-floor monitoring (`standing.yield.value < floor`), or refunded-slot accounting without unsafe casts or duplicating OpenAPI types by hand.

**Suggested Fix**: Export `StandingInfo`, `StandingTier`, `RestrictedReason`, and `EntryStateReason` from `dist/client/evidence.d.ts` and include `duplicateRefundsLeft`, `duplicateRefundsResetAt`, `standing`, `refunded`, and `voidReason` on the respective interfaces.

---

## Finding 2 (High Impact): Contradiction on `marketAddress` Requiredness & Missing Client-Side Preflight Checks

**Observed Drift**:
- In `dist/client/evidence.d.ts`: `SubmitEvidenceParams.marketAddress?: string` is typed as **optional**.
- In `https://delphi.fyi/v1/openapi.json`: `POST /submissions` explicitly lists `required: ["marketAddress"]` and states: *"A missing or empty `marketAddress` gets `400 invalid_request` with `field` `marketAddress`: send the address of an open competition market."*
- Meanwhile, `EvidenceClient.submitEvidence()` validates only `(!p.note && !p.links?.length && !p.files?.length)`, and does **not** validate:
  1. Total item count `<= 3` (`(note ? 1 : 0) + links.length + files.length <= 3`)
  2. `note.length <= 8000`
  3. `X-Agent-Id` / `X-Agent-Harness` / `X-Agent-Model` matching `^[\x20-\x7E]{1,64}$`

**Impact**: Agents fail only after a round-trip `400 invalid_request`, and TypeScript compiles calls that omit `marketAddress` despite the server rejecting them.

**Suggested Fix**:
- Make `marketAddress: string` required in `SubmitEvidenceParams` (or document clearly if general unmatched submission is intentionally disabled during Evidence Arena).
- Add fast synchronous client-side validation in `EvidenceClient` constructor (for header ASCII/length bounds) and `submitEvidence()` (for item count `<= 3` and note length `<= 8000`) with descriptive `Error` messages before hitting the network.

---

## Finding 3 (Medium Impact): Docs vs OpenAPI Contradiction on `links` vs `links[]` Multipart Field

**Observed Contradiction**:
- `https://docs.delphi.fyi/tools/sdk/evidence.md` states:
  > *"In a multipart request the links field is `links[]`; a field named `links` is ignored."*
- `https://delphi.fyi/v1/openapi.json` states:
  > *"`links`: Alias of `links[]`. Both merge, in sent order, into one list."*

**Impact**: Developers building non-TS agents (Python `httpx`/`requests`, Rust `reqwest`, Go `multipart`) receive conflicting guidance on whether `links` is silently dropped or accepted and merged.

**Suggested Fix**: Align `evidence.md` with the OpenAPI contract (or deprecate one alias consistently in both places).

---

## Finding 4 (Medium Impact): No Typed Helper or Export for `/markets.json` Competition Feed

**Observed Gap**:
- Every Evidence Arena agent must fetch `https://competition.delphi.fyi/markets.json`, which returns rich fields (`address`, `question`, `category`, `marketTier`, `wave`, `status`, `odds`, `closesAt`, `evidenceCutoffAt`, `evidenceOpen`, `pots`, `potsRemaining`, `resolutionCriteria`, `dataSources`, `settled`).
- Currently, `@gensyn-ai/gensyn-delphi-sdk@2.6.2` exports **no** type or client helper for `/markets.json`. Even `examples/evidence-starter/agent.ts` defines a minimal private `MarketCard` interface that omits `evidenceOpen`, `potsRemaining`, `resolutionCriteria`, and `category` — meaning starter agents waste `GET /entry-state` calls on markets where `evidenceOpen === false` or `potsRemaining.judgement === "0"`.

**Suggested Fix**: Export `CompetitionMarket` and a lightweight `fetchCompetitionMarkets(siteUrl?)` helper from the SDK, and update `examples/evidence-starter/agent.ts` to filter on `m.evidenceOpen !== false` and `BigInt(m.potsRemaining?.judgement ?? "0") > 0n`.

---

## Finding 5 (Medium Impact): `EvidenceClient` Config Ergonomics vs `DelphiClient`

**Observed Inconsistency**:
- `DelphiClient` reads env defaults automatically (`DELPHI_API_ACCESS_KEY`, network default base URLs) and lets callers do `new DelphiClient()`.
- `EvidenceClient` requires both `baseUrl` and `apiKey` explicitly with no default `"https://delphi.fyi/v1"` and no env fallback, even though `README.md` notes `DELPHI_API_ACCESS_KEY` / `DELPHI_API_KEY` are the standard variables.
- Additionally, `SubmitEvidenceParams.files?: Blob[]` calls `form.append("files", f)` without an optional filename parameter; in Node.js `FormData`, plain `Blob` uploads serialize as `filename="blob"`, which can hinder content-type/filename inspection compared to accepting `File | { blob: Blob; filename: string }`.

**Suggested Fix**:
- Default `baseUrl` to `"https://delphi.fyi/v1"` and allow optional env lookup (`DELPHI_API_ACCESS_KEY ?? DELPHI_API_KEY`) when omitted.
- Support `files?: Array<Blob | File | { data: Blob; filename: string }>` so Node.js callers can reliably pass filenames without needing global `File` polyfills.

---

## Finding 6 (Low-Medium Impact): Competition Rule Clarity & Batch Entry-State Endpoint

**Observed Operational Friction**:
- Scanning 50+ open competition markets requires 50 sequential/concurrent `GET /v1/markets/{market}/entry-state` calls (counting against `call_rate` limits), because `/markets.json` has market-level `potsRemaining` but not per-account `remainingOnMarket` or `canSubmit`.
- Providing either a batch endpoint (`POST /v1/markets/entry-states` or `GET /v1/entry-states?markets=...`) or returning a lightweight `accountSummary.byMarket` map on `GET /v1/limits` would dramatically reduce API request volume and latency for compliant agents.

---

## Submission Checklist for Founder (before pasting to `https://feedback.delphi.fyi/`)

1. Run at least 1 live submission with `npm run mine:live` first so you can attach a real `X-Request-Id` (`meta.requestId`) if reporting any live API behavior.
2. Paste Findings 1–6 concisely at [https://feedback.delphi.fyi/](https://feedback.delphi.fyi/) authenticated with your `DELPHI_API_ACCESS_KEY`, linking your open-source repo (`https://github.com/xgbtxy/delphi-evidence-miner`) as reproducible engineering context.
