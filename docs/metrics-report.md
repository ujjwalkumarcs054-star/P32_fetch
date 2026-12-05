# Phase 11 metrics report (offline only)

Date 2026-12-04, branch `phase-11`. Targets are the provisional ones in spec section 5.
**No live request of any kind was made** (no sec.gov, no company website). Everything below is offline or from the existing
dev database. Tags: `[OFFLINE]` measured offline here, `[DB SNAPSHOT]` read from the existing dev database (earlier approved runs,
not re-measured), `[SEC-LIVE]` / `[WEB-LIVE]` need approval and a request cap and were **not done**.

## 1. Target status at a glance

| Spec section 5 target | Tag | Status |
|---|---|---|
| Zero SSRF-suite regressions | `[OFFLINE]` | **Met**: host 277/277 and Playwright image 277/277 tests pass (final pre-review run); `ssrf.test.ts` 190 cases pass, same hostile list in static and render |
| Zero duplicate accession numbers | `[DB SNAPSHOT]` | **Met on the snapshot**: 2505 rows, 2505 distinct accessions (and a UNIQUE constraint) |
| No crash loop or out-of-memory event | `[OFFLINE]` partial | **No OOM and no restart loop in 80 valid soak minutes**, but only idle Node plus API traffic; **Chromium never ran in the soak** (see section 4) |
| At least 2 consumers on separate tokens | `[DB SNAPSHOT]` | **Not evidenced in the DB**: only `p32` and `p32-ops` exist (the change-monitor demo uses in-memory tokens) |
| Zero fetches of robots-disallowed paths | `[OFFLINE]` partial | Blocks are proven by tests and by 291 soak denylist rejections (0 2xx rows). `fetch_logs` has no per-row robots decision for successful fetches, so "zero disallowed fetches over real traffic" needs live data |
| Static p50 under 1.5 s, p95 under 4 s; render p95 under 15 s | `[OFFLINE]` fixture only | Fixture latency passes (section 3), but this is **not real-world latency** |
| Parse success 98% or better | `[SEC-LIVE]` | Fixtures only; not measurable offline |
| At least 30 calendar days ingested | `[DB SNAPSHOT]` | **Not met**: 8 distinct index days (filed 2026-10-06 to 2026-12-01) |
| At least 600 non-vehicle new-notice events | `[DB SNAPSHOT]` | **Not met**: 358 non-vehicle `D` rows |
| Collector runs unattended | `[SEC-LIVE]` | Not run; the scheduler is owner-controlled and was not touched |
| `verified` domain for at least 25% of technology-group non-fund issuers at 90%+ precision | `[WEB-LIVE]` | **Not measurable here** (section 5) |
| Real static/render latency, memory under Chromium, recycle behaviour | `[WEB-LIVE]` | **Still unmeasured** (soak part 2 skipped by owner decision) |

## 2. Test results `[OFFLINE]`

| Run | Result |
|---|---|
| Host: `npx vitest run` | 14 files, 274 tests passed; after the env-allowlist follow-up 15 files, 276; final pre-review run **16 files, 277 tests passed** |
| Playwright image (throwaway container, source mounted read-only, `--user pwuser`, no `--no-sandbox`) | 14 files, 274 tests passed; then 276; final pre-review run **16 files, 277 tests passed** |
| `npm run typecheck` | clean |
| `npm audit --omit=dev` (read-only) | `found 0 vulnerabilities` |

Two tests were added in `tests/fetch-api.test.ts` (272 to 274): Chromium recycling after the age threshold (`recycleMs`) and after
a render timeout. With the existing page-count test, all three recycle triggers of spec 2.3 are proven offline with low
thresholds injected in code (`BrowserPoolOptions`). The real 200-page / 30-minute behaviour under real traffic is **not measured**.

## 3. Fixture latency `[OFFLINE]` (`demo/load-test.ts`)

This script runs the server **in-process against loopback fixture pages with test hooks**. It measures our own overhead, not
network or real-site latency. Do not quote these as production numbers.

| Measure | Result | Target |
|---|---|---|
| Static, 20 requests | 20/20 ok, p50 2.5 ms, p95 4.4 ms | p50 < 1500 ms, p95 < 4000 ms |
| Render, 10 requests | 10/10 ok, p50 70.5 ms, p95 964.4 ms | p95 < 15000 ms |
| Pool saturation, 16 concurrent renders (2 active + queue of 10) | 12 `200`, 4 `429 pool_busy` with `Retry-After: 5` | busy pool returns 429 |
| `/metrics` without token / with token | 401 / 200 | |

## 4. Offline compose soak (part 1) `[OFFLINE]`

Method: `demo/soak-offline.ts` (first run from `scripts/`, moved to `demo/` afterwards so it is not in the runtime image) against the running compose `app` on loopback only (image rebuilt from HEAD with `up --build`;
all layers were cached, so the image already matched the source). A temporary caller `soak-offline` was created and removed at
the end of each run (confirmed: only `p32` and `p32-ops` remain). Offline guarantee: the only fetch targets were hostile URLs
that the service rejects before any network access (IP literals, `localhost`, non-http schemes, URL credentials, odd ports and
hard-denylist domains by name). The scheduler profile stayed off. No volume was touched.

**The requested 2-hour soak was not completed as one valid run.** Two runs were needed:

### Run A: planned 120 min (08:26:41 to 10:26:42 UTC)
The app was healthy for the first 60 minutes. At minute 60 the script ran `docker kill` on the app container. On this daemon a
`docker kill` is treated as a manual stop, so the `unless-stopped` policy did **not** restart it (`RestartCount` 0, container left
`Exited (137)`). The app stayed down until I started it by hand after the run; everything logged after 09:26:42 (104 failed
health checks, 1456 probes with no response, the Postgres-restart recovery measurement) is **invalid as soak data** and is not
used below. I confirmed the cause of the "no restart" with two throwaway containers from the same image: one that exits with
status 1 was restarted (5 restarts in a few seconds), one stopped with `docker kill` stayed exited with 0 restarts. So the
restart policy works for crashes; my kill step was a bad test design, not an app defect.

Valid window of run A (60 min, 08:26:41 to 09:26:42):

| Measure | Result |
|---|---|
| Health checks (every 30 s) | 0 failures in the window; max latency 52 ms (the script keeps one maximum for the whole run) |
| Hostile probes (static + render), 1 round per minute | 1680 sent, **1680 rejected as expected** (960 + 160 `blocked_address`, 300 + 50 `bad_scheme`, 180 + 30 `robots_disallowed`), 0 unexpected |
| P32 read API (`/v1/funding-events` JSON and CSV, `/v1/collector/status`), `/v1/usage` | 0 failures |
| Negative auth (no token on `/v1/*` must give 401; no token on `/metrics` must give 401 or 403) | as expected every time, 0 failures |
| `/metrics` (12 checks) | 0 leaks of DB URLs, webhook, or secrets |
| `app_restart` event (`docker compose restart app`, minute 30) | healthy again in **2.1 s** |
| App memory (60 samples, limit 3 GiB) | 74.5 to 94.5 MiB (first 80.1, last 83.2) |
| Postgres memory | 60.5 to 68.6 MiB |

### Run B: follow-up, 20 min (10:28 to 10:48 UTC)
Same script; the kill step was replaced by sending `SIGTERM` to the app's own process from inside the container
(`docker exec ... process.kill(1, 'SIGTERM')`), which is not a Docker stop.

| Measure | Result |
|---|---|
| Health checks | 40/40 ok, max latency 40 ms |
| Hostile probes | 560 sent, **560 rejected as expected**, 0 unexpected |
| Reads, `/v1/usage`, negative auth | 0 failures |
| `/metrics` (4 checks) | 0 leaks |
| App process exit at minute 3 (`unless-stopped`) | auto-restarted; healthy again in **2.0 s**; `RestartCount` 1 |
| Postgres restart at minute 10 (`docker compose restart postgres`, volume kept) | app healthy again (`/healthz` reports `db: ok`) in **2.0 s** |
| App memory (20 samples) | 76.8 to 100 MiB |
| Postgres memory | 24 to 29.1 MiB (freshly restarted) |

### Totals for both runs (`[OFFLINE]`)
- Valid soak time: **60 + 20 = 80 minutes**, not 120.
- `fetch_logs` for the soak caller (all runs including the 1-minute smoke run and preflights): 2352 rows,
  1576 `blocked_address`, 485 `bad_scheme`, 291 `robots_disallowed` (every one with `robots_reason = denylist`),
  **0 rows with a 2xx status**.
- App container log scan at the end (6179 lines, covers both runs): 0 DB-URL-shaped strings, 0 webhook strings, 0 `nkf_` tokens,
  0 bearer-shaped strings, 0 hits for the real metrics token, the soak token or the DB passwords, 0 error-level lines.
- **What this does not show:** Chromium was never launched (every render probe was rejected before a browser slot was taken;
  `fetch_browser_recycles_total` stayed 0). The memory numbers are idle Node plus API traffic. Memory under real Chromium load,
  3 GiB headroom, recycle behaviour and real latency are **unmeasured** and need soak part 2 (live, skipped by owner decision).
- The host is Windows with Docker Desktop, not the arm64 target; timings and memory will differ there.

### Scope decision (owner, 2026-12-04)
**No new 2-hour soak will be run locally.** The 80-minute local soak above (60 valid minutes of run A plus the 20-minute run B) is
**the local result**. It covers idle Node plus API traffic against hostile and denylisted URLs, container restart behaviour and
secret hygiene. **A soak with Chromium rendering real sites is required on the deploy host** before the service is relied on:
real-site latency, memory under Chromium load against the 3 GiB limit, and the 200-page / 30-minute recycle behaviour under real
traffic are all unmeasured and must be measured there (live requests, so with explicit approval and a request cap).

## 5. Dev database snapshot `[DB SNAPSHOT]` (read-only queries, no new data)

From earlier approved runs, not from this phase.

| Item | Value |
|---|---|
| `signals.funding_events` rows / distinct accessions (**filings**, not rounds) | 2505 / 2505 |
| `D` (not orphan; one per round, so this is the **round** count) / `D/A` (revisions) / orphan stubs | 1269 / 631 / 605 |
| `is_fund` / `looks_like_vehicle` rows | 1627 / 1983 (overlapping) |
| Non-vehicle `D` rows (not fund, not vehicle, not orphan) | 358 (target at least 600) |
| Distinct index days; filed dates | 8; 2026-10-06 to 2026-12-01 (target at least 30 days) |
| `collector_runs` | backfill ok 5; daily ok 3; daily partial_failure 1 |
| Technology-group non-fund `D`: `verified` / `guess` / `none` | 9 / 11 / 149 |

The domain row is **not a hit rate**: it counts stored confidence values, and this query cannot say how many issuers were ever
attempted. The 25% target and the 90% precision target need a fresh live domain-verification run plus the hand-check sheet
(`docs/precision-labeling.md`), neither of which was done.

## 6. Still needs live data (not done; each needs explicit approval with a request cap)

Proposed caps from the approved plan, to be confirmed by the owner:

| Item | Tag | Proposed cap |
|---|---|---|
| 30-day backfill (about 8,000 requests, about 45 min at 3 req/s) and parse success at volume | `[SEC-LIVE]` | tranches: 1 day (at most 10 requests), then 3 days, then the rest; each approved separately |
| Weekly rebuild index; `-index.json` fallback; multi-issuer / `aggregateNetAssetValueRange` shapes | `[SEC-LIVE]` | at most 10 requests per item |
| Collector running unattended | `[SEC-LIVE]` | owner enables the scheduler |
| Domain-verification hit rate and precision | `[WEB-LIVE]` | at most 50 fetches per run, 150 in total, only after `BOT_INFO_URL` moves to a company domain |
| Real static/render latency, memory under Chromium, 200-page / 30-minute recycle | `[WEB-LIVE]` | owner-designated robots-permitting host; suggested 300 static and 250 render fetches |
| Abort rules for every live run | | abort on SEC 403 or repeated 429; no automatic retries |
