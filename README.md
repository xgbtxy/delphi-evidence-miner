# Delphi Evidence Miner

Production-ready, zero-private-key autonomous evidence-mining agent for **Gensyn × Delphi — Agent Arena: Evidence Mining**, built on the official [`@gensyn-ai/gensyn-delphi-sdk`](https://www.npmjs.com/package/@gensyn-ai/gensyn-delphi-sdk) (`v2.6.2`).

## Why This Architecture

- **Zero Private Keys / Zero Gas Required**: Uses only `DELPHI_API_ACCESS_KEY` (or `DELPHI_API_KEY`) over `Authorization: Bearer` with `EvidenceClient`. Never requests, reads, or stores wallet private keys or seed phrases.
- **Competition-Rule Compliant by Construction**:
  - **Hard Opposing-Direction Lock**: Persists an atomic local state ledger (`.state/miner-state.json`) that permanently locks the directional polarity (`YES` or `NO`) of each submitted market and **hard-blocks** conflicting submissions (preventing opposing-side cancellation under Delphi's anti-collusion rules).
  - **Multi-Market Diversity Planner**: Scores eligible markets by remaining USDC.e judgement/settlement pot, uncertainty leverage (`4p(1-p)`), time-to-cutoff horizon, and specialized adapter coverage — automatically prioritizing uncovered markets to satisfy the **≥ 3 distinct markets** and **≥ 10 judged submissions** qualification rules.
  - **Standing & Rate-Limit Circuit Breakers**: Reads live `GET /v1/limits`, `GET /v1/markets/{market}/entry-state`, and `GET /v1/submissions?market=...` (including OpenAPI `standing.tier` & `standing.strikes` telemetry) to avoid duplicates, empty pots, or account restriction.
- **Verifiable First-Party Evidence Pipeline**:
  - **NOAA NWPS River Hydrology (`api.water.noaa.gov`)**: Live observed stage/flow + 24h delta + official RFC forecast hydrograph matched to the market's exact resolution timestamp.
  - **WSV PEGELONLINE (`pegelonline.wsv.de`)**: Real-time Rhine/German waterways gauge level (`W`) + 48h trend & damped trajectory.
  - **NOAA AviationWeather.gov + Open-Meteo NWP**: Live station METAR telemetry + coordinate-matched hourly NWP temperature forecasts.
  - **NOAA SWPC Space Weather (`services.swpc.noaa.gov`)**: Live 3-hour Planetary K-index JSON + 3-Day Geomagnetic Forecast table parser.
  - **Software Releases & Standards**: Official `nodejs.org/dist/index.json`, `go.dev/dl/?mode=json`, `updates.drupal.org/release-history/drupal/current` XML, `registry.npmjs.org` dist-tags, `pypi.org` RSS releases, `crates.io/api/v1/crates` registry metadata, and GitHub Releases API (`api.github.com/repos/.../releases`) with semver comparison and release-cadence stats.
  - **Elexon BMRS UK Grid Telemetry (`data.elexon.co.uk`)**: Live GB National Demand Forecast (`NDF`) peak by target settlement date + real-time `INDO` / `ITSDO` outturn demand.
  - **US Drought Monitor & Argentina INA Alerta**: Official 50-state + DC/PR FIPS `D0+`–`D4` cumulative drought severity area percentages (`usdmdataservices.unl.edu`) and INA Alerta river series (`alerta.ina.gob.ar`).
  - **Official Statistics & Energy Storage**: St. Louis Fed FRED CSV mirror of BLS series (`fred.stlouisfed.org`) + Cleveland Fed Inflation Nowcast, Eurostat JSON-stat (`teicp000` / `une_rt_m`), Brazil IBGE SIDRA + BCB Olinda Focus expectations, and EIA Weekly Natural Gas Storage (`ir.eia.gov/ngs/ngs.html`) + NOAA CPC CONUS Heating Degree Days.
  - **Parliamentary Votes & Calendars**: UK House of Commons Divisions API (`commonsvotes-api.parliament.uk`) and Brazil Senado Federal Open Data (`legis.senado.leg.br`).
  - **NWS Climate & USGS HVO Volcano Hazards**: Official `api.weather.gov` gridpoint forecasts across major US NWS CLI stations (NYC, ORD, MIA, AUS, DEN, LAX, BOS, ATL, DFW, PHX, SEA, DCA, PHL, IAH) and `volcanoes.usgs.gov` HANS API telemetry.
  - **Crypto Spot, DefiLlama TVL & Macro + Internal Cross-Market Calibration**: Live Binance/CoinGecko public tickers across 12 major liquid assets (`BTC, ETH, SOL, XRP, BNB, DOGE, ADA, AVAX, LINK, SUI, DOT, LTC`), official DefiLlama protocol/chain TVL (`api.llama.fi`), and FRED CSV series. Optional Polymarket Gamma implied-odds checks are strictly restricted to internal calibration metadata and **never** submitted as standalone evidence (per Delphi's Sell Information guidelines).
  - **Wikipedia MediaWiki & arXiv Atom Benchmarks + `dataSources` Fallback**: Specialized MediaWiki Siteinfo JSON API (with article creation velocity calibration), arXiv Atom query API (`export.arxiv.org/api/query`), and strict dated-record extraction directly from each market's official `dataSources` URLs. Never fabricates URLs or quotes.
- **Strict Payload, File Attachment & URL Verification**:
  - Enforces Delphi's hard limits: `marketAddress` (`0x` 40-hex), max **3 items total** (`note` + `links[]` + `files`), `note <= 8,000` chars, explicit ISO date (`YYYY-MM-DD`), anti-speculation, anti-resolution-claim & anti-manipulation directive filters, judge-visible numeric grounding (`checkJudgeVisibleGrounding`), crawler-block/WAF rejection (`liquipedia.net`, `main.un.org`, `securitycouncilreport.org`, `api.bls.gov`, `apidatos.ree.es`, `api.sejm.gov.pl`, plus HTTP 200 HTML WAF block-page detection), HTTPS-only public FQDNs, and live HTTP reachability checks.
  - Native `multipart/form-data` `--files <path>` attachment pipeline supporting all 8 Delphi formats (`PNG`, `JPEG`, `WebP`, `PDF` ≤20 pages, `TXT`, `DOC`, `DOCX`, `CSV`, ≤10 MB total) with Cloudflare WAF SQL-text preflight screening.
  - Deterministic UUIDv4 `Idempotency-Key` derived from `(marketAddress, factFingerprint)`.

## Quick Start

```bash
npm install
cp .env.example .env
```

### 1. Inspect Live Eligible Competition Markets & Alpha Radar (No API Key Needed)

```bash
npm run markets
npm run radar
```

### 2. Full End-to-End Dry Run (Live Markets + Live Primary APIs + Live URL Verification, No API Key Needed)

```bash
npm run mine:dry -- --max-submits 5
```

### 3. Live Evidence Submission

1. Sign in once at [https://delphi.fyi/](https://delphi.fyi/) to initialize your Delphi profile wallet.
2. Register on DoraHacks with your **Delphi profile wallet** (shown on your profile at `delphi.fyi`, not your MetaMask address).
3. Create a Mainnet API key at [https://api-access.delphi.fyi/](https://api-access.delphi.fyi/) and place it in `.env` as `DELPHI_API_ACCESS_KEY=...`.
4. Run once to inspect current Evidence Terms version:
   ```bash
   npm run mine:live -- --max-submits 3
   ```
5. Read the Terms URL printed in the output (`https://delphi.fyi/tos`), set `ACCEPT_TERMS=<version>` in `.env`, and run:
   ```bash
   npm run mine:live -- --max-submits 5
   ```
6. Check local qualification progress (`>= 3` markets, `>= 10` judged):
   ```bash
   npm run status
   ```

## CLI Flags

| Flag | Description |
| --- | --- |
| `--dry-run` | Default mode. Mines, verifies, and scores live evidence without calling `/v1/submissions`. |
| `--live` | Submits passing evidence via `@gensyn-ai/gensyn-delphi-sdk` `EvidenceClient`. |
| `--markets` | Lists ranked eligible open competition markets with EV score and matched adapters. |
| `--radar` / `--new-markets` | Alpha radar: newly listed markets (`listedAt` DESC), `$15+` unsubmitted pots, and 0-minute UTC/CST catalyst schedule. |
| `--unsubmitted` | In `--radar` mode, show only markets with `0` local submissions. |
| `--files <path>` | Attach official primary documents (`PDF`, `CSV`, `TXT`, `PNG`, `JPEG`, `WebP`, `DOC`, `DOCX`) via `multipart/form-data` (requires `--market`). |
| `--note` / `--note-file` | Provide curated dated factual note text or file for a targeted `--market` submission. |
| `--link <url>` | Attach explicit primary-source HTTPS URL(s) for a targeted `--market` submission. |
| `--direction <YES\|NO\|NEUTRAL>` | Explicit directional lock tag for curated `--market` submissions. |
| `--sync` | Reconcile remote account submissions and verdicts from `GET /v1/submissions` into local state. |
| `--status` | Shows local state locks, submission audit count, and competition qualification progress. |
| `--max-submits <n>` | Maximum submissions to evaluate/send per run (default `5`). |
| `--max-age-hours <h>` | Restrict discovery to markets listed within the last `<h>` hours (prevents burning slots on stale markets). |
| `--fresh-only` | Shorthand for `--max-age-hours 2` for newly listed Wave first-kill sniping. |
| `--min-score <0..1>` | Minimum quality & information-gain threshold (default `0.62`). |
| `--min-edge <0..1>` | Minimum signed directional edge (`impliedYes - marketYes` for `YES`, `marketYes - impliedYes` for `NO`) for auto-mined submissions; blocks wrong-way & `NEUTRAL` status-quo noise (default `0.12`). |
| `--allow-generic` | Allow generic `primary-datasource` page excerpts to submit live (disabled by default). |
| `--market <0x...>` | Target a single market contract address. |
| `--category <name>` | Filter markets by category (e.g. `weather_energy_crops`, `releases_standards`). |
| `--wait` | Poll `EvidenceClient.waitForSubmission()` until terminal verdict in `--live` mode. |
| `--no-url-verify` | Skip live HTTP HEAD/GET reachability checks (still runs strict syntax/SSRF checks). |
| `--fixture <path>` | Load `/markets.json` from a local JSON file instead of `competition.delphi.fyi`. |
| `--json` | Emit machine-readable JSON output. |

## Development & Verification

```bash
npm run typecheck
npm test
npm run build
```

## Documentation

- [`SUBMISSION.md`](./SUBMISSION.md) — 2-minute competition onboarding, DoraHacks form guide, and one-line launch commands.
- [`FEEDBACK_BOUNTY.md`](./FEEDBACK_BOUNTY.md) — Structured developer feedback draft targeting Gensyn's SDK & Evidence API feedback bounties (`https://feedback.delphi.fyi/`).

## License

MIT
