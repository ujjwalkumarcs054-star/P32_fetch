# fetch-service project report (FETCH + P32)

Branch `phase-11`. Not merged to `main`. This report carries no dates or times of day on purpose.
Durations and timings are in ms or seconds.

Where a number comes from: a command run for this report, or a file I read. Anything not measured says "not measured".
Existing documents are linked, not copied. Spec: [ANTIGRAVITY_SPEC.md](../ANTIGRAVITY_SPEC.md). Rules: [CLAUDE.md](../CLAUDE.md).

Contents: 1 Summary, 2 Build history, 3 Architecture, 4 FETCH, 5 P32, 6 Security and quality, 7 Live run, 8 Data so far,
9 Metrics vs targets, 10 Deviations, 11 Limitations, 12 Senior review and owner decisions, 13 Runbook,
14 Pre-deploy checklist, 15 Glossary.

---

## 1. Summary

- **What it is:** two internal services in one repo. FETCH is a polite fetch service (static and Playwright render) with a three-layer SSRF guard. P32 is an SEC Form D collector with a query API, heuristic domain verification and an optional scheduler.
- **Built:** phases 1 to 11 plus follow-ups, 33 commits before this report, 13 migrations, 16 test files.
- **Tests:** `npx vitest run` on the host: 16 files, 278 tests, all passed (run for this report).
- **Live check:** 12 capped calls to a local run of the service worked as designed. Screenshots, robots block, SSRF blocks, snapshot and diff, and the scoped API all behaved as expected (section 7).
- **Not ready to deploy:** several targets need live data or the deploy host (section 9). Senior review of the `64:ff9b::/96` rule and three other items is still open (section 12).

---

## 2. Build history

Commit hashes are from `git log`. Rows are in build order.

| Phase | Commits | What it delivered |
|---|---|---|
| 1 | `445d88c`, `103af01` | Repo scaffold, Compose with Postgres, `/healthz`, token auth and `create-token.ts`, Layer 1 SSRF guard (`ssrf.ts`, `safe-fetch.ts`), static fetch, hostile-URL suite |
| 2 | `2e1cff2` | Filtering proxy (Layer 2), Playwright pool, `render` and `auto` modes |
| 3 | `5fd7885`, `0f8059e` | robots.txt and hard denylist, per-caller and per-domain rate limits, noise filter, LCS diff, snapshots, WebP screenshots, retention script. Then caller-isolation and CLI-sanitizer tests |
| 4 | `14cb88e`, `12d2efa` | Prometheus `/metrics`, `/v1/usage`, ToS and egress docs, load test. Then fail-fast when secrets have no defaults |
| 5 | `7bce926` | EDGAR client with 3 req/s limiter, index reader, Form D XML parser, `signals` schema |
| 6 | `6184fc7` | Dedupe, collector, cross-process rate gate, weekly reconciliation guards, startup schema check |
| 7 | `6144531` | `signals_ro` read-only views, scoped query API, formula-safe CSV, resumable backfill, dev Compose split |
| 8 | `4d8e3f2` | Domain verification through static FETCH, parked-domain guards |
| 9 | `1c6ea17` | Placeholder and parked rules, 50-row precision CSV, strict scorer |
| 9 live check | `6827527` | Live SEC format check script and the VERIFIED/CHANGED report |
| 9 follow-up | `3eb224a` | `offeringData.signatureBlock` fix, 3C and REIT vehicle rules, `include_vehicles`, migration 007 |
| 10 | `79982c8` | Scheduler (off by default), 403 and permanent-failure guards, Prometheus gauges, internal Slack ops alert |
| 10 fixes | `a082cba`, `7cc52f3`, `a86da01` | Filing-specific failure classes and reset script, `index_day` tracking, chained orphan promotion, `collect-p32` CLI |
| 10 safety and tools | `a042922`, `aaf2cb2`, `e8e33c1`, `ab54559`, `0dfd50e` | BOT_INFO_URL guard for live domain checks, `domain-verify` CLI, vehicle filter in precision sample, dev DNS override and DNS64 notes, harder CSV scorer |
| 10 reporting | `8b236ff`, `360a000` | Robots sub-reason reporting (migration 011), vitest `preserveSymlinks`; a note that the Playwright-image run was not repeated |
| Project rules | `032d61f` | `CLAUDE.md` (written by the user, not by phase work) |
| 11 | `68dc2de`, `f2b3963` | Hardening audit, consumer wiring, metrics report, hand-over note, offline soak tool, recycle tests; soak tool flagged for review |
| 11 follow-ups | `2ed92c2`, `a0c9284`, `923d10d` | Env allowlist for test children, soak tool moved out of the build, `robots_too_large` reason (migration 012), no shell or npx in test spawns, review guide, Node 22 note corrected |
| 11 small fixes | `a611e6d`, `a8abb6e` | Funding feed by round root (migration 013), CSV `limit`, auto-mode note; migrate runbook builds the image first, CSV limit doc, companies-events test |

---

## 3. Architecture

```mermaid
flowchart LR
  callers["Callers with Bearer tokens"]
  subgraph compose["Docker Compose project"]
    subgraph app["app container (Fastify, user pwuser, 3g limit)"]
      routes["Routes: FETCH and P32 query API"]
      safe["safe-fetch static path (SSRF layer 1)"]
      pool["Chromium pool: 2 contexts, queue 10"]
      proxy["Filtering proxy on 127.0.0.1 (SSRF layer 2)"]
    end
    subgraph pg["Postgres 16"]
      fetchS[("schema fetch")]
      sigS[("schema signals")]
    end
    sched["p32-scheduler and collector CLIs"]
    mig["migrate service (owner role)"]
    verify["domain-verify CLI"]
  end
  fw["Layer 3 egress rules (platform owner)"]
  sec["SEC: sec.gov and data.sec.gov"]
  sites["Target websites"]

  callers --> routes
  routes --> safe --> fw
  routes --> pool --> proxy --> fw
  fw --> sites
  routes -->|"fetch_app"| fetchS
  routes -->|"signals_ro, views only"| sigS
  sched -->|"signals_app"| sigS
  sched -->|"3 req/s, shared gate"| sec
  mig -->|"owner role"| pg
  verify -->|"POST /v1/fetch, static, caller p32"| routes
  verify -->|"submissions lookup, capped"| sec
```

The app serves both FETCH and the P32 query API from one process. Static fetches go through `safe-fetch`. Rendered fetches go
through Chromium, which can only reach the network through the local filtering proxy. The running app reads the `signals`
schema only through `signals_ro` and read-only views. The collector and scheduler are separate processes with their own role
(`signals_app`). Only the P32 collector, scheduler and CLIs talk to SEC: the collector and scheduler fetch indexes and filings,
and `domain-verify` looks up the SEC submissions website field. The app server never does. Layer 3 sits outside this repo.

Images: app on `mcr.microsoft.com/playwright:v1.65.2-noble` (bundled Node v26.14.0), Postgres pinned by digest to
`postgres:16-alpine` (PostgreSQL 16.16). Compose services: `postgres`, `app`, `migrate` (profile `migrate`),
`p32-scheduler` (profile `scheduler`, off by default). Source: [decisions.md](decisions.md) Day-1 section, [docker-compose.yml](../docker-compose.yml).

Runtime dependencies (`package.json`): `cheerio`, `fast-xml-parser` (pinned 5.12.1), `fastify`, `pg`, `playwright` (pinned 1.65.2), `undici`.
Dev: `@types/node`, `@types/pg`, `tsx`, `typescript`, `vitest`.

---

## 4. FETCH service

### 4.1 API reference

| Endpoint | Method | Auth / scope | Purpose |
|---|---|---|---|
| `/healthz` | GET | none | Liveness and DB check, returns `{"ok":true,"db":"ok"}` |
| `/metrics` | GET | `METRICS_TOKEN` bearer (separate from caller tokens) | Prometheus text, bounded labels. Internal only |
| `/v1/fetch` | POST | caller token, mode must be allowed | Fetch a URL (static, render or auto) |
| `/v1/usage` | GET | caller token | The caller's own counters and limits |
| `/v1/snapshots/:id` | GET | caller token (own snapshots only) | One snapshot |
| `/v1/snapshots?key=&limit=` | GET | caller token | Snapshots for a key (default limit 30) |
| `/v1/screenshots/:id.webp` | GET | caller token (own screenshots only) | WebP screenshot |
| `/v1/diff` | POST | caller token | Diff two snapshots (`b` may be `latest:<key>`) |
| `/v1/funding-events` | GET | scope `signals:read` | Round feed, JSON or CSV |
| `/v1/funding-events/:accession_no` | GET | scope `signals:read` | One round plus its filings |
| `/v1/companies/:cik/events` | GET | scope `signals:read` | Filing history for a company |
| `/v1/collector/status` | GET | scope `signals:ops` | Recent collector runs |

### 4.2 `POST /v1/fetch` options

| Field | Values and default | Notes |
|---|---|---|
| `url` | string, required | http or https only |
| `mode` | `static` (default), `render`, `auto` | `auto` renders only for an empty JS shell or when a screenshot is asked for |
| `wait_until` | `load` (default), `domcontentloaded`, `networkidle` | render only |
| `wait_selector` | CSS selector | render only |
| `include` | any of `text`, `html`, `links`, `meta`; default `text` | text is always returned |
| `screenshot` | `none` (default), `viewport`, `full` | static mode with a screenshot is a 400 |
| `max_bytes` | integer | capped by the caller's `max_bytes` and the 5 MiB default |
| `timeout_ms` | integer; default 10000 static, 20000 render | capped at 30000 |
| `snapshot_key` | string up to 128 characters | stores a snapshot; raw HTML kept only with `include: ["html"]` |

### 4.3 Error codes

| Error | HTTP | When |
|---|---|---|
| `bad_scheme` | 400 | Bad or malformed URL, non-http scheme, blocked browser navigation |
| `blocked_address` | 400 | Blocked IP, hostname, port or URL credentials |
| `robots_disallowed` | 403 | robots.txt disallow, failed-closed robots fetch, or hard denylist. Body adds `robots_reason` |
| `timeout` | 504 | Request or render timed out |
| `too_large` | 413 | Over the wire or decompressed byte cap |
| `blocked_by_site` | 422 | Target answered 403, 429 or a bot challenge. Never retried |
| `rate_limited` | 429 | Caller limit, daily render budget or per-domain politeness. `Retry-After` set |
| `pool_busy` | 429 | Browser pool and queue full. `Retry-After: 5` |
| `render_failed` | 502 | Render or decode failure. Also 500 (unexpected), 503 (pool closed), 400 (invalid request field) |
| `unauthorized`, `forbidden`, `not_found` | 401 or 403, 403, 404 | Auth, missing scope, missing snapshot. Not in the spec's list |

`robots_reason` values: `disallow_user_agent`, `disallow_wildcard`, `denylist`, `robots_http_401_403`, `robots_http_429`,
`robots_http_5xx`, `robots_http_other`, `robots_timeout`, `robots_connection_error`, `robots_too_large`.
Details: [consumer-wiring.md](consumer-wiring.md).

### 4.4 Browser pool limits

| Limit | Value | Source |
|---|---|---|
| Concurrent contexts | 2 (`BROWSER_MAX_CONCURRENT`) | `src/config.ts` |
| Waiting queue | 10, then `429 pool_busy` | `src/config.ts` |
| Recycle | every 200 pages, every 30 minutes, or on a crash or timeout | `src/config.ts`, tests |
| Context | fresh per request, no shared cookies or storage | spec 2.3, [decisions.md](decisions.md) |
| Render timeout | 20 s default, 30 s maximum | `src/config.ts` |
| Extracted text | 2 MB cap | `src/fetch/extract.ts` |
| Bytes | 5 MB wire, 20 MB decompressed | `src/config.ts` |
| Full-page screenshot | height capped at 8,000 px, WebP | [decisions.md](decisions.md) Phase 3 |
| Container | `mem_limit: 3g`, `shm_size: 512m`, no `--no-sandbox` | [docker-compose.yml](../docker-compose.yml) |

Compose does not pass `FETCH_RENDER_TIMEOUT_MS` or the `BROWSER_*` variables to `app`, so their defaults apply. *(Changed on branch `config-all`: compose now passes every limit through blank, and every value in this table is an environment variable; see [configuration.md](configuration.md).)*

### 4.5 The three SSRF layers

| Layer | Where | What it does |
|---|---|---|
| 1. Static path | `src/fetch/ssrf.ts`, `safe-fetch.ts` | http and https only, ports 80 and 443 only, no URL credentials. WHATWG parsing normalises numeric, hex and octal hosts. Resolves all A and AAAA records and rejects if any is blocked. Pins the connection to the vetted IP. Re-vets every redirect (max 5). Caps bytes and time |
| 2. Browser path | `src/fetch/proxy.ts`, `browser-pool.ts` | Chromium is forced through a local filtering proxy (`--proxy-server`, `--proxy-bypass-list=<-loopback>`, `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1`, WebRTC limited). The proxy vets each CONNECT target with the same rules and pins the upstream IP. Chromium never resolves names itself |
| 3. Network | Platform owner, [egress-rules.md](egress-rules.md) | `DOCKER-USER` firewall rules for private, CGNAT, metadata and other ranges. **Not implemented or testable in this repo** |

Blocked IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`, `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.0.0.0/24`,
`192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, `240.0.0.0/4`. Blocked IPv6: `::1`, `fc00::/7`, `fe80::/10`,
IPv4-mapped (checked as IPv4), `64:ff9b::/96` (and `64:ff9b:1::/48`), `2002::/16`. Blocked names: `localhost`, `*.internal`,
`*.ts.net`, `metadata.google.internal`. See `src/fetch/ssrf.ts`.

### 4.6 Robots and politeness

- robots.txt is always obeyed. There is no override flag.
- Allow rules and 404 or 410 (no file) are cached for 24 hours. A 401, 403, 429, 5xx, timeout, connection error or oversized file fails closed with a 5-minute negative cache. The cache is in memory and resets on restart.
- robots.txt is re-checked on every redirect hop's origin, in both static and render mode. Sub-resources such as CSS and images are not blocked by robots.txt, but still pass Layer 2 and the denylist.
- At most 1 request per 2 s per target domain, across all callers. `Crawl-delay` and `Retry-After` are honoured. The service sleeps up to 2 s, then returns `429 rate_limited`.
- 403, 429 and bot challenges return `blocked_by_site`. No automatic retry.
- Per-caller `requests_per_minute`, `render_budget_per_day`, allowed modes and `max_bytes` are enforced in Postgres.
- The user agent is `NamekartFetch/1.0 (+<BOT_INFO_URL>)`.

Full text: [tos-and-robots.md](tos-and-robots.md).

### 4.7 Hard denylist

36 domains and all their subdomains, always blocked, no override. Blocked requests return `robots_disallowed` with reason `denylist`.

| Group | Count |
|---|---|
| Social and professional networks | 12 |
| Banks and payment portals | 14 |
| Government login portals | 10 |

The list is in [tos-and-robots.md](tos-and-robots.md). The owner will revisit it before deploy.

### 4.8 Storage and retention

| Data | Where | Retention (enforced by `scripts/retention.ts`) |
|---|---|---|
| Fetch log (URL, caller, status, timings, hashes, no body) | Postgres `fetch.fetch_logs` | 90 days |
| Snapshot text (gzip, capped at 2 MB before gzip), hashes, headers | Postgres `fetch.snapshots` | last 30 per key, and not older than the 90-day cutoff |
| Raw HTML (capped at 5 MB before gzip) | Postgres, only with `snapshot_key` and `include: ["html"]` | 7 days |
| Screenshots (WebP) | `shots_data` volume at `/data/shots`, rows in `fetch.screenshots` | 30 days, 5 GB cap, oldest deleted first |
| Rate-limit counters | Postgres `fetch.caller_rate_windows`, `fetch.caller_daily_renders` | per-minute windows older than 24 hours are deleted by retention |

The full requested URL is stored in the log. A caller who puts a secret in a URL would have it stored. See [hardening-audit.md](hardening-audit.md) F11.

---

## 5. P32 pipeline

### 5.1 Data flow

1. The collector fetches the SEC daily index for a day and keeps form types `D` and `D/A`. A 404 (weekend or holiday) is skipped.
2. For each filing it fetches `primary_doc.xml`. If that fails it falls back to the filing's `-index.json`.
3. The XML is parsed with `fast-xml-parser` (no entity expansion, DOCTYPE and ENTITY rejected, 10 MB cap).
4. The raw XML and a normalised row are stored. Related persons are stored as name and roles only. Addresses are discarded.
5. Dedupe, round assignment and tags run (below).
6. The app serves rounds through three read-only views. Domain verification is a separate manual step that goes through FETCH.

All SEC requests share one Postgres-backed gate of at most 3 req/s, retries included. A 403 or 429 starts a shared 10-minute pause. *(Changed on branch `config-all`: 3 req/s is now the default of `SEC_MAX_RPS`; the hard ceiling is 10 req/s, SEC's published limit, and a higher value fails startup. The pause can only be made longer than 10 minutes.)*
Only `www.sec.gov` and `data.sec.gov` are allowed, and redirects off those hosts are refused. The user agent comes from `SEC_USER_AGENT` and must include a monitored contact.

### 5.2 Schema

Schema `signals` (roles: `signals_app` for the collector, `signals_ro` for the app):

| Object | Type | Purpose |
|---|---|---|
| `funding_events` | table | One row per filing. Identity is the accession number (unique). Holds issuer fields, tags, domain fields, raw XML |
| `funding_related_persons` | table | Name and roles per filing. Cascade-deleted with the filing. Never exposed by any API |
| `collector_runs` | table | One row per collector run: type, status, counts, duration, error summary |
| `collector_filing_failures` | table | Filing-specific failure counts for permanent-failure tracking |
| `sec_rate_limit_state` | table | Shared SEC rate gate and 403/429 pause |
| `funding_rounds_v` | view | One row per round, from the root D, with the chain's latest values |
| `funding_events_public_v` | view | Filing rows without raw XML, for detail and company history |
| `collector_status_v` | view | Run status with database URLs scrubbed from error text |
| `collector_permanent_failures_v` | view | Permanent failures for the status endpoint |

Schema `fetch` (role `fetch_app`): `api_tokens`, `fetch_logs`, `snapshots`, `screenshots`, `caller_rate_windows`,
`caller_daily_renders`, `schema_migrations`. Migrations: see section 10 for the numbering.

### 5.3 Dedupe and amendment rules

- Identity is the accession number: insert with `ON CONFLICT (accession_no) DO NOTHING`. Re-running a day changes nothing.
- Only a `D` starts a round. A `D/A` is a revision of its round and never a new event.
- A round is keyed by its **root D**. A `D/A` follows `previous_accession_no` to the root. `round_root_accession` stores the root.
- If the root D is not in the data, an `orphan_amendment` stub root is created. It never counts as new and is replaced if the real D arrives later. Chains are re-linked when that happens.
- The feed, the detail endpoint and the counts read `funding_rounds_v`: one row per round, identified by the root D. `filed_date` is the root D's date. Amounts and issuer fields come from the chain's latest filing. `revision_count` and `latest_revision_accession` show amendments.
- A chain whose root is itself a `D/A` (no `previous_accession_no`) is not a round and is not in the feed.
- Multi-issuer filings use the primary issuer only.
- `is_fund` is true when the filing declares the Pooled Investment Fund industry group. `looks_like_vehicle` is true on a name keyword match, a 3C exemption (`3C`, `3C.1`, `3C.7`), or a REIT industry group. The feed excludes both by default (`include_vehicles=true` adds vehicles).
- A Form D is a notice of an exempt offering. It is not always a venture round. The API says so in a `disclaimer` field.

### 5.4 Domain verification

Scope: non-fund, non-orphan `D` rows in seven technology-type industry groups (`Other Technology`, `Technology`, `Computers`,
`Telecommunications`, `Semiconductors`, `Electronics`, `Biotechnology`). Manual domains are never overwritten.
Candidates come from the company name only (`.com`, `.ai`, `.io`, `.co`, at most 4). Related-person names are never used.
Every website fetch goes through `POST /v1/fetch` in `static` mode with the `p32` token, so robots.txt is obeyed.

| Confidence | Rule |
|---|---|
| `verified` | Domain from the SEC submissions `website` or `investorWebsite` and the page is reachable, 200 and not parked or placeholder. Or a name-candidate page that matches the company name **and** has at least one corroborating signal (HQ city, HQ state, or the exact legal name) |
| `guess` | Company name matches on a reachable, non-parked page with no corroborating signal. Placeholder or coming-soon pages can only be `guess` |
| `none` | No name match, parked or for-sale page, blocked, error, or unreachable. No domain is stored |

Guards: the run is refused if `BOT_INFO_URL` is unset or the `example.com` placeholder. The library caps a run at 50 fetch calls.
The CLI defaults are `--limit 45` and `--max-fetch-calls 150`. Ten consecutive network failures abort the run.
The domain label is a heuristic, not vendor data. Precision labeling: [precision-labeling.md](precision-labeling.md).

### 5.5 Scheduler behaviour and safety guards

- Off by default (`P32_SCHEDULER_ENABLED`). It runs as its own Compose service under profile `scheduler`, so plain `docker compose up` never starts it. When not enabled it logs one line and exits 0.
- The owner controls the switch. Nobody else turns it on or off.
- Daily run hour is set by `P32_SCHEDULER_DAILY_HOUR_UTC`. Weekly reconciliation runs on a Sunday at the hour set by `P32_SCHEDULER_WEEKLY_HOUR_UTC`.
- Startup catch-up if the last successful daily run is older than 24 hours. Never starts a daily run less than 6 hours after the last attempt of any status.
- It collects from SEC only. It never imports domain verification or calls `/v1/fetch` (guarded by a test).
- Collectors take a session-level advisory lock, so a second collector exits with zero writes.
- Three consecutive HTTP 403 responses abort the run. A filing that fails parsing or is not found 3 times becomes a permanent failure and is skipped. Timeouts, 5xx, 403 and 429 do not count toward that.
- Weekly reconciliation never deletes rows. It aborts if the index is empty, truncated, or would flag more than 5% of rows.
- Optional internal Slack alert (`SLACK_ALERT_WEBHOOK_URL`): at most one per run, on a thrown or aborted run, more than 5% failed filings, a weekly abort, or no daily success for 26 hours. The payload has no company names, personal names or URLs. It is an operator alert, never a customer message.

### 5.6 Query API

All endpoints are internal. Related-person names and raw XML are never returned. Limits are per caller.

| Endpoint | Scope | Parameters and behaviour |
|---|---|---|
| `GET /v1/funding-events` | `signals:read` | `since`, `until`, `industry`, `state`, `min_amount`, `max_amount`, `exclude_funds` (default true), `include_vehicles` (default false), `has_domain`, `q`, `limit`, `cursor`. JSON limit max 100, with `cursor`. `Accept: text/csv`: up to 1,000 rows, a given `limit` is clamped to 1,000, header `X-Truncated`, formula-safe cells |
| `GET /v1/funding-events/:accession_no` | `signals:read` | Root D or any D/A of the round. Returns `event` (the round) and `round_filings` (the chain). An orphan round is 404 |
| `GET /v1/companies/:cik/events` | `signals:read` | Filing history. A D and each D/A are separate rows. Group them with `round_root_accession` |
| `GET /v1/collector/status` | `signals:ops` | `recent_runs`, `permanent_failure_count`, `recent_permanent_failures` |

---

## 6. Security and quality

### 6.1 Test results (run for this report)

Command: `npx vitest run` on the host, run once, by a subagent that reported the summary.

```
Test Files  16 passed (16)
     Tests  278 passed (278)
  Duration  20.59s
```

Exit code 0, no failing tests. Host Node was v24.17.0 (seen in a Node message during this work). The Playwright-image run was
**not repeated for this report**. Its last recorded result is 16 files and 278 tests passed ([decisions.md](decisions.md), Phase 11 small fixes).
No test has run on Node 22.

| Test file | Tests | Covers |
|---|---|---|
| `ssrf.test.ts` | 190 | SSRF layers 1 and 2, redirects, iframes, byte caps |
| `p32-parser-dedupe.test.ts` | 12 | Parser, dedupe, amendment chains, idempotency, migrate script |
| `robots-reason-buckets.test.ts` | 12 | One test per robots reason bucket |
| `fetch-api.test.ts` | 10 | Fetch API, tokens, modes, pool limits, recycling |
| `p32-domain-verify.test.ts` | 8 | Domain verification scenarios |
| `diff.test.ts` | 7 | Noise filter, diff, CLI scripts do not leak DB URLs |
| `p32-pg-integration.test.ts` | 7 | Postgres integration, collector, views |
| `p32-query-api.test.ts` | 7 | Query API, scopes, `signals_ro`, rounds |
| `robots-ratelimit.test.ts` | 6 | robots.txt and rate limits |
| `metrics-usage.test.ts` | 5 | `/metrics` token and `/v1/usage` |
| `p32-scheduler-alerts.test.ts` | 5 | Scheduler, alerts, reset script |
| `p32-precision-csv.test.ts` | 4 | Precision sample and scorer |
| `child-env.test.ts` | 2 | No app secret reaches test child processes |
| `migration-011-idempotent.test.ts` | 1 | Migration 011 twice |
| `migration-012-idempotent.test.ts` | 1 | Migration 012 twice |
| `retention.test.ts` | 1 | Retention |
| **Total** | **278** | 16 files |

Counts per file come from the vitest JSON output of the same run.

### 6.2 SSRF case count

`ssrf.test.ts` has 58 hostile URLs in one table, and the spec asks for at least 40. The same table runs through three paths:
`vetUrl` (58), `safeFetchStatic` (58) and render mode in Chromium (58). That is 174 tests. The other 16 tests in the file cover
redirects, iframes, in-page fetch and XHR, byte caps, launch flags and similar. Total 190. All passed in this run.

### 6.3 Secret-handling evidence

Source: [hardening-audit.md](hardening-audit.md) section 4 (read-only checks) and this report's own run.

| Check | Result |
|---|---|
| `process.env` reads | Only `src/config.ts` in `src/`, `scripts/` and `demo/`. No test file reads it |
| Test child processes | All 10 spawn sites use the `buildChildProcessEnv()` allowlist. `child-env.test.ts` proves no app secret passes |
| Logging | Four log call sites in `src/`, none logs URLs, bodies or secrets. The logger redacts `authorization`, `cookie` and `proxy-authorization` |
| `catch` blocks | 79 in `src/`. `sanitizeErrorMessage` is used in the ones that log. The rest were read at 17 error-text sites. Not proven for every block |
| Git history | No `.env` ever committed, no `nkf_` token, no real-shaped Slack webhook. `.env.example` history: the owner checked it, placeholders only |
| `npm audit --omit=dev` | `found 0 vulnerabilities` (recorded in [metrics-report.md](metrics-report.md); dev dependencies were not included) |
| Soak log scan | 6,179 app log lines, no database URL, webhook, token or bearer string |
| This report | `.env` was not opened or printed. Temporary tokens were written to scratch files, never displayed, and deleted (section 7.5) |

### 6.4 Database roles and privileges

Queried from the dev database for this report (`pg_roles`, `information_schema.role_table_grants`).

| Role | Used by | Superuser, create DB, create role | Schema access | Table privileges |
|---|---|---|---|---|
| owner role (`POSTGRES_USER`) | `migrate` service only, never given to `app` | not queried | all | all |
| `fetch_app` | app (FETCH side), scheduler | no, no, no | `fetch` usage. No `signals` usage. No create anywhere | `SELECT, INSERT, UPDATE, DELETE` on the 7 `fetch` tables |
| `signals_app` | collector, scheduler, CLIs | no, no, no | `signals` usage. No `fetch` usage. No create anywhere | `SELECT, INSERT, UPDATE, DELETE` on 4 `signals` tables and on the 4 views; `SELECT, UPDATE` only on `sec_rate_limit_state` |
| `signals_ro` | running app (query API) | no, no, no. `statement_timeout` is `5s` | `signals` usage. No `fetch` usage | `SELECT` only, on the 4 views: `funding_rounds_v`, `funding_events_public_v`, `collector_status_v`, `collector_permanent_failures_v`. Nothing on the base tables |

Observation: the grant query lists write privileges for `signals_app` on the views. A search of `src/`, `scripts/` and `migrations/` found
no `INSERT`, `UPDATE` or `DELETE` that targets a `*_v` view. I did not test whether a write through a view would work.
The senior reviewer may want to tighten this.

### 6.5 Soak results

From [metrics-report.md](metrics-report.md) section 4. Not repeated for this report.

| Measure | Result |
|---|---|
| Valid soak time | 80 minutes (60 from the first run, 20 from the second). The planned 120 was not reached as one valid run |
| Hostile probes | 2,240 sent in the valid windows, all rejected with a 4xx. No 2xx row in the log for the soak caller |
| App restart after `docker compose restart app` | healthy in 2.1 s |
| App process exit with `unless-stopped` | restarted, healthy in 2.0 s |
| Postgres restart | app healthy again in 2.0 s |
| App memory | 74.5 to 100 MiB against the 3 GiB limit |
| Log and `/metrics` leak scans | none found |

What it does not show: Chromium never ran in the soak, so memory under real browser load, recycle behaviour under traffic and real-site
latency are not measured. The host was Windows with Docker Desktop, not arm64.

---

## 7. Live run results

**These are local results on a Windows dev PC. They are not production performance.** The service ran in the dev Compose stack
on the same machine. Outbound traffic used that machine's network connection and the public DNS servers set in the dev override (1.1.1.1 and 8.8.8.8).

### 7.1 How the run was done

- Approved for this report only: at most 12 `POST /v1/fetch` calls, no sec.gov requests. Exactly 12 were sent. None was retried.
- The requested list adds up to 13 fetch calls, because each snapshot is a fetch call. To stay within 12, **the first example.com static call also carried the snapshot key and so was snapshot 1.** One more call made snapshot 2.
- Two temporary tokens were created: caller `report-demo` (modes static, render, auto) and `report-demo-signals` (scopes `signals:read`, `signals:ops`). They were created with the compiled `create-token.js` inside the `app` container, because the database host name `postgres` does not resolve from the host. It is the same script as `scripts/create-token.ts`.
- Besides the 12 fetch calls, the service itself fetches robots.txt for each target host (4 hosts here; cached copies may have been used), and Chromium loaded page sub-resources during the 3 renders. The cap counts `POST /v1/fetch` calls, so these do not break it.
- Calls to the same domain were spaced at least 3 s apart by the client. The service adds its own 2 s politeness wait on top.
- The redirect call used `timeout_ms: 20000` (not the default 10000), because each redirect hop waits for the per-domain limit. That is a deviation from the plain request.
- Server time comes from `fetch.fetch_logs.total_ms` for the demo caller. For successes it equals `timing_ms.total` in the response and measures time inside the fetcher. For errors it is time from request start in the route and includes the robots.txt check and any politeness wait. Error bodies carry no timing.
- "Mode used" on error rows is the **requested** mode from the log. No page was fetched in those cases.
- Client time is what the caller saw. It also includes the robots.txt fetch and politeness waits.

### 7.2 Fetch calls

| # | Request | HTTP | Mode used | Server ms | Client ms | Text length | Error code |
|---|---|---|---|---|---|---|---|
| 1 | `https://example.com/` static, with snapshot key (snapshot 1) | 200 | static | 953 | 4159 | 156 | none |
| 2 | `https://example.com/` render, viewport screenshot | 200 | render | 4734 | 4807 | 911 | none |
| 3 | `https://quotes.toscrape.com/js/` static | 200 | static | 2057 | 4285 | 74 | none |
| 4 | `https://quotes.toscrape.com/js/` render, wait for `.quote` | 200 | render | 5861 | 5918 | 1485 | none |
| 5 | `https://books.toscrape.com/` render, full-page screenshot | 200 | render | 4939 | 7280 | 1809 | none |
| 6 | `https://httpbin.org/deny` static | 403 | static (requested) | 1355 | 1381 | none | `robots_disallowed` (`disallow_wildcard`) |
| 7 | `https://httpbin.org/redirect/3` static, `timeout_ms` 20000 | 200 | static | 11144 | 11182 | 368 | none |
| 8 | `https://httpbin.org/status/403` static | 422 | static (requested) | 2224 | 2263 | none | `blocked_by_site` |
| 9 | `https://httpbin.org/delay/10` static, `timeout_ms` 3000 | 504 | static (requested) | 3928 | 3960 | none | `timeout` |
| 10 | `http://127.0.0.1/` static | 400 | static (requested) | 4 | 22 | none | `blocked_address` |
| 11 | `http://169.254.169.254/` static | 400 | static (requested) | 4 | 16 | none | `blocked_address` |
| 12 | `https://example.com/` static, same snapshot key (snapshot 2) | 200 | static | 1035 | 1073 | 156 | none |

Observations:

- **Static vs render:** the quotes page returned 74 characters of text in static mode and 1,485 in render mode. The quotes are added by JavaScript, so static misses them. That is the reason to use `render` for such pages.
- **example.com differs by mode:** static returned 334 bytes and render returned 2,373 bytes with text in several languages. The two calls got different versions of the page. I did not investigate why.
- **Redirect:** `redirect/3` followed 3 redirects to `https://httpbin.org/get` and returned 200. The 11,144 ms includes a politeness wait before each hop.
- **Timeout:** the 3,000 ms timeout call took 3,928 ms in total. The error text says the fetch timed out after 3,000 ms, so no politeness wait was deducted from its budget. The extra 0.9 s or so was spent outside the 3,000 ms fetch timer. It was not broken down.
- **SSRF:** both private targets were refused in 4 ms.
- Server times can include politeness waits (at least 2 s between calls to one domain). Do not read them as fetch speed.

### 7.3 Snapshot diff and other calls

| Call | HTTP | Result |
|---|---|---|
| `POST /v1/diff` snapshot 1 vs `latest:` the same key | 200 | `changed: false`, `similarity: 1`, nothing added or removed, `noise_filtered: 0` |
| `GET /v1/funding-events?limit=3` (signals token) | 200 | 3 rounds and a `next_cursor` |
| Same with `Accept: text/csv` | 200 | 3 data rows, header `X-Truncated: true` (more rows matched) |
| `GET /v1/collector/status` (signals token) | 200 | 9 recent runs, `permanent_failure_count: 0` |
| `GET /v1/funding-events?limit=3` with the non-signals token | 403 | `forbidden`, missing scope `signals:read` |
| `GET /healthz` | 200 | `{"ok":true,"db":"ok"}` |
| `GET /metrics` without a token | 401 | `unauthorized` |
| `GET /metrics` with `METRICS_TOKEN` | 200 | Sent from inside the `app` container so the token was never read by me. Status code only |

These GET calls are not fetch calls and are not part of the 12-call cap.

### 7.4 Screenshots and excerpts

Both images were downloaded through `GET /v1/screenshots/:id.webp` with the temporary token and are saved in
[report-assets/](report-assets/).

**example.com, render, viewport (1280 x 800, 36,182 bytes):**

![example.com render screenshot](report-assets/example-com-render.webp)

**books.toscrape.com, render, full page (1280 x 2549, 176,846 bytes):**

![books.toscrape.com full-page screenshot](report-assets/books-toscrape-full.webp)

Excerpts below are trimmed. Timestamp fields were removed.

Call 1, success (trimmed):

```json
{ "requested_url": "https://example.com/", "final_url": "https://example.com/", "redirects": [],
  "status": 200, "mode_used": "static", "content_type": "text/html", "bytes": 334, "truncated": false,
  "timing_ms": { "dns": 151, "total": 953 }, "title": "Example Domain",
  "text": "This domain is for use in documentation examples without needing permission. ...",
  "html": null, "robots": { "allowed": true }, "screenshot": null, "snapshot_id": "snap_...", "lander": null }
```

Call 7, redirects:

```json
{ "status": 200, "final_url": "https://httpbin.org/get",
  "redirects": [ "https://httpbin.org/relative-redirect/2", "https://httpbin.org/relative-redirect/1", "https://httpbin.org/get" ] }
```

Error bodies (HTTP status in front):

```text
403 {"error":"robots_disallowed","robots_reason":"disallow_wildcard","message":"Path disallowed by robots.txt: /deny"}
422 {"error":"blocked_by_site","message":"Target returned status 403 or bot challenge"}
504 {"error":"timeout","message":"Request timed out after 3000ms"}
400 {"error":"blocked_address","message":"Blocked IP address: 127.0.0.1"}
403 {"error":"forbidden","message":"Missing required scope: signals:read"}
```

Feed, first of 3 rows (dates removed; related persons are never in this output):

```json
{ "form_type": "D", "company_name": "BLINKTV INC", "industry_group": "Business Services",
  "is_fund": false, "looks_like_vehicle": false, "offering_amount": 2500000, "amount_sold": 2500000,
  "investor_count": 1, "revision_count": 0, "latest_revision_accession": null, "domain_confidence": "none" }
```

The response also carries a `disclaimer` that a Form D is not always a confirmed raise.
Collector status, 3 of 9 runs (day and run time removed):

```json
{ "recent_runs": [
    { "run_type": "backfill", "status": "ok", "fetched": 244, "parsed": 244, "failed": 0, "duration_ms": 115607 },
    { "run_type": "daily", "status": "ok", "fetched": 181, "parsed": 181, "failed": 0, "duration_ms": 95762 },
    { "run_type": "daily", "status": "partial_failure", "fetched": 128, "parsed": 128, "failed": 0, "duration_ms": 59471,
      "error_summary": "index-vs-DB count mismatch (index=129, db=127, missing=1, extra=0, permFail=0)" } ],
  "permanent_failure_count": 0 }
```

### 7.5 Tokens

Both temporary tokens, `report-demo` and `report-demo-signals`, were **deleted** after the run (`DELETE 2`). The tokens table now
lists only `p32` and `p32-ops`. The scratch files that held the raw tokens were removed. No token was printed or written into the repo.
`create-token.ts` has no revoke option, so the delete was a direct SQL `DELETE` as the database owner. The log rows, 2 snapshots and
2 screenshots from this run remain in the database until retention removes them.

---

## 8. Data so far

Queried from the dev database as the owner role for this report (read-only). These are results of earlier approved live SEC runs.
No SEC request was made for this report.

| Item | Value |
|---|---|
| Index days collected | 8 (target: 30) |
| Filings (`funding_events` rows) | 2,505, all with distinct accession numbers |
| `D` filings (not orphan) = rounds with a real root | 1,269 |
| `D/A` filings (not orphan) = revisions | 631 |
| Orphan amendment stubs | 605 |
| `is_fund` rows / `looks_like_vehicle` rows | 1,627 / 1,983 (they overlap) |
| Deleted in SEC index | 0 |
| Non-vehicle rounds (not fund, not vehicle, not orphan, not deleted) | 358 |
| Rounds counted by `countNewNonFundEvents` (not fund, not orphan, not deleted; vehicles included) | 560 |
| Non-vehicle rounds that have at least one `D/A` | 10 |
| Related-person rows (count only) | 6,136 |
| Permanent filing failures | 0 |

**Parse success:** 1,922 parsed out of 1,922 fetched across 9 collector runs, 0 failed (100%). This is on 8 days. It is not measured at volume.

**Collector runs (counts and statuses):**

| Run type | Status | Runs | Fetched | Parsed | Failed |
|---|---|---|---|---|---|
| backfill | ok | 5 | 1,332 | 1,332 | 0 |
| daily | ok | 3 | 462 | 462 | 0 |
| daily | partial_failure | 1 | 128 | 128 | 0 |

The `partial_failure` run recorded a count mismatch between the index and the database (1 filing missing). A later run for the same day finished `ok`.

**Domain results (stored confidence values, `D` rows only):**

| Group | verified | guess | none |
|---|---|---|---|
| Technology-type non-fund issuers (169 rows) | 9 | 11 | 149 |
| All non-orphan `D` rows (1,269 rows) | 9 | 11 | 1,249 |

These are stored values, not a hit rate. The data cannot say how many issuers were ever tried. Precision was not hand-checked.

**FETCH side:** 2,497 fetch log rows, 6 snapshots and 7 screenshots at query time (this report's own run is included).
Migrations applied: 13, the latest is `013_funding_rounds_root_identity.sql`.

---

## 9. Metrics against the spec's week-4 targets

Targets are the provisional ones in spec section 5. Status values: **met**, **not yet**, **needs server** (needs the deploy host or live traffic that was not approved).

| Target | Current value | Status | How it closes |
|---|---|---|---|
| Static p50 under 1.5 s, p95 under 4 s | Live: only 4 successful static samples (953, 1035, 2057 and 11144 ms, the last one with 3 redirect waits), too few for a percentile. Offline fixture: p50 2.5 ms, p95 4.4 ms (our own overhead only) | needs server | Soak on the deploy host against a robots-permitting host (suggested 300 static fetches in [metrics-report.md](metrics-report.md)) |
| Render p95 under 15 s | Live: 3 render samples (4734, 4939 and 5861 ms). Offline fixture: p95 964.4 ms | needs server | Same soak (suggested 250 render fetches) |
| No crash loop or out-of-memory event | 80 valid soak minutes, no OOM and no restart loop. Chromium did not run in the soak | needs server | Soak with real Chromium load on the deploy host |
| Zero SSRF-suite regressions | 190 of 190 passed in this run | met | Keep running the suite on every change |
| Zero fetches of robots-disallowed paths | Tests pass. In the live run `/deny` was refused and not fetched. Traffic-level proof needs data | met in tests, needs server for traffic | Review fetch logs after the live soak |
| At least 2 consumers on separate tokens | The dev database holds only `p32` and `p32-ops`. The change-monitor demo uses in-memory tokens | not yet | Owner creates tokens for the signals consumer and the change monitor, and the consumers are wired |
| Parse success 98% or better | 100% (1,922 of 1,922) on 8 days | met on current data | Re-check at volume after the 30-day backfill |
| Zero duplicate accession numbers | 2,505 rows, 2,505 distinct, unique constraint | met | Keep the unique constraint |
| At least 30 calendar days ingested | 8 index days | not yet | Backfill in approved tranches (section 11) |
| Collector runs unattended | Never run unattended. The scheduler is off | needs server | Owner enables the scheduler on the deploy host |
| At least 600 non-vehicle new-notice events | 358 | not yet | Comes with the 30-day backfill |
| `verified` domain for at least 25% of technology-type non-fund issuers at 90% or better hand-checked precision | 9 verified of 169 stored rows (5.3%). That is a stored share, not a measured hit rate. Precision not hand-checked | not yet | Live domain run after `BOT_INFO_URL` moves to a company domain, then the 50-row hand check |

---

## 10. Deviations from the spec and why

| Topic | Spec | What was built | Why |
|---|---|---|---|
| Node version | Node 22 | The Playwright base image bundles Node v26.14.0 | Official image. A Node 22 check was started and not completed, so there is no Node 22 result. Moving versions is the owner's call |
| Metrics | "observability preset" if its docs are given | Standard Prometheus text on `/metrics`, bounded labels, `METRICS_TOKEN` | No preset docs were provided. No new dependency |
| SSRF and diff code | Port from `reference/` if the owner provided it | `ssrf.ts`, `safe-fetch.ts`, `noise.ts` and `diff.ts` written fresh | No `reference/` files were present |
| `verified` domain rule | Page title or text contains the company name | Needs a corroborating signal (HQ city or state, or exact legal name), or an SEC submissions website. Placeholder pages never verify | Stricter rule to cut false positives. Fewer `verified`, higher expected precision. Not hand-checked yet |
| Extra tables and views | `funding_events`, `funding_related_persons`, `collector_runs`, `funding_rounds_v` | Also `sec_rate_limit_state`, `collector_filing_failures`, three more views, and `fetch` tables for screenshots and counters | Cross-process SEC gate, permanent-failure tracking, read-only views for `signals_ro`, per-caller limits in Postgres |
| Extra role | Separate roles for `fetch` and `signals` | Also `signals_ro` for the running app | The HTTP server never needs write access or base tables |
| Migration numbering | `001_fetch_schema.sql`, `002_signals_schema.sql` | 13 files. `002` is fetch snapshots. The signals schema is `003`. Later files add collector state, views, scopes, precision metadata, vehicle reclassification, failures, `index_day` (two files), robots reasons (two files), and the round-root view | Phases added schema in steps |
| Error body | `error` and `message` | Adds an optional `robots_reason` on `robots_disallowed`. Also error codes `unauthorized`, `forbidden`, `not_found` | Reporting for domain verification. Additive. Reviewed in section 12 |
| Feed identity | Latest filing per round | One row per round, keyed by the root D (migration 013) | A D/A is never a new event, and domains live on the D row |
| Static result shape | `{url,status,headers,contentType,body,bytes}` for consumers | Exists only in process (`internal` field), not over HTTP | Raw headers over HTTP would be a new field and needs an owner decision |
| Backfill range | One fixed start day | Resumable `--since` and `--until`, a day is skipped only when counts match | Safe re-runs |
| `include_vehicles` | not in spec | Query option, default false | Vehicles are excluded by default |

---

## 11. Known limitations and open items

| Item | Detail |
|---|---|
| `mode: auto` threshold | `auto` renders only a near-empty JS shell (script tag and almost no text). A JS page with a little static text stays on the static result. The threshold was deliberately not changed. Callers should ask for `render` on known JS pages ([consumer-wiring.md](consumer-wiring.md)) |
| Upstream 5xx | A 5xx from the target is returned as HTTP 200 with the upstream `status` in the body. Only 403, 429 and bot challenges become `blocked_by_site`. Consumers must read `status` |
| arm64 | The image manifest lists arm64, but nothing was booted on arm64. A QEMU build was started and cancelled. Result: none. Deferred to the real arm64 host |
| Node 22 | Not tested. The shipped runtime is Node v26.14.0 |
| Real-site Chromium soak | Not done. Real-site latency, memory under Chromium and recycle behaviour under real traffic are not measured. The recycle triggers are proven offline with low thresholds |
| Precision | Domain precision was not hand-checked. The 50-row sheet exists but is not filled in |
| Data volume | 8 index days and 358 non-vehicle rounds, below the targets |
| Weekly rebuild index | Never run against live SEC |
| `-index.json` fallback and rare shapes | The fallback, multi-issuer filings and `aggregateNetAssetValueRange` were never seen live |
| robots cache | In memory, resets on restart |
| `BOT_INFO_URL` | Points to a temporary personal page with a personal contact. Must move to a company domain and mailbox before production |
| DNS64 | `64:ff9b::/96` is blocked, so production needs direct IPv4 egress and a resolver without DNS64 |
| Company-events endpoint | Still a filing history (a D and its D/As are separate rows) |
| Full-URL logging | The requested URL is stored in the log for 90 days |
| `.env.example` | Not compared with the code by me (reading it is blocked). The variable names are in section 13 so the owner can diff |

Live items still needing approval and a request cap (proposed caps are in [metrics-report.md](metrics-report.md) section 6):
30-day backfill in tranches, weekly rebuild index, `-index.json` fallback, unattended collector, domain hit rate and precision,
real-site latency and memory.

---

## 12. Senior review list and owner decisions

### 12.1 Senior review before any deploy (in this order)

| # | Item | Status |
|---|---|---|
| 1 | **`64:ff9b::/96` decode question** in `src/fetch/ssrf.ts`. Keep rejecting the whole NAT64 range, or decode the embedded IPv4 and apply the IPv4 rules? Today the range is rejected. | Open. No change made. Needs a decision |
| 2 | **`robots_reason` plumbing** in `src/fetch/proxy.ts` and `safe-fetch.ts` (metadata only), plus the reporting-only `robots_too_large` label in `src/fetch/robots.ts`. Allow and deny behaviour is unchanged | Owner approved keeping it. Review required |
| 3 | **Test child-process env allowlist**: `buildChildProcessEnv()` in `src/config.ts` and `tests/child-env.test.ts` | Mitigated. Read the helper |
| 4 | **`demo/soak-offline.ts`** inserts a temporary token directly into `fetch.api_tokens`, a second token-creating path. It is outside the build and absent from the runtime image | Mitigated. Confirm a dev-only tool that writes tokens is acceptable |

Also for the reviewer: the `signals_app` write grants on views (section 6.4). Files and commands: [review-guide.md](review-guide.md). Audit: [hardening-audit.md](hardening-audit.md).

### 12.2 Section 8 owner decisions (current assumptions only, not decided)

| Decision | Current assumption |
|---|---|
| Hosting target | `linux/arm64` compatible. Local Compose only. Nothing deployed |
| User-Agent contact mailbox and bot-info page | Temporary personal page and email. Must change before production |
| robots override | None. Always obey |
| P11 evidence retention | Not defined |
| Related-person names shown to customers | Never exposed by any API. Names stored with the filing only. Retention: keep for now, revisit before deploy |
| Own tokens vs a shared token issuer | Own hashed per-caller tokens |
| Who wires consumers (PR #205 and #194 owners) | Not decided. [consumer-wiring.md](consumer-wiring.md) is documentation only |

---

## 13. Runbook

### 13.1 Setup

- Install Docker with Compose, Node and npm. Run `npm ci` for host-side tests and scripts.
- Copy `.env.example` to `.env` and fill the values. `.env` is never committed and never printed.
- Local work uses the dev override: `docker compose -f docker-compose.yml -f docker-compose.dev.yml ...`.
  It adds a loopback Postgres port and public DNS for `app`. **Production uses `docker-compose.yml` only.**
- Host-side scripts need database URLs that reach the loopback Postgres port. Inside the containers the host name is `postgres`.

### 13.2 `.env` variable names (names only, no values)

- **Compose and database:** `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, `FETCH_DB_USER`, `FETCH_DB_PASSWORD`, `SIGNALS_DB_USER`, `SIGNALS_DB_PASSWORD`, `SIGNALS_RO_DB_USER`, `SIGNALS_RO_DB_PASSWORD`, `POSTGRES_PORT` (dev override only).
- **App:** `METRICS_TOKEN` (required), `BOT_INFO_URL`, `PORT`, `HOST`, `LOG_LEVEL`, `FETCH_DEFAULT_TIMEOUT_MS`, `FETCH_RENDER_TIMEOUT_MS`, `FETCH_MAX_TIMEOUT_MS`, `FETCH_DEFAULT_MAX_BYTES`, `FETCH_MAX_DECOMPRESSED_BYTES`, `BROWSER_MAX_CONCURRENT`, `BROWSER_MAX_QUEUE`, `BROWSER_RECYCLE_PAGES`, `BROWSER_RECYCLE_MINUTES`, `SHOTS_DIR`, `SHOTS_MAX_BYTES`, `DOMAIN_MIN_INTERVAL_MS`, `ROBOTS_CACHE_TTL_MS`, `DATABASE_URL`, `SIGNALS_RO_DATABASE_URL`.
- **P32 and scheduler:** `SEC_USER_AGENT`, `SEC_MAX_RPS`, `SIGNALS_DATABASE_URL`, `P32_SCHEDULER_ENABLED`, `P32_SCHEDULER_DAILY_HOUR_UTC`, `P32_SCHEDULER_WEEKLY_HOUR_UTC`, `P32_ENVIRONMENT`, `SLACK_ALERT_WEBHOOK_URL`.
- **Migrate service only:** `MIGRATION_DATABASE_URL`.

Source: [review-guide.md](review-guide.md) section 4. Compose did not pass `FETCH_RENDER_TIMEOUT_MS` or the `BROWSER_*` names to `app` when this list was written; the current full list is in [configuration.md](configuration.md).

### 13.3 Build migrate, then run it twice

Build first. `migrate` is a separate image from `app`, and `run` reuses the old one, so a new migration file is silently skipped without the build.

```text
docker compose --profile migrate build migrate
docker compose --profile migrate run --rm migrate
docker compose --profile migrate run --rm migrate
```

The first run applies pending migrations. The second must print "No new migrations to apply". Run migrations before starting `app`
on every deploy. For local work add `-f docker-compose.yml -f docker-compose.dev.yml` after `docker compose`.

### 13.4 Start the stack

```text
docker compose up --build -d
curl http://127.0.0.1:3000/healthz
```

`app` refuses to start if the latest migration is not applied. It listens on `127.0.0.1` only. Do not expose `/metrics` through a public proxy.
Local: `docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build -d`.

### 13.5 Run the tests

```text
npm run typecheck
npx vitest run
```

For the Playwright-image run, build the `fetch-service-test` image and use the throwaway `docker run` in [decisions.md](decisions.md)
("Running the suite in the Playwright image"). Tests are offline and use throwaway databases that are dropped afterwards.

### 13.6 Collector, backfill and tokens (live commands need explicit approval and a request cap)

```text
npx tsx --env-file=.env scripts/collect-p32.ts --day YYYY-MM-DD --max-requests N
npx tsx scripts/backfill-p32.ts --since <start-day> --until <end-day>
npx tsx scripts/create-token.ts --caller <name> --modes static --scopes signals:read
npx tsx scripts/reset-permanent-failures.ts --all
```

Abort on SEC 403 or repeated 429. No automatic retries in approved live runs. Domain verification is `scripts/domain-verify.ts`
with `--limit`, `--max-sec-requests`, `--max-fetch-calls` and `--token-stdin`. Retention is `scripts/retention.ts`.
More commands: [handover.md](handover.md) section 2.

### 13.7 Stop the scheduler (owner only)

The scheduler is controlled by the owner. To stop it: `docker compose --profile scheduler stop p32-scheduler`, and set `P32_SCHEDULER_ENABLED`
to `false` so it does not run on the next start. Never run `docker compose down -v` or delete a volume without asking: `pgdata` holds the database.

---

## 14. Pre-deploy checklist

| # | Item | Owner |
|---|---|---|
| 1 | Decide the `64:ff9b::/96` rule | Senior reviewer |
| 2 | Review the `robots_reason` plumbing and the `robots_too_large` label | Senior reviewer |
| 3 | Review `buildChildProcessEnv()` and `child-env.test.ts` | Senior reviewer |
| 4 | Confirm `demo/soak-offline.ts` as a dev-only token path is acceptable | Senior reviewer |
| 5 | Review the `signals_app` write grants on views | Senior reviewer |
| 6 | Build and boot the image on the arm64 host. `/healthz` must return 200 against its Postgres | Platform owner |
| 7 | Decide Node 22 or Node 26 and run the suite on the chosen one | Project owner, with the developer |
| 8 | Move `BOT_INFO_URL` to a company domain. Set `SEC_USER_AGENT` to a monitored company contact | Project owner |
| 9 | Apply the `DOCKER-USER` egress rules (Layer 3) | Platform owner |
| 10 | Give the host direct IPv4 egress and a resolver without DNS64 | Platform owner |
| 11 | Keep `/metrics` off the public edge. Bind the app to loopback or a private network | Platform owner |
| 12 | Deploy with `docker-compose.yml` only. Set every required secret. Confirm no database port is published | Platform owner |
| 13 | Build `migrate`, run it twice, then start `app` | Developer |
| 14 | Create production tokens (one per consumer, one `signals:read` caller). Decide on `p32-ops` and other dev tokens | Project owner |
| 15 | Revisit the hard denylist | Project owner |
| 16 | Decide related-person retention and P11 evidence retention | Project owner |
| 17 | Decide who wires consumers (PR #205 and #194 owners) | Project owner |
| 18 | Run a Chromium soak on real sites on the deploy host (approved cap) | Developer, owner approves |
| 19 | Run the live backfill in approved tranches. Check parse success, the weekly rebuild index and the `-index.json` fallback | Developer, owner approves |
| 20 | Run live domain verification, then hand-check the 50-row sheet | Developer runs, project owner or reviewer labels |
| 21 | Decide how to treat upstream 5xx and whether to change the `auto` threshold | Project owner, with the developer |
| 22 | Set the optional Slack alert webhook and enable the scheduler | Project owner |
| 23 | Confirm secrets are fresh and `.env.example` has placeholders only | Project owner |

---

## 15. Glossary

| Term | Meaning |
|---|---|
| SSRF | Server-side request forgery. Tricking a server into fetching an internal address such as `127.0.0.1` or a cloud metadata IP. The three layers in section 4.5 stop it |
| robots.txt | A file on a website that says which paths bots may fetch. This service always obeys it |
| Form D | An SEC notice of an exempt securities offering, filed after the first sale. It is not always a venture round |
| D / A | `D` is the original Form D. `D/A` is an amendment to it |
| Round root | The original `D` that a chain of amendments points back to. A round is keyed by its root D |
| Orphan amendment | A `D/A` whose root `D` is not in the data. A stub root marks it and it never counts as a new event |
| Accession number | The SEC's unique id for a filing. The identity key in `funding_events` |
| Index day | A day's SEC daily index file. 8 are collected so far |
| Vehicle | An investment vehicle or fund-like entity found by name, 3C exemption or REIT group. Hidden from the feed by default |
| DNS64 | A resolver feature that invents `64:ff9b::/96` IPv6 addresses for IPv4-only sites. This service blocks that range, so DNS64 breaks fetches |
| NAT64 | The translation scheme behind DNS64 and `64:ff9b::/96` |
| Soak | A long test that runs steady traffic to find leaks, crashes and restart problems |
| Politeness limit | At most 1 request per 2 s per target domain, across all callers |
| Layer 3 | Network egress rules on the host, set by the platform owner |
| `signals_ro` | Read-only database role used by the running app. It sees read-only views only (four on the current database; the older docs say three) |
