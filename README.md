# Crash AI

Statistical intelligence for crash games. Analytics only — Crash AI is not a bookmaker, never takes bets, and never promises outcomes.

**Initial supported game:** Aviator. JetX and Spaceman are planned.

## Project structure

- `index.html` — homepage (hero, platform directory, games directory, analytics preview, how it works, pricing, trust, footer)
- `analytics.html` `games.html` `how-it-works.html` `pricing.html` `about.html` — product pages
- `login.html` `get-started.html` `contact.html` — account and contact (account system arrives in a later milestone)
- `privacy.html` `terms.html` `responsible-use.html` — legal and trust pages
- `assets/css/tokens.css` — design tokens (colour, type, spacing, radii) — single source of truth
- `assets/css/main.css` — reusable components and layout built on the tokens
- `assets/js/site.js` — navigation, active-link marking, and the SVG chart renderer
- `assets/img/` — brand mark and favicon
- `data/sample/` — clearly labelled sample data used for interface demonstration

## Design system

Dark-first interface: deep navy `#0B1020` base, `#111827` / `#182235` surfaces, emerald `#10B981` for actions and positive data, gold `#D6AE55` reserved for premium accents. Inter for UI text. All colours, radii, spacing and shadows live in `tokens.css` and must be consumed via CSS variables.

## Honest-data rules

- Sample data is always labelled "Sample" and never presented as live results.
- No platform is marked Connected or Live until an authorized connection is verified.
- Every published statistic carries its sample size and time period.
- Missing statistics are marked missing, never silently estimated.

## Architecture roadmap (later milestones)

User authentication · multiple bookmakers · multiple game providers · authorized API integrations · WebSocket feeds where supported · background data collection · historical results storage · statistical analysis service · subscription management · admin controls. API credentials stay server-side, never in frontend code.

## Deployment

Static site, deployed on Vercel (clean URLs enabled in `vercel.json`).

## Monitoring engine (Set 2)

- `db/schema.sql`, `db/analytics.sql`, `db/seed.sql` - Postgres schema, analytics refresh and seed data (Neon via Vercel).
- `collector/` - background collection worker: authorized-feed adapters (SportyBet, 1xBet, Bet9ja) plus a clearly labelled **demo test feed**, validation, UTC timestamp normalization, duplicate detection, retry/reconnect via scheduled runs, restart recovery, connection history and error logging.
- `.github/workflows/monitor.yml` - runs the worker every 5 minutes, independent of user sessions, with self-healing state.
- `api/monitoring.js` + `monitoring.html` - admin Monitoring Control Center (admin-key gated; credentials encrypted AES-256-GCM, audit-logged).
- Honest statuses: Connected / Syncing / Disconnected / Awaiting Authorization / Not Connected / Demo Data. Real bookmakers show Awaiting Authorization until an authorized data source is saved; nothing is simulated for them.


## Set 4 — GameData365 integration (real authorized data source)

GameData365's documented Data API (free plan) supplies real 1win Aviator rounds
to the same pipeline the demo feed uses. Key facts:

- **Source**: `GET https://api.gamedata365.com/v1/crash/live?game=aviator`,
  `X-API-Key` header. The key lives only in the environment variable
  `GAMEDATA365_API_KEY` (GitHub secret in production); it is never hardcoded.
- **Cadence**: the integration's `poll_interval_minutes` is 180, so the
  collector polls every 3 hours regardless of how often the scheduler ticks.
  After a failed attempt it retries at most every 30 minutes.
- **Budget**: a monthly counter (`provider_api_usage`) blocks collection before
  the provider's 300-request monthly allowance. Planned maximum is 240
  requests/30 days (`GAMEDATA365_MONTHLY_CAP`, clamped to at most 270).
  History downloads (10/day on Free) are never used.
- **Integrity**: every round keeps full provenance (provider, game, bookmaker,
  staleness, collection time) in `source_payload`; duplicates are prevented by
  the `(bookmaker, game, round_identifier)` unique index; timestamps are
  normalized to UTC; nothing is ever invented when the feed has no data.
- **Separation**: GameData365 data lives under bookmaker `1win` / source
  `gamedata365` with `verification = 'verified'`; the demo feed stays on
  bookmaker `test-feed` with `verification = 'demo'`. Analytics are computed
  per bookmaker+game pair, so demo data never mixes into real analytics.
- **Commercial restriction**: until GameData365 grants written permission, the
  data stays in private storage and public exposure stays locked
  (`GAMEDATA365_DATA_PUBLIC=false`). The monitoring dashboard shows the lock
  state under "GameData365 — 1win Aviator".
- **Tests**: `scripts/selftest-gd365.js` (run by the workflow's self-test step)
  covers parsing of the real captured response, validation, UTC
  normalization, duplicate prevention, staleness, budget enforcement, auth and
  network failure handling, demo/real separation and restart safety.
