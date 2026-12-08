# Architecture & Phase Decisions

This file records `UNVERIFIED` checks, temporary assumptions for Section 8 open decisions, and implementation notes/deviations.

---

## Day-1 UNVERIFIED Checks

### 1. Official Playwright Docker base image with `arm64` support (Section 1)

- **Status:** **PENDING** — manifest verified, runtime boot unverified; must be booted on the arm64 host before deploy.
- **Notes:**
  - Registry tag/manifest check saw `mcr.microsoft.com/playwright:v1.65.2-noble` with `linux/amd64` and `linux/arm64` manifest entries (plus `mcr.microsoft.com/playwright:v1.65.2-noble-arm64`).
  - **Phase 1 history:** Phase 1 used `node:22-slim` because the Playwright base image download was too slow.
  - **Phase 2 base image:** Switched [Dockerfile](../Dockerfile) to `mcr.microsoft.com/playwright:v1.65.2-noble` matching `"playwright": "1.65.2"` in `package.json`, running as non-root `USER pwuser` with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` during `npm ci`.
  - **Bundled Node runtime:** Verified inside `mcr.microsoft.com/playwright:v1.65.2-noble`: `node -v` is `v26.14.0` (different from Phase 1's `v22.23.5`).
  - **arm64 boot check (2026-12-04): deferred to the real arm64 host; not run locally.** A `buildx` build of the runtime image for `linux/arm64` under QEMU emulation was started (tag `fetch-service-app:arm64-emu`) and then cancelled on the owner's instruction before it finished. No arm64 image was produced or kept, and no arm64 container was started, so there is **no emulated or real arm64 result**. The status above stays **PENDING**: the image must be built and booted on the real arm64 host (with `/healthz` returning 200 against its Postgres) before deploy. Do not read any claim in these docs as an arm64 boot result.
  - **Postgres base image:** Pinned to `postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d` (`PostgreSQL 16.16`).

---

## Section 8 Open Decisions (Temporary Assumptions Only — Owner Decides)

Per Section 0 rule 11, open decisions in Section 8 are not decided here; temporary assumptions are recorded below:

1. **Hosting target:** Assumed `linux/arm64` (`aarch64`) compatible container deployment; multi-arch image supports local development and ARM target hosts (arm64 runtime boot still pending).
2. **User-Agent contact & bot-info URL:** `.env.example` uses placeholder `BOT_INFO_URL=https://example.com/bot` and `User-Agent: NamekartFetch/1.0 (+<BOT_INFO_URL>)` until the owner provides the live contact URL/mailbox.
3. **`robots.txt` override:** Assumed no override (always obey `robots.txt`).
4. **Caller tokens:** Standalone per-caller hashed tokens stored in `fetch.api_tokens` and created via `scripts/create-token.ts` until/unless a shared token issuer is chosen.

---

## Phase 1 Implementation Notes & Deviations

- **Static-only `POST /v1/fetch` in Phase 1:** `POST /v1/fetch` was initially wired for `mode: "static"` only.
- **`safe-fetch.ts` written from scratch:** No `reference/` files were present, so `src/fetch/ssrf.ts` and `src/fetch/safe-fetch.ts` were implemented from scratch.
- **Test-only connector/DNS hooks for offline testing:** Production `ssrf.ts` (`vetUrl` / `isBlockedIp` / `isBlockedHostname`) is completely unmodified and strictly enforces `http:`/`https:`, ports `80`/`443`, no URL credentials, and blocks all private/loopback/CGNAT/link-local/metadata ranges. `safe-fetch.ts` accepts an optional, code-only `SafeFetchTestHooks` parameter (`dnsLookup` and `createDispatcher`) passed in code by tests/demo only and **never** read from `process.env` or runtime config.

---

## Phase 2 Implementation Notes & Decisions

- **Chromium `/dev/shm` and memory limit:** `docker-compose.yml` configures `mem_limit: 3g` and `shm_size: 512m` on `app` without `--disable-dev-shm-usage`.
- **Chromium sandbox:** Launched without `--no-sandbox`, `SYS_ADMIN`, privileged mode, or disabled seccomp profile.
- **HTTPS proxy vetting (`src/fetch/proxy.ts`):** HTTPS requests are vetted at `CONNECT` time on `host:port`. Because TLS traffic is encrypted end-to-end between Chromium and the destination server, the local filtering forward proxy validates the `CONNECT` authority (`host:port`), enforces ports `80`/`443`, rejects credentials, resolves all A/AAAA DNS records via `vetUrl`, rejects if any IP is blocked, and opens the upstream TCP socket directly to `vetted.pinnedIp`.
- **Defense in depth against browser DNS/loopback bypass:** Chromium is launched with `--proxy-server=http://127.0.0.1:<port>`, `--proxy-bypass-list=<-loopback>`, `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1`, and `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` so Chromium cannot bypass the proxy for loopback targets or resolve DNS itself.

---

## Phase 3 Implementation Notes & Decisions

- **`noise.ts` and `diff.ts` written fresh:** No `reference/noise.js` or `reference/diff.js` files were provided, so both modules were written from scratch (`src/fetch/noise.ts`, `src/fetch/diff.ts`).
- **Additive snapshot migration:** Added `migrations/002_fetch_snapshots.sql` in the `"fetch"` schema (`snapshots`, `screenshots`, `caller_rate_windows`, `caller_daily_renders`). P32's `signals` schema will use `003_signals_schema.sql` in Phase 5.
- **`robots.txt` caching, failure, redirect, and sub-resource policy (`src/fetch/robots.ts`):**
  - Positive (`200` parsed rules, `404`/`410` allow) entries are cached in memory for 24 h; `5xx`, `429`, `401`/`403`, or network/timeout errors fail **closed** (`robots_disallowed`) with a 5-minute negative cache.
  - Because the `robots.txt` cache is in memory, it **resets on container restart**.
  - **Redirects & sub-resources:** `robots.txt` is re-checked on **every redirect hop's origin** in both `static` mode (`safeFetchStatic`) and `render` mode (`context.route` for document/navigation requests including frames/redirects). Non-navigation sub-resources (CSS, scripts, images, fonts, XHR/fetch on an already-allowed document) are not blocked by `robots.txt` so legitimate pages render faithfully, while **all** sub-resources remain gated by Layer 2 SSRF vetting (`proxy.ts`) and the hard denylist.
- **Hard denylist (`src/fetch/robots.ts`, always enforced, no override):** Matches exact domain or any subdomain (`*.domain`):
  - **Social & professional networks:** `facebook.com`, `fb.com`, `instagram.com`, `threads.net`, `linkedin.com`, `x.com`, `twitter.com`, `tiktok.com`, `snapchat.com`, `reddit.com`, `pinterest.com`, `quora.com`
  - **Banks & payment portals:** `chase.com`, `bankofamerica.com`, `wellsfargo.com`, `citibank.com`, `citi.com`, `capitalone.com`, `americanexpress.com`, `paypal.com`, `hdfcbank.com`, `icicibank.com`, `sbi.co.in`, `onlinesbi.sbi`, `hsbc.com`, `barclays.co.uk`
  - **Government login portals:** `login.gov`, `irs.gov`, `ssa.gov`, `usajobs.gov`, `gov.uk`, `service.gov.uk`, `uidai.gov.in`, `incometax.gov.in`, `my.gov.au`, `canada.ca`
- **Rate limiting (`src/fetch/rate-limit.ts`):**
  - Per-caller `requests_per_minute` and `render_budget_per_day` are enforced atomically in **Postgres** (`"fetch".caller_rate_windows`, `"fetch".caller_daily_renders`), not in memory.
  - Global per-target-domain politeness (`2000 ms` minimum interval across all callers, plus `Crawl-delay` and `Retry-After`) sleeps up to `2 s` when the required wait fits within `2000 ms` and the remaining request timeout, and returns `429 rate_limited` with `Retry-After` otherwise. Rate-limit sleeps always run **before** acquiring a browser pool slot, and the wait time is deducted from the request's overall timeout budget.
- **Snapshot & raw HTML per-record size caps (`src/fetch/storage.ts`):**
  - Stored `snapshot` text is capped at **2 MB** uncompressed (`2,097,152` bytes, matching the extracted text cap) before gzip compression.
  - Stored `raw_html` is capped at **5 MB** uncompressed (`5,242,880` bytes) before gzip compression; if raw HTML exceeds 5 MB, it is truncated to 5 MB at UTF-8 character boundaries before compression, and raw HTML is only stored when both `snapshot_key` and `include: ["html"]` are supplied (retained 7 days).
- **WebP screenshots:** Captured natively via Chromium CDP `Page.captureScreenshot({ format: 'webp', quality: 85, clip })` with full-page height capped at `8000` px and saved to `/data/shots` (no extra npm dependency).

---

## Phase 4 Implementation Notes & Decisions

- **Denylist review:** `HARD_DENYLIST_DOMAINS` kept as seeded in Phase 3 for now; owner will revisit before deploy.
- **Prometheus `/metrics` implementation (`src/shared/metrics.ts`):** No external observability preset docs were provided, so `/metrics` implements standard Prometheus text exposition (`text/plain; version=0.0.4; charset=utf-8`) with zero new npm dependencies (Section 4). Labels are strictly bounded by fixed allowlists (`mode_used`, `outcome`, `error_code`, `layer`) so hostnames, URLs, caller names, tokens, and `DATABASE_URL` never appear in `/metrics`.
- **`/metrics` authentication & exposure:** `GET /metrics` requires `Authorization: Bearer <METRICS_TOKEN>` (`METRICS_TOKEN` read in `src/config.ts` only, verified in constant time via `crypto.timingSafeEqual`, failed closed when unset, never logged). The server (`src/server.ts`) refuses to start if `METRICS_TOKEN` is missing or empty, and `docker-compose.yml` requires `METRICS_TOKEN`, `POSTGRES_PASSWORD`, and `FETCH_DB_PASSWORD` via `${VAR:?message}` with no dev defaults (placeholders live in `.env.example` only). `/metrics` **must not be exposed through the public proxy** (internal Prometheus scrape only; also documented in [egress-rules.md](./egress-rules.md)).
- **`GET /v1/usage`:** Protected by caller Bearer token and strictly scoped to `request.caller.callerName` (current UTC minute/day counters + cumulative `"fetch".fetch_logs` totals).

---

## Phase 5 Implementation Notes, Privacy & UNVERIFIED Assumptions (P32)

- **XML parser package (`fast-xml-parser@5.12.1`):**
  - Installed with exact pinned version `5.12.1` (no `^` or `~`). Maintainer: `amitgupta <amitgupta.gwl@gmail.com>`. `npm audit --omit=dev` reported `0` production vulnerabilities (`devDependencies` `vitest` / `@vitest/mocker` / `tinypool` reported advisories requiring breaking `vitest@5`).
  - Configured with `processEntities: false` (disables entity expansion and DTD entity processing), `ignoreDeclaration: true`, `ignorePiTags: true`, `parseTagValue: false` (preserves leading zeros in CIKs), and `maxNestedTags: 64`.
  - Pre-parse guards explicitly reject any XML containing `<!DOCTYPE` or `<!ENTITY`, and enforce an oversized payload cap of **`10 MB` (`10,485,760` bytes, `FORM_D_XML_MAX_BYTES`)** in both `parser.ts` and `edgar-client.ts`.
- **Database roles, `MIGRATION_DATABASE_URL`, and `signals` schema (`migrations/003_signals_schema.sql`):**
  - Migrations run **only** via `scripts/migrate.ts` using `MIGRATION_DATABASE_URL` (separate owner role, e.g. `POSTGRES_USER`, never passed to or read by the running `app`). `src/server.ts` does not call `runMigrations` and does not read `MIGRATION_DATABASE_URL`.
  - Runtime services use separate unprivileged roles `fetch_app` (`"fetch"` schema) and `signals_app` (`"signals"` schema). Neither runtime role has `SUPERUSER`, `CREATEDB`, `CREATEROLE`, or `CREATE` privileges on the database or any schema, and role/schema bootstrap in `scripts/migrate.ts` (`ensureRuntimeRolesAndSchemas` / `grantRuntimeSchemaPrivileges`) + `docker/postgres-init/01-init-roles.sh` is idempotent so upgrades work on the existing `pgdata` volume without data loss.
- **SEC EDGAR client policy (`src/p32/edgar-client.ts`):**
  - Single-process token-bucket limiter enforces a **hard code cap of `3 req/s` (`SEC_HARD_MAX_RPS = 3`, minimum `334 ms` interval, retries and redirect hops included)**. `SEC_MAX_RPS` in config can lower the rate below `3` but never raise it above `3`.
  - `SEC_USER_AGENT` is read exclusively from config/env and must contain a monitored contact email address; `EdgarClient` refuses to issue any request without it and never invents an address.
  - Only `https://www.sec.gov` and `https://data.sec.gov` (default HTTPS port, no credentials) are allowed; redirects off those hosts are refused.
  - HTTP `404` on `form.YYYYMMDD.idx` skips cleanly (weekends/holidays); HTTP `403`/`429` triggers a shared `10-minute` (`600,000 ms`) pause and exponential backoff.
- **Personal data stored & retention (`signals.funding_related_persons`):**
  - Public Form D filings include issuer executive officer, director, and promoter names, roles, and addresses. Per Section 0 rule 5 (minimisation), `parser.ts` and `signals.funding_related_persons` extract and store **only public filing `name` and `roles` (`text[]`)**, discarding all street/mailing/ZIP addresses and private contact details. Neither raw XML nor personal names are written to logs.
  - Retention: `funding_related_persons` rows are linked via `ON DELETE CASCADE` to `signals.funding_events` and are retained for the lifetime of the public SEC filing record in `signals.funding_events` (owner may set a fixed P32 archival TTL later in Section 8). **Superseded by [decision 128](./decisions/128-related-person-retention.md):** names are deleted after 90 days (configurable), and personal addresses are never stored.
- **SEC assumptions (checked via approved 5-request live SEC check on `2026-12-01`, `scripts/live-sec-check.ts`):**
  - `form.YYYYMMDD.idx` fixed-width format, header separator, `YYYYMMDD` dates, `D`/`D/A` extraction: **VERIFIED** (`4,784 / 4,784` rows parsed with `0` unparsed lines on `form.20261201.idx`; `D = 214`, `D/A = 77`).
  - `primary_doc.xml` path consistency: **VERIFIED (3/3)** on the sampled `2 D` + `1 D/A` filings (all returned HTTP `200`; `0` `-index.json` fallbacks were needed, so live `-index.json` directory shape remains untested until a non-`primary_doc.xml` filing triggers it).
  - Form D XML schema tags (`KNOWN_ROOT_KEYS` / `KNOWN_ISSUER_KEYS` / `KNOWN_OFFERING_KEYS`): **CHANGED** — in all 3 live filings (`0002165286-26-000001`, `0002165367-26-000001`, `0002091770-26-000002`), `<signatureBlock>` is nested inside **`<offeringData>`** (`offeringData.signatureBlock`), whereas our synthetic fixtures placed it at `<edgarSubmission>` root. All other parsed fields (`submissionType`, `primaryIssuer`, `yearOfInc.value`, `revenueRange`, `federalExemptionsExclusions.item`, `dateOfFirstSale`, `offeringSalesAmounts`, `investors`, `previousAccessionNumber`, `relatedPersonsList`) matched and populated cleanly. Multi-issuer and `aggregateNetAssetValueRange` shapes were not present in the 3 sampled filings.
  - Vehicle tagging (`isFund` / `looksLikeInvestmentVehicle`): **CHANGED (observation)** — two sampled filings had `industryGroup = "REITS and Finance"`, `exemptions = ["06b", "3C.7", "3C"]`, and `Master REIT` in their company names, yet neither flagged `isFund` (`Pooled Investment Fund` only) nor `looksLikeVehicle` (missing `reit` / `master` keywords and `3C`/`3C.7` exemptions).
  - See `Live SEC Format Verification (Phase 9 Pre-Phase-10 Check)` below for the required code changes (not yet applied).

---

## Phase 6 Implementation Notes, Collector Safeguards & Retention Decisions (P32)

- **Related-person data retention decision:** **KEEP WITH FILING FOR NOW, REVISIT BEFORE DEPLOY.** `signals.funding_related_persons` rows (`name` and `roles` only, no addresses) remain linked via `ON DELETE CASCADE` to `signals.funding_events` and are never deleted independently until pre-deploy owner review. **Superseded by [decision 128](./decisions/128-related-person-retention.md)** (retention period, `raw_xml` redaction, addresses never stored).
- **Cross-process SEC rate limiting (`src/p32/edgar-client.ts`, `migrations/004_signals_p32_collector_state.sql`):**
  - Every network-capable `EdgarClient` **requires** `createPgSecRateGate(signalsPool)` backed by `pg_advisory_xact_lock` on `"signals".sec_rate_limit_state`. The slot (`next_slot_at`) or shared `403`/`429` `pause_until` is reserved in a short `<2 ms` DB transaction and Node sleeps strictly **outside** the transaction so pool connections are never held idle.
  - `signals_app` holds strictly `SELECT, UPDATE` privileges on `"signals".sec_rate_limit_state` (no `INSERT` or `DELETE`); `fetch_app` has zero privileges on the `"signals"` schema.
  - `src/server.ts` and route handlers must never import or instantiate `EdgarClient`; only P32 collector/CLI flows talk to SEC.
- **Migration-before-app deploy order (`scripts/migrate.ts`, `src/server.ts`):**
  - The `migrate` service (`docker compose --profile migrate build migrate`, then `docker compose --profile migrate run --rm migrate` / `scripts/migrate.ts` using `MIGRATION_DATABASE_URL`; build first, a stale `migrate` image silently skips a new migration) **must run before starting `app`** on every deploy and schema upgrade.
  - At startup, `src/server.ts` verifies `LATEST_SCHEMA_MIGRATION` (`004_signals_p32_collector_state.sql` when this was written in Phase 6; it advances with every migration and is `012_fetch_logs_robots_too_large.sql` now) is present in `"fetch".schema_migrations` and fails fast with a sanitized error if missing or outdated.
- **Single-collector locking, dedupe & weekly reconciliation safety (`src/p32/collector.ts`, `src/p32/dedupe.ts`):**
  - `collectDays` and `reconcileWeeklyIndex` acquire a session-level `pg_try_advisory_lock`; any concurrent collector exits cleanly with zero writes.
  - Orphan `D/A` filings create an explicit `orphan_amendment = true` root stub that never counts as a new event (`countNewNonFundEvents` excludes `orphan_amendment`, `D/A`, `is_fund`, and `deleted_in_sec_index`), and is promoted cleanly (`ON CONFLICT DO UPDATE ... WHERE orphan_amendment = true`) if its root `D` arrives later.
  - Partial fetch/parse failures leave the missing accession out of `"signals".funding_events` so the next run retries it automatically, and `verifyIndexVsDbCounts` reports any index-vs-DB count mismatch rather than passing silently.
  - Weekly reconciliation never deletes rows: it aborts without flagging anything (recording the abort in `"signals".collector_runs`) if the index fetch fails, is empty, is truncated, or would flag `> 5%` of active in-window filings; if a previously flagged filing reappears, `deleted_in_sec_index` and `deleted_detected_at` are cleared.
- **Phase 6 offline status:** Phase 6 remains offline-only using synthetic fixtures (still **UNVERIFIED** against live `sec.gov` rebuild indexes until explicit owner approval for live SEC calls).

---

## Phase 7 Implementation Notes, Query Isolation, CSV & Backfill (P32)

- **Dedicated read-only role `signals_ro` (`SIGNALS_RO_DATABASE_URL`, `migrations/005_signals_readonly_views.sql`):**
  - The running HTTP server (`app`) connects to `"signals"` exclusively via **`signals_ro`** (`NOSUPERUSER NOCREATEDB NOCREATEROLE`, `search_path = "signals"`, `statement_timeout = '5s'`).
  - `signals_ro` holds `SELECT` **strictly on three safe views ONLY**: `"signals".funding_rounds_v`, `"signals".funding_events_public_v`, and `"signals".collector_status_v`.
  - None of those views expose `raw_xml`, `"signals".funding_related_persons`, or `"signals".sec_rate_limit_state`. `collector_status_v` scrubs any `postgres(ql)?://` URIs from `error_summary` in SQL (`regexp_replace`) in addition to TypeScript `sanitizeErrorMessage`.
  - `signals_ro` has zero `INSERT`/`UPDATE`/`DELETE` privileges, zero access to base `"signals"` tables, and zero access to `"fetch"`. `fetch_app` remains isolated with zero `"signals"` access.
- **Per-token scopes & Query API limits (`src/shared/auth.ts`, `src/p32/routes.ts`, `scripts/create-token.ts`):**
  - `"fetch".api_tokens` adds `scopes TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[]`. Existing tokens default to `'{}'` and receive `403 forbidden` on all P32 query endpoints until explicitly granted `signals:read` (`/v1/funding-events*`, `/v1/companies/:cik/events`) or `signals:ops` (`/v1/collector/status`) via `scripts/create-token.ts --scopes ...`.
  - Related-person names and `raw_xml` are **never** returned in any Phase 7 API JSON or CSV response.
  - All P32 endpoints enforce existing per-caller rate limits (`usageLimiter.consumeRequest`) and parameterized `$1..$n` SQL (`q` search escapes `\`, `%`, `_` before `ILIKE ... ESCAPE '\'`).
  - `GET /v1/funding-events` (JSON and `Accept: text/csv`) excludes both declared funds (`exclude_funds=true` default) and investment vehicles (`looks_like_vehicle = true`) by default; callers may pass `include_vehicles=true` to include rows with `looks_like_vehicle = true`.
  - JSON `limit` max = `100`; `Accept: text/csv` max = **`MAX_CSV_ROWS = 1000`**, setting response header `X-Truncated: true` when more than `1000` rows match (otherwise `X-Truncated: false`). CSV cells starting with `=`, `+`, `-`, `@`, `\t`, or `\r` are prefixed with `'` before RFC 4180 quoting.
- **Resumable backfill (`src/p32/collector.ts` `runBackfill`, `scripts/backfill-p32.ts`):**
  - Shares `pg_try_advisory_lock(70320002)` and `createPgSecRateGate(signalsPool)` (`<= 3 req/s`). A day is skipped only when stored non-orphan rows in `"signals".funding_events` match the day's index count (`verifyIndexVsDbCounts`); partially ingested days are re-checked and only missing accessions are fetched.
- **Dev-only Postgres host port override (`docker-compose.yml` vs `docker-compose.dev.yml`):**
  - Production [docker-compose.yml](../docker-compose.yml) exposes **no** database port on the host and uses **`docker-compose.yml` only** (never include `docker-compose.dev.yml` in production). [docker-compose.dev.yml](../docker-compose.dev.yml) maps `"127.0.0.1:${POSTGRES_PORT:-15432}:5432"` strictly on loopback for local host tests/demos.

---

## Phase 8 Implementation Notes, Domain Verification Rules & Patterns (P32)

- **Scope & SEC live check status (`VERIFIED` for daily index, `primary_doc.xml`, and submissions JSON shape; NO company website fetches executed):**
  - Phase 8 domain verification and tests stayed strictly **offline only** using synthetic fixtures and throwaway DBs (zero real company website calls).
  - The approved 5–8 request live SEC check executed on `phase-9` (`scripts/live-sec-check.ts`, `5` HTTP calls against `2026-12-01`); see section below.
- **Tech industry-group scope (`src/p32/domain-verify.ts`):**
  - Targets `NOT is_fund`, `NOT orphan_amendment`, `NOT deleted_in_sec_index`, `COALESCE(domain_source, '') <> 'manual'`, where `industry_group` is one of: `Other Technology`, `Technology`, `Computers`, `Telecommunications`, `Semiconductors`, `Electronics`, `Biotechnology`.
- **Fetch path, mode, token & caps:**
  - Every candidate website fetch goes strictly through `POST /v1/fetch` with `mode: "static"` (no render fallback in Phase 8) using a dedicated `'p32'` caller token (`allowed_modes: ['static']`, created via `scripts/create-token.ts`).
  - **Safety guard (`BOT_INFO_URL`):** `verifyCompanyDomains` (`assertValidBotInfoUrlForDomainVerify`) refuses to run or make any live website request whenever `BOT_INFO_URL` is unset, invalid, or contains placeholder `example.com`.
  - **Temporary `BOT_INFO_URL` note:** For initial Phase 10 verification, `BOT_INFO_URL` points to `https://ujjwalkumarcs054-star.github.io/namekart-bot/` (`NamekartFetch/1.0 (+https://ujjwalkumarcs054-star.github.io/namekart-bot/)`), which uses a temporary personal GitHub Pages URL and personal contact email; it **must move to a company domain and company email before production**.
  - **Production egress & DNS64 requirement:** `64:ff9b::/96` (NAT64) remains strictly blocked in [src/fetch/ssrf.ts](../src/fetch/ssrf.ts), so the production host **must have direct IPv4 egress and a DNS resolver without DNS64**; otherwise IPv4-only company sites receive synthesized `64:ff9b::/96` `AAAA` records and are blocked by design. (In local dev only, [docker-compose.dev.yml](../docker-compose.dev.yml) sets `dns: [1.1.1.1, 8.8.8.8]` on `app`.)
  - **Robots sub-reasons & `unreachable` split (`src/fetch/robots.ts`, `migrations/011_fetch_logs_robots_reason.sql`, `migrations/012_fetch_logs_robots_too_large.sql`, `src/p32/domain-verify.ts`):**
    - Robots allow/deny and `fail_closed` behavior are unchanged; `"fetch".fetch_logs.robots_reason` records a bounded enum (`disallow_user_agent`, `disallow_wildcard`, `denylist`, `robots_http_401_403`, `robots_http_429`, `robots_http_5xx`, `robots_http_other`, `robots_timeout`, `robots_connection_error`, and, since migration 012 in the Phase 11 pre-review cleanup, `robots_too_large`) with zero free-text bodies or URLs.
    - `domain-verify` exposes `robotsByReason` and counts `robots_timeout` / `robots_connection_error` / `robots_too_large` under `unreachableCount` (`fetchOutcomesByCategory.unreachable`) separately from real robots disallows (`robotsBlockedCount` / `fetchOutcomesByCategory.robots`), while confidence classification remains unchanged (`none`).
    - **`POST /v1/fetch` error body gains an optional `robots_reason` field (deviation from spec §2.2, additive):** when the error is `robots_disallowed`, the JSON body is `{ "error": "robots_disallowed", "robots_reason": "<one of the bounded enum values>", "message": "..." }`. The field is omitted for every other error. It is a bounded enum value only (no URLs, bodies or free text), is also written to `"fetch".fetch_logs.robots_reason` (DB CHECK constraint enforces the enum), and is mirrored in the filtering proxy's 403 JSON body to Chromium. Existing consumers that only read `error` and `message` are unaffected. `src/p32/domain-verify.ts` ignores any `robots_reason` value outside the enum.
    - **SENIOR REVIEW REQUIRED (protected files touched, metadata plumbing only):** `src/fetch/proxy.ts` and `src/fetch/safe-fetch.ts` were edited, which CLAUDE.md lists as protected SSRF files. The owner approved keeping both edits but they must be reviewed by a senior before any deploy. What changed: (a) `proxy.ts` tags the hard-denylist block and robots-check failures with a `robotsReason` and adds `robots_reason` to the 403 JSON body; (b) `safe-fetch.ts` passes `'denylist'` as the reason on the redirect-hop denylist error and passes `response.statusCode` as `upstreamStatus` on the `blocked_by_site` error. No change to `ssrf.ts`, blocked IP ranges or hostnames, `vetUrl`, DNS pinning, port/scheme rules, redirect limits, byte caps, the bot-challenge detector, robots allow/deny behaviour, the hard denylist domains, or any browser sandbox/launch flag. (`browser-pool.ts` and `extract.ts` also changed, but only to carry the reason through `FetchServiceError`; extraction behaviour is untouched.)
    - **Accepted classifier heuristics (`classifyRobotsErrorReason` in `src/fetch/robots.ts`), covered by `tests/robots-reason-buckets.test.ts`:** (1) a `blocked_by_site` error on the robots.txt fetch is bucketed by its upstream status (401/403 -> `robots_http_401_403`, 429 -> `robots_http_429`, 5xx -> `robots_http_5xx`), defaulting to `robots_http_401_403` if no status is attached; (2) timeouts are detected by error code `timeout`, by `AbortError`/`TimeoutError` names, or by a regex on the error message; (3) any other failure on the robots.txt fetch, including decode failures, is bucketed as `robots_connection_error` and therefore reported as `unreachable` in domain-verify; (4) **updated in the Phase 11 pre-review cleanup:** a `too_large` error on the robots.txt fetch (over the 512 KB wire / 1 MB decompressed caps) now has its own bucket, `robots_too_large` (previously folded into `robots_connection_error`), and is still reported as `unreachable` in domain-verify. All of these still fail closed; the bucket only affects reporting.
  - **Senior-review item (`64:ff9b::/96`):** Optionally evaluate decoding the embedded IPv4 address inside RFC 6052 `64:ff9b::/96` addresses and applying IPv4 SSRF CIDR rules to the decoded IPv4 rather than rejecting the entire `64:ff9b::/96` range outright.
  - Candidate domains are derived strictly from company names (`normalized_name` -> at most **4** candidates: `.com`, `.ai`, `.io`, `.co`). **Related-person names are never used.**
  - Default cap of `50` `POST /v1/fetch` calls per run (`maxFetchCallsPerRun`); companies beyond the cap are recorded in `skippedDueToFetchCap`.
  - Code-only DNS pre-filter hook (`dnsLookup` in `DomainVerifyTestHooks`) is never read from env or config.
- **Verification confidence rules (`src/p32/domain-verify.ts`):**
  - **`verified`:** ONLY when domain comes from SEC `submissions` `website`/`investorWebsite` and the fetched page is HTTP 200 reachable and not parked/for-sale/placeholder, **OR** a company-name candidate page matches the company's name **and** at least one corroborating signal on the page (HQ city, HQ state code/name, or exact legal `company_name`).
  - **`guess`:** Company-name match on a reachable, non-parked page without any corroborating signal.
  - **`none`:** No name match (even if reachable and non-parked), parked/for-sale/placeholder, blocked, error, or unreachable. **Never stores a domain when confidence is `none` (`domain = NULL`, `domain_confidence = 'none'`).** Manually set rows (`domain_source = 'manual'`) are never overwritten.
- **Parked / for-sale / placeholder detection patterns (`src/p32/domain-verify.ts`, updated in Phase 9):**
  - **Marketplace/parking hosts (`PARKED_DOMAINS`, exact host or true subdomain `host === d || host.endsWith('.' + d)` ONLY — never substring match):** `sedoparking.com`, `sedo.com`, `bodis.com`, `hugedomains.com`, `dan.com`, `afternic.com`, `parkingcrew.net`, `above.com`, `domainmarket.com`, `buydomains.com`, `undeveloped.com`, `brandbucket.com`, `squadhelp.com`, `atom.com`, `godaddy.com`, `namecheap.com`, `dynadot.com`, `sav.com`, `domainagents.com`, `epik.com`, `porkbun.com`, `namesilo.com`, `efty.com`, `domainnamesales.com`, `uniregistry.com`.
  - **For-sale & parked text patterns (`FOR_SALE_PARKED_TEXT_PATTERNS`, always `none`):** `domain is for sale`, `this domain is for sale`, `domain name is for sale`, `may be for sale`, `buy this domain`, `buy now for`, `lease to own`, `inquire about this domain`, `make an offer on this domain`, `this domain has expired`, `this domain is parked`, `domain parked`, `parked by`, `parked free courtesy`, `courtesy of godaddy`, `sedo domain parking`, `related searches`, `get this domain`, `account suspended`, `welcome to nginx`, `apache2 ubuntu default page`, `apache2 debian default page`, `iis windows server`, `default web page`.
  - **Placeholder / coming-soon patterns (`PLACEHOLDER_TEXT_PATTERNS`, split from for-sale in Phase 9):** `website coming soon`, `site coming soon`, `coming soon`, `launching soon`, `page under construction`, `under construction`, `placeholder page`. Placeholder pages are **never `verified`** (even for `sec_submissions`); they yield **`guess`** (`sec_submissions_placeholder` / `name_candidate_placeholder`) if the page displays the company name, otherwise **`none`**.

---

## Live SEC Format Verification (Phase 9 Pre-Phase-10 Check)

Executed **once** via `npx tsx --env-file=.env scripts/live-sec-check.ts` against `targetDay = 2026-12-01` (`5` requests of `8` hard max; throwaway DB `fetch_test_c8f0e190` created & dropped cleanly; zero raw responses written to disk; zero related-person names printed):

- **Daily index (`form.20261201.idx`, 200 OK, `931,879` bytes): VERIFIED.** Fixed-width whitespace columns (`totalDataRows = 4784`, `unparsedLines = 0`, `113` distinct form tokens). Live Form D / D/A volume was **about 290 filings per day on `2026-12-01`** (`214` Form `D` + `77` Form `D/A` = `291`). Minor observation: multi-word SEC form names such as `SCHEDULE 13D` / `SCHEDULE 13G` split after the first whitespace token (`SCHEDULE`) in `formType`, with the suffix falling into `companyName`; does not affect `D` or `D/A` matching.
- **Form `D` / `D/A` `primary_doc.xml` URL & core parser fields (3/3 200 OK): VERIFIED.** All 3 filings (`2 D`, `1 D/A`) loaded directly at `primary_doc.xml` with `0` fallbacks; `storeParsedFormD` stored `4` rows (`2 D`, `1 D/A`, `1` orphan root stub) in the throwaway DB. `-index.json` fallback and `aggregateNetAssetValueRange` / multi-issuer `issuerList` variations were not exercised by this 3-filing sample (keep `UNVERIFIED` note for those rare paths).
- **Form D XML `<signatureBlock>` nesting: CHANGED (fixed on `phase-9`).** Live filings place `<signatureBlock>` inside `<offeringData>` (`offeringData.signatureBlock`), rather than top-level `<edgarSubmission>`. `'signatureBlock'` is now accepted in both `KNOWN_OFFERING_KEYS` and `KNOWN_ROOT_KEYS` in [src/p32/parser.ts](../src/p32/parser.ts).
- **Vehicle classification rules (`is_fund` vs `looks_like_vehicle`): CHANGED (fixed on `phase-9`).**
  - `is_fund` remains strictly as declared by the filing (`industry_group === 'Pooled Investment Fund'`).
  - `looks_like_vehicle` is `true` when company name matches `VEHICLE_KEYWORDS_RE`, **OR** `exemptions` include `3C`, `3C.1`, or `3C.7` (Investment Company Act Section 3(c) exclusions), **OR** `industry_group` is a REIT group (matches `\breits?\b`).
  - [migrations/007_reclassify_vehicles.sql](../migrations/007_reclassify_vehicles.sql) idempotently updates existing stored rows matching `3C`/`3C.1`/`3C.7` or REIT industry groups; `GET /v1/funding-events` (JSON & CSV) excludes `looks_like_vehicle` rows by default and supports `include_vehicles=true` to show them.
- **`data.sec.gov/submissions/CIK0002165286.json` (`200 OK`, `1,405` bytes): VERIFIED.** JSON contains string keys `website` (`""`) and `investorWebsite` (`""`) — both `website` and `investorWebsite` fields were empty in the sampled filing, confirming private Form D filers frequently leave SEC submission website fields empty (`empty_string`).

### Remaining Deferred Items
- **Weekly rebuild index verification:** Quarterly master/company rebuild index (`master.YYYYMMDD.idx` / full-index) remains unexecuted against live SEC (deferred until explicit owner approval for live scheduled runs).

---

## Phase 10 Implementation Notes, Scheduler & Internal Ops Alerting (P32)

- **Disabled by default & Compose isolation (`docker-compose.yml`, `scripts/p32-scheduler.ts`, `src/config.ts`):**
  - `P32_SCHEDULER_ENABLED` defaults to **`false`** everywhere (config, `.env.example`, Compose). When not `'true'`, `scripts/p32-scheduler.ts` logs one line and exits `0`.
  - Runs as a dedicated Compose service `p32-scheduler` under **`profiles: ["scheduler"]`** with **`restart: "on-failure:3"`**, so plain `docker compose up` never starts it. Verifies `LATEST_SCHEMA_MIGRATION` (now `012_fetch_logs_robots_too_large.sql`; it was `011_fetch_logs_robots_reason.sql` when this was written) before entering the loop.
  - **SEC collector ONLY (zero company website requests):** `src/p32/scheduler.ts` and `scripts/p32-scheduler.ts` never import or invoke `domain-verify.ts` or `/v1/fetch` (enforced by static import guard test). Domain verification stays a manual command until explicitly approved.
- **Schedule, catch-up & attempt spacing (`src/p32/scheduler.ts`):**
  - Daily 3-day SEC collector runs at `P32_SCHEDULER_DAILY_HOUR_UTC` (`6` / `06:00 UTC` default); weekly reconciliation runs on Sunday UTC at `P32_SCHEDULER_WEEKLY_HOUR_UTC` (`7` / `07:00 UTC` default).
  - **Startup catch-up:** When the last successful daily run (`status IN ('ok', 'skipped_404')`) is older than **24 hours** (or absent), triggers catch-up on startup.
  - **6-hour attempt spacing:** Never starts a daily run less than **6 hours** after the last daily attempt of any status (`ok`, `skipped_404`, `partial_failure`, or `aborted`), preventing tight restart/retry storms against SEC.
- **SEC 403 abort & permanent failure tracking (`src/p32/edgar-client.ts`, `src/p32/collector.ts`, `migrations/008_collector_permanent_failures.sql`):**
  - **3 consecutive HTTP `403` responses** in one run immediately abort the run, record `status = 'aborted'` with a sanitized reason in `"signals".collector_runs`, send one ops alert, and do not retry until the next scheduled window (>= 6h later).
  - Filing-specific failures (`FormDParseError`, `xml_too_large`, and `filing_not_found` after the `-index.json` fallback) increment `attempt_count` in `"signals".collector_filing_failures`; after `PERMANENT_FAILURE_MAX_ATTEMPTS = 3`, `permanent_failure` becomes `true` and future daily scans skip that accession (`reset-permanent-failures.ts` clears one accession or all). Timeouts, connection/DNS errors, `5xx`, `403`, and `429` never increment `attempt_count`.
  - [migrations/009_signals_index_day.sql](../migrations/009_signals_index_day.sql) and [migrations/010_signals_index_day_least.sql](../migrations/010_signals_index_day_least.sql) track `index_day DATE` on `"signals".funding_events` (preserving the **earliest** `index_day` via `LEAST(existing, new)` at both application and trigger levels) and expose it on `funding_events_public_v` / `funding_rounds_v`. `verifyIndexVsDbCounts` matches strictly on `index_day` (not `filed_date`), treats accessions stored under a different `index_day` as present (`other_index_day`, not missing) so duplicates across days never trigger `partial_failure`, and records `status = 'partial_failure'` (never plain `'ok'`) only on genuine mismatches.
  - Chained orphan promotion (`src/p32/dedupe.ts`): both real `D` and `D/A` filings replace any pre-existing `orphan_amendment = true` placeholder (`ON CONFLICT ... DO UPDATE WHERE orphan_amendment = true`) and atomically re-link `round_root_accession` across downstream descendants without ever double-counting a new `Form D` event.
  - Manual live SEC collection CLI (`scripts/collect-p32.ts --day YYYY-MM-DD --max-requests N`): consolidated CLI using `EdgarClient` with Postgres 3 req/s gate, `maxRetries: 0`, `abortOnAny403: true`, `maxConsecutive429BeforeAbort: 2`, and strict request cap.
- **Three-layer observability & internal ops alerting (`src/p32/alerts.ts`, `src/shared/metrics.ts`, `src/server.ts`, `src/p32/routes.ts`):**
  - **1. Run log & API (`collector_runs` / `GET /v1/collector/status`):** Records every run (success, failure, or abort) and exposes `recent_runs`, `permanent_failure_count`, and `recent_permanent_failures`.
  - **2. Prometheus `/metrics` (behind `METRICS_TOKEN`):** Exposes low-cardinality gauges `p32_collector_last_run_ok`, `p32_collector_last_success_timestamp_seconds`, `p32_collector_runs{run_type,status}` (gauge rather than counter because stored rows can be trimmed by retention), and `p32_collector_permanent_failures`.
  - **3. Optional Slack internal ops alert (`SLACK_ALERT_WEBHOOK_URL`):** Read in `src/config.ts` only; must be `https://hooks.slack.com/...` with no credentials (`5s` HTTP timeout). Treated as a secret (redacted by `sanitizeErrorMessage`, never logged, failure never fails the run). **This is strictly an internal ops alert for the service operator, never a customer notification.**
  - **Alert trigger policy:** Alerts fire **at most once per run** only when a daily run throws, aborts, or exceeds **`5%`** failed filings (`> 5%`; smaller partial failures show in `/v1/collector/status` and `/metrics` without paging Slack), on weekly reconciliation abort, or when no daily success occurred in **26 hours** (`SchedulerStaleTracker`). Payload includes only `environment` (`P32_ENVIRONMENT`), `run_type`, `status`, `counts`, and UTC `time` — zero company names, personal names, URLs, or stack traces. Stale alert deduplication is **in-memory**: a process restart resets that state and may emit one extra stale alert if the collector is still overdue.

---

## Test Infrastructure Notes (Phase 10 follow-up)

### Vitest on Windows: duplicate module instances (flake) and `vitest.config.ts`

- **Symptom:** intermittent failures in full host runs on Windows, always `instanceof` checks across modules: `tests/p32-scheduler-alerts.test.ts:447` (`expected +0 to be 1`) and `:658` (`expected false to be true`), and under stress also `tests/fetch-api.test.ts:288` (500 instead of 403) and robots-reason bucket assertions falling through to `robots_connection_error`. Single-file runs passed. Without any stress, roughly 2 of 5 full runs failed.
- **Cause:** installed Vite 7.3.8 on Windows resolves real paths with `fs.realpathSync` (keeps the casing it is given, e.g. `e:/...` from the lowercase working directory) until an async `net use` call finishes, then switches to `fs.realpathSync.native` (canonical `E:/...`). Files resolved before and after the switch get different module ids, so one file can load twice and classes such as `FetchServiceError`, `FormDParseError` and `EdgarClientError` no longer match `instanceof` across the copies. Production is not affected (compiled Node, no Vite). Linux is not affected.
- **Evidence (A/B with an artificial 300 ms delay of `net use` via a stub on `PATH`):** without the config, 5 of 6 full-suite runs failed (3 of 3 from the lowercase working directory, 2 of 3 with `--root E:/fetch-service`; the 6th run, truncated, was repeated with the dot reporter and passed). With `resolve.preserveSymlinks: true`, 0 of 6 failed (3 runs with a throwaway config outside the repo, then 3 runs with the repo `vitest.config.ts`; all 272/272). A fourth normal host run with the config also passed 272/272. The duplicated module ids themselves were not printed, so the mechanism is inferred from the Vite source plus this intervention result.
- **Fix:** repo-root `vitest.config.ts` sets `resolve.preserveSymlinks: true` (tests only; no new dependency, `vitest/config` ships with vitest). The earlier workaround of asserting on `err.name` instead of `instanceof` in `tests/robots-reason-buckets.test.ts` was reverted, because the classifier under test also relies on `instanceof`.

### Running the suite in the Playwright image (Linux)

- **Image:** `fetch-service-test` is the Dockerfile `builder` stage (dev dependencies, built `dist`, root user, `/app`). It contains no `tests/` or `migrations/` and no `.env` (`.dockerignore`), so those are mounted at run time. It is rebuilt whenever source changes (the runtime image is not changed):
  - Build: `docker build -q --target builder -t fetch-service-test e:/fetch-service`
- **Run (one throwaway container, no `--no-sandbox`, no privileged flags, source/tests/migrations/config/.env mounted read-only; Git Bash form, in PowerShell drop the leading `env MSYS_NO_PATHCONV=1`):**
  - `env MSYS_NO_PATHCONV=1 docker run --rm --network fetch-service_default --shm-size=512m --user pwuser -v "E:/fetch-service/src:/app/src:ro" -v "E:/fetch-service/tests:/app/tests:ro" -v "E:/fetch-service/migrations:/app/migrations:ro" -v "E:/fetch-service/vitest.config.ts:/app/vitest.config.ts:ro" -v "E:/fetch-service/.env:/app/.env:ro" fetch-service-test npx vitest run --silent --no-color --configLoader runner`
  - The container must join `fetch-service_default` so the `postgres` hostname resolves (the tests create and drop throwaway databases on the compose Postgres). `.env` is loaded by `loadTestDbUrls` in `src/config.ts` from `/app/.env`; it is never printed.
  - `--configLoader runner` is required because the default TypeScript config loader writes a temporary `vitest.config.ts.timestamp-*.mjs` next to the config, and `/app` is not writable by `pwuser` (without the flag the run fails with `EACCES` before any test starts).
- **Result (2026-12-03):** `RUN v3.2.7 /app`, `Test Files 14 passed (14)`, `Tests 272 passed (272)`, `Duration 15.44s`, exit code 0.
- **NOT DONE (2026-12-04):** The Playwright-image run was not repeated in the 2026-12-04 session (owner instruction: skip). The 2026-12-03 result above is the latest Linux-image run; it was not re-run after the follow-up checks of 2026-12-04 (scheduler suite re-runs on the host, docs/test coverage check, migrate idempotency run). **Superseded later on 2026-12-04:** the Playwright-image run was done in Phase 11 (274/274 passed, see the Phase 11 section below).

---

## Phase 11 Notes: Hardening Audit, Consumer Wiring, Metrics Report, Hand-over, Offline Soak

Branch `phase-11` (from `phase-10`; not merged to `main`). Offline only: **no live request of any kind** (no sec.gov, no company website). New documents: `docs/hardening-audit.md`, `docs/consumer-wiring.md`, `docs/metrics-report.md`, `docs/handover.md`.

### Senior-review list (in this order)
1. **`64:ff9b::/96` decode question** (`src/fetch/ssrf.ts`): still open, no change made; production still needs direct IPv4 egress and a resolver without DNS64.
2. **`robots_reason` plumbing in `src/fetch/proxy.ts` and `src/fetch/safe-fetch.ts`** (commit `8b236ff`, metadata only; owner approved keeping it). Must be reviewed before any deploy.
3. **Test child-process environment allowlist (mitigated in the Phase 11 follow-up; review the helper).** Eight test sites used to spread the whole `process.env` into child processes (`tests/diff.test.ts:187`, `tests/metrics-usage.test.ts:364`, `tests/p32-parser-dedupe.test.ts:633`, `tests/p32-pg-integration.test.ts:604`, `tests/p32-scheduler-alerts.test.ts:144`, `:163`, `:772`, `:800`). Because `loadTestDbUrls()` calls `process.loadEnvFile('.env')`, those children could read whatever `.env` holds (`METRICS_TOKEN`, `SEC_USER_AGENT`, `SLACK_ALERT_WEBHOOK_URL`, DB role passwords). All eight now call `buildChildProcessEnv()`, a small pure function added to **`src/config.ts`** (kept there because it is the only file allowed to read `process.env`; `src/config.ts` is on the security-sensitive list, so the senior reviewer should read it). It forwards only an allowlist of OS variables (`PATH`/`Path`, `PATHEXT`, `SystemRoot`, `windir`, `ComSpec`, `TEMP`, `TMP`, `TMPDIR`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `ProgramData`, `ProgramFiles`, `ProgramFiles(x86)`, `LANG`, `LC_ALL`, matched case-insensitively) plus the explicitly named test variables each test passes (fake DB URLs, a dummy `METRICS_TOKEN`, a fake `SEC_USER_AGENT` of `FetchServiceTest test-contact@example.invalid` for the two SEC-script cases, `P32_SCHEDULER_ENABLED=false`). `tests/child-env.test.ts` proves no application secret passes through. `.env` was not read. **Correction (pre-review cleanup):** the original audit counted eight explicit `...process.env` spreads but missed two spawn sites in `tests/p32-precision-csv.test.ts` that passed no `env` option at all, so the child silently inherited the whole parent environment. They now use `buildChildProcessEnv()` too, so all ten child-process spawn sites in the tests use the allowlist.
4. **`demo/soak-offline.ts` is a second token-creating code path (auth-adjacent; kept out of the runtime image in the Phase 11 follow-up).** Spec 2.1 says tokens are created only by `scripts/create-token.ts`; the soak tool inserts a temporary `soak-offline` row directly into `"fetch".api_tokens` (scopes `signals:read` and `signals:ops`, all modes, 600 rpm, large render budget) and deletes it at the end. It first lived in `scripts/`, which the Dockerfile compiles into `dist/` and the runtime stage copies, so it would have shipped. On owner instruction it was moved to `demo/`, which the Dockerfile never copies and `tsconfig.json` does not include (the typecheck config still covers it); the runtime image's `dist/` was checked and no longer contains it (see below). It remains a dev-only tool that needs a DB URL and `METRICS_TOKEN` in its environment and refuses non-loopback base URLs.

**Resolved, no longer on the list:** `.env.example` history. The owner inspected the three commits (`445d88c`, `7bce926`, `6144531`): every matched URL uses a `dev_*_change_me` placeholder. Recorded as "owner checked, placeholders only, no rotation needed" (this was not verified by me; I never read the file). No `.env` was ever committed, and no real-shaped Slack webhook or `nkf_` token exists in history or at `HEAD`.

### Decisions and assumptions recorded
- **Hardening is audit-only.** No change to `ssrf.ts`, `proxy.ts`, `safe-fetch.ts`, blocked ranges, robots behaviour or browser launch flags.
- **Consumer wiring is documentation only** (`docs/consumer-wiring.md`); who wires consumers (PR #205 and #194 owners) stays an open Section 8 decision. The static result shape `{url,status,headers,contentType,body,bytes}` exists only as an in-process `internal` field, not over HTTP; the dev DB has only `p32` and `p32-ops` tokens (no `signals:read` caller, no change-monitor token).
- **`npm audit --omit=dev` (read-only, approved):** `found 0 vulnerabilities`. No dependency was added or changed.
- **Chromium recycling proven offline** (`tests/fetch-api.test.ts`): page-count trigger (existing), age trigger (`recycleMs`) and timeout trigger (new), all with low thresholds injected through `BrowserPoolOptions`. No source change. The real 200-page / 30-minute behaviour under real Chromium load is **unmeasured**.
- **Soak part 2 (real sites) skipped by owner decision.** Real-site latency, memory under Chromium load and recycle behaviour under real traffic are **still unmeasured**; the memory numbers in `docs/metrics-report.md` are idle Node plus API traffic only, because every soak render probe was rejected before a browser slot was taken.
- **SSRF suite:** 190 cases in `tests/ssrf.test.ts`; the same `HOSTILE_CASES` table feeds the static, route and render-mode tests.
- **Playwright-image run done:** `fetch-service-test` image, source mounted read-only, `--user pwuser`, no `--no-sandbox`: 14 files, 274 tests passed. Host run: 274 tests passed. (Previous count 272; two recycle tests added.)

### Phase 11 follow-up (owner approval, 2026-12-04)
- **Soak tool moved out of the build:** `scripts/soak-offline.ts` became `demo/soak-offline.ts` (the typecheck config covers `demo/`; the Dockerfile and `tsconfig.json` do not). The rebuilt runtime image's `dist/scripts` holds 11 files and none is a soak file; `find dist -iname "*soak*"` and a whole-image search (outside `node_modules`) return nothing. `/healthz` returned 200 on the rebuilt app.
- **Test child-process allowlist:** `buildChildProcessEnv()` added to `src/config.ts` and used at all eight former `...process.env` sites; `tests/child-env.test.ts` added. `.env` was not read. (Correction: this first pass missed two spawn sites in `tests/p32-precision-csv.test.ts` that inherited the environment implicitly; fixed in the pre-review cleanup, see below. The earlier statement that "no test file reads `process.env`" was true for explicit reads only.)
- **Results:** host `npx vitest run`: 15 files, **276 tests passed**; Playwright image (read-only source mount, `--user pwuser`, no `--no-sandbox`): 15 files, **276 tests passed**; `npm run typecheck` clean. (Previous count 274; two tests added in `tests/child-env.test.ts`.)
- **`.env.example` history:** owner checked, placeholders only, no rotation needed (see the resolved note above and `docs/hardening-audit.md` F4).

### Offline soak findings (`demo/soak-offline.ts`)
- **Scope decision (owner, 2026-12-04): no new 2-hour soak.** The 80-minute local soak below is the local result. A soak with Chromium rendering real sites is required on the deploy host (recorded in `docs/metrics-report.md`).
- The script drives the running compose `app` on loopback only (it refuses any other base URL), reads configuration only through `loadConfig()` (`.env` is loaded by `node --env-file`, never opened or printed), creates a temporary caller `soak-offline` (hash only in the DB) and removes it at the end, and only sends hostile URLs that are rejected before any network access (IP literals, `localhost`, non-http schemes, credentials, odd ports, hard-denylist domains). The scheduler stayed off and no volume was touched.
- **Deviation: the requested 2-hour soak is 80 valid minutes, not 120.** Run A (120 min planned) was valid for its first 60 minutes. Its "kill" step used `docker kill`, which this Docker daemon treats as a manual stop, so the `unless-stopped` policy did not restart the app (`RestartCount` 0, `Exited (137)`); everything after minute 60 is invalid and was excluded. Throwaway containers from the same image confirmed the policy: a container that exits with status 1 was restarted (5 restarts in seconds), a `docker kill`ed one stayed exited. The app was started by hand afterwards (`docker start`) and `/healthz` returned `{"ok":true,"db":"ok"}`. Run B (20 min) replaced the kill with `SIGTERM` to the app's own process from inside the container and covered the Postgres restart.
- **Results** (details in `docs/metrics-report.md`): 2240 hostile probes in the valid windows, all rejected with 4xx; 0 rows with a 2xx status in `fetch_logs` for the soak caller; app restart recovered in 2.1 s; app process exit auto-restarted in 2.0 s (`RestartCount` 1); Postgres restart recovered in 2.0 s; app memory 74.5 to 100 MiB against the 3 GiB limit; app log scan of 6179 lines found no DB URL, webhook, token, bearer string or literal secret; 16 `/metrics` bodies had no leaks.
- **Limits:** Windows host with Docker Desktop, not arm64; no network capture, so "no outbound request" rests on the code's check order and the all-4xx results.

### Still open after Phase 11
- Live items (`[SEC-LIVE]`, `[WEB-LIVE]`): 30-day backfill and parse rate at volume, weekly rebuild index, `-index.json` fallback, unattended collector, domain hit rate and precision, real-site latency/memory/recycle. Proposed caps are in `docs/metrics-report.md` section 6.
- Not met on the existing dev data: at least 30 calendar days ingested (8 index days) and at least 600 non-vehicle `D` events (358).
- Pending items from earlier phases are listed in `docs/handover.md` section 4 (arm64 runtime boot, personal `BOT_INFO_URL`, related-person retention, denylist revisit).
- Housekeeping: commit `032d61f "Add CLAUDE.md project rules"` on this branch was made by the user, not by this phase's work.

---

## Phase 11 Pre-Review Cleanup (2026-12-04, branch `phase-11`)

No live requests of any kind; no new npm dependencies; `.env` was never opened or printed.

### Node 22 check: NOT COMPLETED (owner decision needed)
- **No Node 22 result exists.** The plan was a throwaway image built `FROM fetch-service-test` with the official `node:22` runtime copied in (`COPY --from=node:22 /usr/local /opt/node22`, `PATH` pointing at it), run with the same read-only source mounts as the Playwright-image run. A plain `node:22` container cannot run this suite as-is: it has no Chromium and no Linux `node_modules` (the host's are Windows builds), so it would need npm-registry and Playwright-CDN downloads that were not approved.
- The image build was still running when the work was stopped on the owner's instruction, and its `docker build` client process was killed. Killing the client did **not** cancel the daemon-side build: it finished anyway, and the throwaway image `fetch-service-test-node22` appeared afterwards. (An earlier status report that no image was created was therefore wrong.) **Nothing was ever run in it**: no `node -v`, no test, so there is still no Node 22 result. The unused image was removed (`docker rmi`); it can be rebuilt from the recipe above. Nothing was retried (owner instruction: no new subagents, finish only the listed steps). **Whether the production Node version should move from the shipped Node v26.14.0 to Node 22 is left to the owner; this check would still have to be done to inform that.**
- Context: the Playwright base image ships Node v26.14.0 (Day-1 note above), not the spec's Node 22. The production Node version was not changed.

### arm64 check: deferred to the real arm64 host; not run locally
See the Day-1 item above. A QEMU-emulated build was started and cancelled; no arm64 image or container was produced. Note for the record: stopping the background task did not stop the underlying `docker buildx build` client process; it was found still running and was killed explicitly, and no `arm64-emu` image exists.

### Code and test cleanups
- **`DEP0190` removed:** the six test spawn sites that used `shell: process.platform === 'win32'` with arguments (4 in `tests/p32-scheduler-alerts.test.ts`, 2 in `tests/p32-precision-csv.test.ts`) now run `node --import tsx <script>` directly (`process.execPath`), with the env allowlist kept. `grep` finds no `shell:` and no `npx` in `src/`, `scripts/`, `tests/` or `demo/`. The affected test files were run without `--silent`: `DEP0190` and `DeprecationWarning` appear 0 times in the output.
- **Audit correction:** the two `p32-precision-csv.test.ts` spawn sites also passed no `env` and so inherited the whole environment implicitly; the earlier audit (8 sites) missed them. All 10 spawn sites in the tests now use `buildChildProcessEnv()`. Details in `docs/hardening-audit.md` section 5.
- **`robots_too_large` bucket:** a `too_large` error on the robots.txt fetch (over the 512 KB wire / 1 MB decompressed caps) now records `robots_reason = robots_too_large` instead of `robots_connection_error`. Changed: `ROBOTS_BLOCK_REASONS` in `src/fetch/extract.ts`, one branch in `classifyRobotsErrorReason` in `src/fetch/robots.ts` (checked before the timeout regex), `isRobotsUnreachableReason` in `src/p32/domain-verify.ts` (still reported as `unreachable`), `LATEST_SCHEMA_MIGRATION` in `src/shared/db.ts`. **Allow/deny behaviour is unchanged**: the robots check still fails closed with HTTP 403 `robots_disallowed`; only the reporting label differs. No protected file (`ssrf.ts`, `proxy.ts`, `safe-fetch.ts`) was edited: `safe-fetch.ts` already throws `FetchServiceError('too_large')` and `proxy.ts` only imports the reason type. `src/fetch/robots.ts` is on the security-sensitive list, so this reporting-only change is flagged for the senior reviewer (`docs/hardening-audit.md`, item 2).
- **Migration `012_fetch_logs_robots_too_large.sql`:** drops the existing `chk_fetch_logs_robots_reason` constraint if present and adds the superset constraint (all migration-011 values plus `robots_too_large`); re-running it leaves the same single constraint. `tests/migration-012-idempotent.test.ts` applies it twice on a throwaway DB, re-executes the SQL twice, checks that every value in `ROBOTS_BLOCK_REASONS` is accepted and that a free-text value is rejected. On the dev database the compose `migrate` service applied `012_fetch_logs_robots_too_large.sql` on the first run and reported "No new migrations to apply" on the second.
- **Tests changed:** `tests/robots-reason-buckets.test.ts` (too-large now expects `robots_too_large`; the 403 `robots_disallowed` assertions that prove allow/deny is unchanged are untouched), `tests/p32-domain-verify.test.ts` (a ninth scenario: a 600 KB robots.txt is stored as `robots_too_large` and counted as `unreachable`), and the `011` assertions in `tests/p32-parser-dedupe.test.ts` and `tests/p32-pg-integration.test.ts` now expect `012`.

### Test results
Relayed from the test subagent (managed policy). Nothing was rerun after a pass.
- Host `npx vitest run`: `RUN v3.2.7 e:/fetch-service`, `Test Files 16 passed (16)`, `Tests 277 passed (277)`, `Duration 15.75s`.
- Playwright image (`fetch-service-test` rebuilt; read-only source mount, `--user pwuser`, no `--no-sandbox`; Node v26.14.0): `RUN v3.2.7 /app`, `Test Files 16 passed (16)`, `Tests 277 passed (277)`, `Duration 15.79s`.
- Node 22: **not run** (see above).
- Earlier targeted run of the 11 affected test files: 64 tests passed, 0 `DEP0190`.

### Docs consistency (docs-only fixes)
Compared `docs/decisions.md`, `docs/handover.md`, `docs/egress-rules.md` and `docs/consumer-wiring.md` against the current code. Fixed: the latest-migration references (`egress-rules.md`, `decisions.md` Phase 6 and Phase 10 notes, which now say `012` and record when they were written), the robots sub-reason enum and the `too_large` heuristic (`decisions.md`, `handover.md`, `consumer-wiring.md`). Checked and found consistent: migration file names `001` to `012` against every mention in the docs, the env variable names mentioned in `decisions.md` against `src/config.ts` and the compose files, and script and command names in the hand-over runbook against `scripts/`, `dist/scripts` and `package.json`. Observation, not changed: compose does not pass `FETCH_RENDER_TIMEOUT_MS` or the `BROWSER_*` variables to `app`, so those can only be tuned by editing compose. **`.env.example` was not compared with the code**: reading it is blocked by the permission settings and I did not work around that; the names `src/config.ts` and the compose files use are listed for the owner in `docs/review-guide.md` section 4, and the owner can diff them.

### Dev tokens
Queried names only. The dev database holds `p32` and `p32-ops`; the `soak-offline` token was already removed by the soak tool. `demo-phase2`, `phase4-smoke` and `load-test-caller` do **not** exist in the dev database (those demos use in-memory tokens). **Nothing was revoked.** `create-token.ts` has no revoke option, so no existing tooling could revoke, and no revoke code was added (it would be auth code). `p32` is kept as instructed. `p32-ops` (scope `signals:ops`) is neither a soak nor a smoke token, so it was also kept; the owner can say if it should go.

## Phase 11 Small Fixes: funding feed by round, CSV limit, auto-mode note (2026-12-05, branch `phase-11`)

Owner request (no live requests, no new dependencies). Spec 3.4/4.4: a funding event is a D; a D/A is a revision of its round.

### Funding feed identified by the round root D (migration 013, `funding_rounds_v`)
- **Problem found:** `funding_rounds_v` picked the latest filing per round, so an amended round was returned as its latest **D/A** (the feed showed a D/A as a row), and because `domain-verify` only writes domains onto `form_type = 'D'` rows, an amended round lost its domain (`has_domain=true` missed it). An orphan chain (D/A whose root D was never seen) also appeared in the default feed: the stub root takes the D/A's date with `is_amendment=false`, so the D/A (`orphan_amendment=false`) won the `DISTINCT ON`. Not reproduced against the old code in a test; derived from reading the view and `dedupe.ts`.
- **Decision:** migration `013_funding_rounds_root_identity.sql` redefines `funding_rounds_v` with `CREATE OR REPLACE VIEW` (same 35 leading columns, names, types and order; `signals_ro` grant is kept; two columns appended: `latest_revision_accession`, `revision_count`). One row per round, from the root D (`accession_no = round_root_accession AND form_type = 'D'`).
  - **From the root D:** `id`, `accession_no`, `form_type`, `filed_date`, `cik`, `is_amendment`, `previous_accession_no`, `round_root_accession`, `orphan_amendment`, `deleted_in_sec_index`, `deleted_detected_at`, `domain*`, `domain_corroborating_signals`, `source_url`, `first_seen_at`, `index_day`.
  - **From the chain's latest filing:** issuer fields, `is_fund`, `looks_like_vehicle`, `revenue_range`, `exemptions`, `date_first_sale`, `offering_amount`, `offering_indefinite`, `amount_sold`, `investor_count`. "Latest" = order by not-deleted, not-orphan first, then `filed_date DESC, is_amendment DESC, id DESC` (same tie-break as before). A root with no revision is its own latest.
  - **`filed_date` is the root D's date** (assumption): ordering, cursors and `since`/`until` do not move when an amendment arrives. Consequence: a round amended after `since` still sorts and filters by the D's date.
  - **`revision_count` / `latest_revision_accession`:** non-orphan, non-deleted D/As of the chain; 0 and null when none.
  - **Orphan rounds** carry `orphan_amendment=true` from the stub root and stay excluded by default. A chain whose root is itself a D/A (a D/A that names no `previous_accession_no`) has no root D and is **not a round**, so it no longer appears in the feed (it did before, as a row keyed by a D/A). Spec: "a D/A is never a new event".
  - Amount, fund, vehicle, industry and state filters apply to the chain's **latest** values; `has_domain` uses the root's domain.
- **Routes (`src/p32/routes.ts`):** feed and CSV read the new view columns (CSV gains `latest_revision_accession`, `revision_count`). `GET /v1/funding-events/:accession_no` takes the root D or any D/A accession, resolves it to the round root, returns the round (from `funding_rounds_v`) as `event` and the whole chain as `round_filings`; an orphan round is 404 (before, a D/A in an orphan chain returned 200). The column list for `funding_events_public_v` queries is unchanged.
- **Counts:** `countNewNonFundEvents` now reads `funding_rounds_v` (one row per round; same result as counting root Ds, one definition shared with the feed). `scripts/collect-p32.ts` per-index-day summary keys were renamed so they cannot be read as round counts when they are filing counts: `total_non_orphan` -> `filings_non_orphan`, `d_count` -> `new_rounds`, `da_count` -> `revision_filings` (no other consumer of these keys in the repo). `docs/metrics-report.md` section 5: labels only (filings vs rounds); no figures were changed or re-queried.
- **Not changed (decision for the owner):** `GET /v1/companies/:cik/events` still lists filings, so a D and its D/A are two rows there. The request scoped the round rule to the feed, detail and counts. Moving it to rounds is a one-query change plus the existing test (`events` length 2 -> 1); say if you want it.
- **Existing test changed on purpose:** `tests/p32-pg-integration.test.ts` asserted that `funding_rounds_v` returns the D/A accession for a promoted round; it now expects the root D (`0001000099-26-000090`). That assertion encoded the old behaviour.
- **Tests added:** `tests/p32-query-api.test.ts`: a D with two D/As is one row keyed by the D with the latest amount, `revision_count` 2, the root's domain and date; no D/A row in the default feed; amount filters follow the latest values; a D with no amendments has `revision_count` 0; an orphan chain is excluded from the feed and returns 404 on detail; detail by each of the three accessions returns the same round and chain; CSV has one row and the two new columns; `countNewNonFundEvents` rises by 2 for 3 round filings plus an orphan D/A.

### CSV `limit`
- `Accept: text/csv` without `limit`: unchanged (up to `MAX_CSV_ROWS`, 1,000). With `limit`: respected and **clamped** to `MAX_CSV_ROWS` (decision: clamp, not 400, since the request said "still capped"). `limit` of 0 or non-numeric is still a 400. JSON keeps its cap of 100 (a larger value is still a 400). `X-Truncated` reflects the effective cap. Test: `limit=5`, `500`, `5000` return 5, 500 and 1000 rows with `X-Truncated: true`; `limit=0` is 400.

### `mode: "auto"` threshold: not changed
- `isEmptyJsShell` (`src/fetch/extract.ts`) is untouched. `docs/consumer-wiring.md` now states exactly when `auto` switches to render and tells callers to request `render` for known JavaScript pages.

### Results (2026-12-05)
- `npm run typecheck` clean. Host `npx vitest run`: `Test Files 16 passed (16)`, `Tests 278 passed (278)` (277 before, +1 new test). Playwright image (`fetch-service-test` rebuilt; read-only mounts, `--user pwuser`, no `--no-sandbox`): `Test Files 16 passed (16)`, `Tests 278 passed (278)`; the container exit code was not captured (no failures reported).
- Migrate service: the first attempt reported "No new migrations" because the `migrate` image was stale (the compose `migrate` image is built separately from `app`); after `--profile migrate build migrate`, run 1 applied `013_funding_rounds_root_identity.sql`, run 2 reported "No new migrations to apply (roles and runtime privileges verified)". Only the `app` service was rebuilt and restarted; `/healthz` returned `{"ok":true,"db":"ok"}`. The scheduler was not touched.

## Phase 11 Small Fixes, follow-up (2026-12-05, branch `phase-11`)
- **Runbook:** the migrate command in `docs/handover.md`, `docs/review-guide.md`, `docs/egress-rules.md` and this file now says to run `--profile migrate build migrate` first and then the `run` twice, with the reason (the `migrate` image is separate from `app`, `run` reuses the old one, so a new migration file is silently skipped).
- **`consumer-wiring.md`:** `limit` is max 100 for JSON and max 1000 for CSV; `cursor` is JSON only.
- **`/v1/companies/:cik/events` stays a filing history** (a D and each D/A are separate rows). `round_root_accession` was already in the row (it is part of the shared public column list); it is now asserted in `tests/p32-query-api.test.ts` for both the D and the D/A, and documented as the grouping key. No route code changed.
- **`signals_ro` after migration 013:** `information_schema.role_table_grants` shows `SELECT` for `signals_ro` on `funding_rounds_v`, `funding_events_public_v`, `collector_status_v`, `collector_permanent_failures_v` and nothing else in the `signals` schema; `has_table_privilege` is false for all five raw tables. A temporary `signals:read` token (`tmp-grants-check`, created inside the `app` container because `postgres` does not resolve from the host; token written to a scratch file, never printed) got `HTTP 200` and 3 round rows from `GET /v1/funding-events?limit=3`; the token row was then deleted (`DELETE 1`), leaving `p32` and `p32-ops`.
- **Results:** host `npx vitest run`: 16 files, 278 tests passed, exit 0. Playwright image (`fetch-service-test` rebuilt, read-only mounts, `--user pwuser`, no `--no-sandbox`): `RUN v3.2.7 /app`, 16 files, 278 tests passed, exit 0.

## Branch `config-all`: configurable thresholds and limits, related-person retention (2026-12-08, issues #116-#126, #128)

Branch `config-all` (from `phase-11`; not merged to `main`). Offline only: no live request of any kind, no new npm dependency, `.env` and `.env.example` never opened. Full reference: [configuration.md](./configuration.md). Related-person retention: [decision 128](./decisions/128-related-person-retention.md).

### Owner answers recorded (plan approved 2026-12-08)
- **Rules, one for every setting:** `src/config.ts` is the only reader of `process.env` and the only holder of defaults (`CONFIG_DEFAULTS`). A set value replaces; unset or blank means the default; for list settings a set value **replaces** the default list. Invalid values fail startup naming the variable only. Lists are keyword lists, never raw regexes (the code builds and escapes the regex).
- **`safe-fetch.ts` and `proxy.ts`: no hard-coded limits** (manager's rule). Timeouts, byte caps, `maxRedirects` and the proxy idle timeout are required inputs passed from config; the fallback literals are gone. `MAX_REDIRECTS` is now `FETCH_MAX_REDIRECTS` with a ceiling of 5 (default 5). Plumbing only: no SSRF rule, blocked range, redirect-status list, DNS pinning or robots behaviour changed. **SENIOR REVIEW REQUIRED** (protected files): `src/fetch/proxy.ts` (`FilteringProxyOptions.idleTimeoutMs` required, replaces both `25_000`; `startFilteringProxy` options parameter no longer optional) and `src/fetch/safe-fetch.ts` (request fields `timeoutMs`, `maxBytes`, `maxDecompressedBytes`, `maxRedirects` required, `MAX_REDIRECTS` const removed, one optional `maxTextBytes` added and passed to `extractContent`). Also touched, security-sensitive: `src/fetch/robots.ts` (cache TTLs, fetch timeout, Crawl-delay cap and redirect count are options; allow/deny and fail-closed logic untouched; 512 KB / 1 MB caps stay literal) and `src/config.ts` (new validation, the SEC ceiling).
- **Safe-direction only (floors and ceilings checked at startup):** SEC pause on 403/429 at least 10 min; SEC 403 abort 1 to 3; scheduler attempt spacing at least 6 h; Crawl-delay cap at least 60 s and Retry-After cap at least 5 min (they can only be raised). The checks live in `config.ts`; `EdgarClient` and the scheduler accept injected values so tests can use short ones (production only gets the validated config).
- **SEC rate:** default 3 req/s, hard ceiling 10 req/s (SEC's published limit), validated at startup (a value above 10 fails startup; before, a larger value was silently clamped to 3). `SEC_HARD_MAX_RPS` was replaced by `SEC_DEFAULT_RPS` (3) and `SEC_RATE_CEILING_RPS` (10); `EdgarClient` also caps at the ceiling. CLAUDE.md updated. The shared Postgres gate, 10-minute pause and `maxRetries: 0` / abort-on-403 in the live scripts are unchanged. **This is a behaviour change on a rate limit; senior review.**
- **Domain verification unified:** one set of values for the library and the CLI, CLI flags override per run. Defaults: 100 issuers, 45 SEC requests, 150 fetch calls (the library default was 50, the CLI default 150), 10 consecutive network failures. `tests/p32-domain-verify.test.ts` assertion changed from 50 to 150.
- **Compose:** every limit passes through blank (`VAR: ${VAR:-}`); the defaults that were repeated in compose were removed. `P32_SCHEDULER_ENABLED` keeps its compose default of `false` and stays owner-controlled. New `APP_MEM_LIMIT` (3g) and `APP_SHM_SIZE` (512m). New one-shot service `retention` under the `retention` profile (never started by `docker compose up`).
- **Fixed on purpose** (section 10 of configuration.md): SSRF rules, browser launch flags, robots obey/fail-closed behaviour, the hard denylist, the robots.txt caps, bot-challenge detection, SEC origins, parser DOCTYPE/ENTITY rejection, auth, DB grants, advisory lock IDs.

### Deviations and assumptions
- **Storage list clamp:** the snapshot-list clamp (was a literal 30 in `storage.ts`) and the default `GET /v1/snapshots` limit now follow `RETENTION_SNAPSHOTS_PER_KEY` (default 30), since they were the same number for the same reason. Assumption; say if they should be separate.
- **`HTTP_BODY_LIMIT_BYTES`** defaults to 1,048,576, checked in `node_modules/fastify/lib/config-validator.js` to be Fastify's own default, so behaviour is unchanged. Fastify's request and connection timeouts (default disabled) were not made configurable.
- **`RETENTION_SNAPSHOT_MAX_DAYS`** is a new setting; the snapshot age cutoff used to reuse the fetch-log cutoff (both 90 days).
- **`create-token.ts`** now loads config before parsing flags, so a missing `DATABASE_URL` is reported before a bad `--caller`.
- **Precision sample ceiling** (1000) is a named constant (`PRECISION_SAMPLE_MAX`), matching the ceiling config enforces for `P32_PRECISION_SAMPLE_SIZE`.
- **Scheduler decision labels** `attempt_spacing_6h` and `catchup_24h` keep their names although the numbers are configurable, so existing assertions and dashboards still match.
- **Vehicle and REIT rule changes affect new ingests only**; stored `looks_like_vehicle` values need a reclassify (separate owner-approved step, as migration 007).
- **Observation, not changed:** `LATEST_SCHEMA_MIGRATION` in `src/shared/db.ts` is still `012_fetch_logs_robots_too_large.sql` although `013_funding_rounds_root_identity.sql` exists (013 was applied in Phase 11 without bumping it). No migration is added here, so it is untouched; the startup check passes because 012 is applied. The owner may want it bumped separately.
- **`.env.example` was not read or edited** (permission denied). The block to add is in the pull request notes; `docs/review-guide.md` section 4 points to `configuration.md` for the names.
- **Playwright-image run:** the documented command now also mounts `scripts`, `demo`, `docs` and `docker-compose.yml` read-only, because `tests/config-guards.test.ts` and the retention test read them.
- **Retention was not run against the dev database** (it would change real rows there); it ran only on throwaway databases in tests.
