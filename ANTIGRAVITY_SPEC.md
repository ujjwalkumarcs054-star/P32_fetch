# ANTIGRAVITY_SPEC.md: `namekart/fetch-service` (FETCH + P32)

> **Instructions for the AI agent (Antigravity):** Read this entire file before writing any code. Follow the guardrails, architecture and scope strictly. Work one phase at a time (section 7). At the end of each phase: run `vitest` and a local `docker compose up --build`, show the demo output, report using section 9, then **stop and wait for approval**. Never claim a check passed without actually running it.

---

## 0. Strict guardrails (must not touch / must not do)

1. **Standalone repo only.** Build everything in `namekart/fetch-service`. Do NOT edit `nameaiv1` or `NKScrapeMaster`, and do not copy code from NKScrapeMaster.
2. **Zero production DB access.** Use only the new Postgres container in this repo's `docker-compose.yml` (separate `fetch` and `signals` schemas with separate DB roles). Never connect to AMP2, NKDashboard, Name.ai or MongoDB.
3. **No evasion.** No stealth plugins, no `puppeteer-real-browser`, no CAPTCHA solving, no paid anti-bot or residential proxies, no caller-supplied cookies, nothing behind a login or paywall, no social-network collection.
4. **No third-party vendor data.** Never integrate LeadOcean, DomainIQ, Tracxn or Fiber data into P32 or any output.
5. **Security and minimisation.** No secrets or tokens in the repo, logs or chat (`.env.example` holds placeholders only). Tokens stored hashed. No street addresses in `funding_related_persons`. No personal data beyond public SEC filings.
6. **No deployment.** No Hetzner or Coolify scripts, no deploys of any kind. Local `docker compose` only.
7. **No Chromium `--no-sandbox` or `--disable-web-security`** unless a container constraint forces it; if so, document it in `docs/decisions.md`.
8. **No auto-retry on 403, 429 or bot challenges.** Return `blocked_by_site` and stop.
9. **Obey robots.txt always.** No override.
10. **Security-sensitive code** (auth, SSRF) must be called out explicitly in every PR/summary for senior review before any deploy.
11. **Do not decide the open decisions** in section 8. Record your assumption in `docs/decisions.md` and move on.

Anything marked **UNVERIFIED** must be checked first; write the finding in `docs/decisions.md`.

---

## 1. Overview and tech stack

Two connected internal services in one repo:

1. **FETCH:** HTTP and headless-browser fetch, screenshot, snapshot and diff service. Safe for user-supplied URLs (3-layer SSRF guard), polite, robots-compliant, honest about who it is.
2. **P32:** daily SEC EDGAR Form D collector, normalised funding-events table, and internal query API. P32 is FETCH's second real consumer (company domain verification).

**Stack:** Node 22 + TypeScript (strict, ESM), Fastify, `undici`, Playwright (Chromium), Cheerio, `fast-xml-parser`, Postgres (`pg`, plain SQL migrations), `vitest`, Docker + `docker-compose.yml`.

**Day-1 check (UNVERIFIED):** confirm an official Playwright base image with an **arm64** tag exists (target host is aarch64). Record the result.

### Repository layout

```text
fetch-service/
├── ANTIGRAVITY_SPEC.md
├── docker-compose.yml        # app + postgres; app memory limit 3g
├── Dockerfile
├── .env.example
├── package.json  tsconfig.json
├── reference/                # optional: owner drops original safe-fetch.js, noise.js, diff.js here
├── docs/
│   ├── decisions.md          # assumptions, UNVERIFIED findings, deviations
│   ├── tos-and-robots.md     # one page: terms/robots stance + denylist
│   └── egress-rules.md       # DOCKER-USER firewall rules for the platform owner (layer 3)
├── migrations/
│   ├── 001_fetch_schema.sql
│   └── 002_signals_schema.sql
├── scripts/
│   ├── create-token.ts       # CLI only: creates hashed per-caller tokens
│   ├── retention.ts          # enforces retention and screenshot cap
│   └── backfill-p32.ts       # 1 Oct 2026 -> today (+ quarterly data sets for completed quarters)
├── demo/
│   └── change-monitor.ts     # consumer demo (section 2.7)
├── src/
│   ├── server.ts  config.ts
│   ├── shared/   auth.ts  db.ts  metrics.ts
│   ├── fetch/    routes.ts  ssrf.ts  safe-fetch.ts  proxy.ts  browser-pool.ts
│   │             robots.ts  rate-limit.ts  noise.ts  diff.ts  storage.ts
│   └── p32/      routes.ts  edgar-client.ts  parser.ts  collector.ts
│                 dedupe.ts  domain-verify.ts
└── tests/
    ├── ssrf.test.ts  fetch-api.test.ts  diff.test.ts  p32-parser-dedupe.test.ts
```

---

## 2. Part 1: FETCH specification

### 2.1 Auth and per-caller limits

- Every `/v1/*` endpoint requires `Authorization: Bearer <caller_token>`.
- One token per consuming project (`p32`, `change-monitor`, `tech-finder`, later `p11`, plus `signals` for the query API). Created only by `scripts/create-token.ts`, never by an endpoint. Stored hashed.
- Per caller: `requests_per_minute`, `render_budget_per_day`, `allowed_modes`, `max_bytes`.

### 2.2 API

Synchronous. A busy pool returns `429` with `Retry-After`.

```
POST /v1/fetch
{ "url": "https://example.com/pricing",
  "mode": "static" | "render" | "auto",       // auto = static first, render if body is an empty JS shell
  "wait_until": "domcontentloaded" | "load" | "networkidle",   // render only
  "wait_selector": "#plans",                  // optional
  "include": ["text","html","links","meta"],  // text always; html only on request
  "screenshot": "none" | "viewport" | "full",
  "max_bytes": 5242880, "timeout_ms": 10000,
  "snapshot_key": "monitor:abc123" }          // optional

200
{ "id": "ftc_...", "requested_url": "...", "final_url": "...", "redirects": ["..."],
  "status": 200, "mode_used": "static", "content_type": "text/html",
  "bytes": 48213, "truncated": false, "fetched_at": "2026-12-01T07:00:00Z",
  "timing_ms": {"dns": 12, "total": 640},
  "title": "...", "text": "...", "html": null,
  "content_hash": "sha256:...", "text_hash": "sha256:...",    // text_hash = after noise filtering
  "robots": {"allowed": true, "checked_at": "..."},
  "screenshot": {"id":"shot_...","url":"/v1/screenshots/shot_....webp","width":1280,"height":3100} | null,
  "snapshot_id": "snap_..." | null,
  "lander": null }                            // reserved; leave null

errors: {"error": "blocked_address|bad_scheme|robots_disallowed|timeout|too_large|blocked_by_site|rate_limited|pool_busy|render_failed", "message": "..."}

GET  /v1/snapshots/:id
GET  /v1/snapshots?key=monitor:abc123&limit=30
GET  /v1/screenshots/:id.webp
POST /v1/diff { "a": "snap_1", "b": "snap_2" | "latest:monitor:abc123" }
     -> { "changed": true, "similarity": 0.94, "added": ["..."], "removed": ["..."], "noise_filtered": 3 }
GET  /healthz     GET /metrics (Prometheus format)     GET /v1/usage (caller's own counters)
```

Internally, shape the static result like `{url,status,headers,contentType,body,bytes}` so existing consumers can switch to the service behind a flag.

### 2.3 Browser pool and limits

- One long-lived Chromium. **Fresh incognito `BrowserContext` per request**: no shared cookies or storage, permissions denied, downloads off, WebRTC disabled.
- Max **2** concurrent contexts; bounded queue of **10** waiting, then `429`. Raise only after memory measurements.
- Caps: 20 s default render timeout (30 s max on request), 2 MB extracted text, 5 MB wire / 20 MB decompressed bytes, full-page screenshots capped at **8,000 px** height, saved as **WebP**.
- Recycle Chromium every **200 pages**, every **30 minutes**, or on any crash or timeout. Container memory limit **3g**.
- User agent: `NamekartFetch/1.0 (+<BOT_INFO_URL>)` with a real contact, from env.

### 2.4 Three-layer SSRF guard (all required)

1. **Layer 1, static path (`safe-fetch.ts`, `ssrf.ts`):**
   - `http:`/`https:` only; ports 80 and 443 only; reject credentials in the URL.
   - Normalise numeric, hex and octal host tricks via the WHATWG `URL` parser.
   - Resolve all A/AAAA records; reject if **any** is blocked; pin the connection to the vetted IP (undici custom `lookup`); re-check every redirect (max 5 hops); cap wire and decompressed bytes and total time.
   - **Block IPv4:** `0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10` (CGNAT/tailnet)`, 127.0.0.0/8, 169.254.0.0/16` (metadata)`, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/4, 240.0.0.0/4`.
   - **Block IPv6:** `::1, fc00::/7, fe80::/10`, IPv4-mapped `::ffff:0:0/96` (validate as v4), `64:ff9b::/96, 2002::/16`, IPv6 metadata addresses.
   - **Block hostnames:** `localhost`, `*.internal`, `*.ts.net`, `metadata.google.internal`.
2. **Layer 2, browser path (`proxy.ts`), the real gap:** `safe-fetch` does not protect Chromium, which resolves DNS and loads sub-resources, iframes and redirects itself. Launch Chromium with `--proxy-server=http://127.0.0.1:<port>` pointing to a **local filtering forward proxy inside the service**. The proxy resolves each host, applies the same IP/hostname vetting, and pins the connection, so the browser never resolves names itself. Allow only http/https (block `file:`, `chrome:`, `view-source:`).
3. **Layer 3, network layer:** applied by the platform owner at deploy time. Do not implement; document the `DOCKER-USER` egress rules (block private ranges, `100.64.0.0/10`, `169.254.0.0/16`, other Docker/Coolify networks; note UFW does not gate Docker-published ports) in `docs/egress-rules.md`.

**Acceptance (`tests/ssrf.test.ts`):** at least **40 hostile URLs** all fail in **both** static and render modes: decimal/octal/hex IPs, `0.0.0.0`, `[::ffff:127.0.0.1]`, a DNS name resolving to `127.0.0.1`, a redirect to `169.254.169.254`, a redirect to a tailnet address, an iframe to a private IP in a rendered page, `file:///etc/passwd`. Use a local fixtures server and a fake DNS resolver so tests run offline and deterministically.

### 2.5 Politeness, robots and terms stance

- At most **1 request per 2 s per target domain across all callers**. Honour `Crawl-delay` and `Retry-After`.
- Fetch and obey `robots.txt` (cache 24 h, no override). Return `robots_disallowed` when blocked.
- **Hard denylist:** social and professional networks, banks, government login portals.
- Write `docs/tos-and-robots.md` (one page) recording this stance.

### 2.6 Storage (`fetch` schema + `/data/shots` volume)

| Data | Where | Retention |
|---|---|---|
| Fetch log (url, caller, status, timings, hashes; no body) | Postgres | 90 days |
| Snapshot text (gzip), hashes, headers | Postgres | last 30 per `snapshot_key`, max 90 days |
| Raw HTML | Postgres, only if requested with a `snapshot_key` | 7 days |
| Screenshots (WebP) | `/data/shots` volume | 30 days, 5 GB cap, oldest deleted first |

`scripts/retention.ts` enforces these.

### 2.7 Noise, diff and consumer demo

- `noise.ts`: strip volatile content (relative times like "updated 3 minutes ago", counters, session tokens, similar) before computing `text_hash`. `diff.ts`: line-level LCS producing `added`, `removed`, `similarity`, `noise_filtered`. If the owner placed originals in `reference/`, port from them; otherwise write fresh and say so.
- `demo/change-monitor.ts`: fetch a local test page twice (a changing price plus an "updated 3 minutes ago" line), show noise filtered, the real change diffed, and the screenshot saved; then the same URL in `render` mode against a JS-only page, showing static vs rendered text.

---

## 3. Part 2: P32 funding feed (start only after FETCH phases 1 to 4 are demoed)

### 3.1 SEC rules and sources

- **Fair access:** 10 req/s is the SEC cap; **we use a single-process shared token bucket of 3 req/s max, retries included**. `User-Agent` must include company name and a monitored contact email (from env). Exponential backoff and a **10-minute pause** on 403/429. No parallel collectors.
- **Daily index:** `https://www.sec.gov/Archives/edgar/daily-index/<year>/QTR<n>/form.YYYYMMDD.idx` (columns: Form Type, Company Name, CIK, Date Filed, File Name). Updated nightly from about 22:00 ET. `404` on weekends/holidays: skip.
- **Filing XML:** `https://www.sec.gov/Archives/edgar/data/<CIK>/<accession without dashes>/primary_doc.xml`. **UNVERIFIED** that every filing uses this name: implement a fallback via the filing `-index.json`.
- **Elements seen in Form D XML:** `submissionType`, `primaryIssuer` (`cik`, `entityName`, `issuerAddress`, `jurisdictionOfInc`, `entityType`, `yearOfInc`), `relatedPersonsList` (name, relationship), `offeringData` (`industryGroup/industryGroupType`, `issuerSize/revenueRange`, `federalExemptionsExclusions`, `dateOfFirstSale`, `totalOfferingAmount`, `totalAmountSold`, `totalNumberAlreadyInvested`). The full element list is **UNVERIFIED**: handle missing elements gracefully and log unknown ones.
- **Amendments:** a `D/A` links to its original via `previousAccessionNumber` (inside `typeOfFiling/newOrAmendment`, with `isAmendment=true`).
- **Website:** Form D has no website field. `https://data.sec.gov/submissions/CIK##########.json` has `website`/`investorWebsite`, frequently empty (fill rate **UNVERIFIED**).
- **Volume:** expect roughly 130 to 170 `D` and a similar number of `D/A` per business day (one sampled day: 172 `D`, 134 `D/A`). A name heuristic flagged about 64% of `D` names as vehicles, so roughly a third are operating companies.
- **Meaning:** a Form D is a notice of an exempt offering filed after first sale. It is **not** always a venture round and amounts can be indefinite or partly sold. Tag it; **never present it as a confirmed raise.**
- **Backfill:** daily indexes from 1 Oct 2026 to today (about 29 business days, roughly 8,000 requests, about 45 min at 3 req/s). Quarterly Form D data sets (flattened ZIPs) may be used for completed quarters only.

### 3.2 Collector (`collector.ts`)

1. Daily at **06:00 UTC**; re-scan the last 3 days; weekly job compares with the rebuilt weekly index and marks deleted filings.
2. Fetch `form.<yesterday>.idx`, keep `D` and `D/A`, fetch each `primary_doc.xml`, parse with `fast-xml-parser`, store raw XML plus the normalised row.
3. Record each run in `collector_runs`.

### 3.3 Schema (`signals` schema, separate DB role from `fetch`)

- `funding_events`: `accession_no` (UNIQUE), `form_type` (`D`|`D/A`), `filed_date`, `cik`, `company_name`, `normalized_name`, `entity_type`, `jurisdiction_inc`, `year_inc`, `hq_city`, `hq_state_or_country`, `industry_group`, `is_fund`, `looks_like_vehicle`, `revenue_range`, `exemptions` (`text[]`), `date_first_sale`, `offering_amount` (nullable numeric), `offering_indefinite` (bool), `amount_sold`, `investor_count`, `is_amendment`, `previous_accession_no`, `round_root_accession`, `orphan_amendment` (bool), `domain`, `domain_confidence` (`none|guess|verified`), `domain_source`, `raw_xml`, `source_url`, `first_seen_at`.
- `funding_related_persons`: `event_id`, `name`, `roles` (`text[]`). **No street addresses.**
- `collector_runs`: `day`, `rows_by_type` (jsonb), `fetched`, `parsed`, `failed`, `duration_ms`.
- View `funding_rounds_v`: latest amendment per round.

### 3.4 Dedupe and heuristics (`dedupe.ts`)

- Identity is the **accession number**: `INSERT ... ON CONFLICT (accession_no) DO NOTHING`. Re-running a day must change nothing.
- Only a `D` is a new funding event. A `D/A` is never a new event: follow `previous_accession_no` to the root `D` and attach it as a revision. If the root predates the backfill, create a stub with `orphan_amendment = true` that never counts as new.
- Multi-issuer filings: primary issuer only.
- `is_fund = true` for the Pooled Investment Fund industry group. `looks_like_vehicle = true` via name heuristic (`fund, LP, partners, capital, trust, holdings, ventures, series, real estate`, etc.).
- Feed and counts default to `is_fund=false`, amendments excluded.

### 3.5 Domain derivation (`domain-verify.ts`; heuristic, label it as such)

Scope: non-fund technology-group issuers.
1. Use `submissions.website` if present.
2. Otherwise generate candidates from `normalized_name` (`.com`, `.ai`, `.io`, `.co`), keep those that resolve, and fetch them **through FETCH** (`POST /v1/fetch`, `mode: "static"`, robots obeyed, caller `p32`).
3. Mark `verified` only if the page title or text contains the company name; otherwise `guess`.

No data vendors, no search-engine scraping. Report the hit rate honestly and do not tune to a number. Produce a 50-row CSV for manual precision checking.

### 3.6 Query API (internal only, caller token `signals`; no customer endpoint, webhook or email)

```
GET /v1/funding-events?since=&until=&industry=&state=&min_amount=&max_amount=
                       &exclude_funds=true&has_domain=&q=&limit=100&cursor=    (Accept: text/csv for export)
GET /v1/funding-events/:accession_no
GET /v1/companies/:cik/events
GET /v1/collector/status
```

---

## 4. Modules allowed

Playwright/Chromium, undici, Fastify, Cheerio, `fast-xml-parser`, `pg`, vitest; SEC endpoints in 3.1; the observability preset for metrics if its docs are provided (otherwise a standard Prometheus `/metrics`).

## 5. Target metrics (provisional; re-baseline at the Phase 6 demo)

**FETCH:** static p50 under 1.5 s and p95 under 4 s; render p95 under 15 s; no crash loop or out-of-memory event; zero SSRF-suite regressions; zero fetches of robots-disallowed paths; at least 2 consumers on separate tokens (P32 plus the demo/change monitor).

**P32:** parse success 98% or better; zero duplicate accession numbers; at least 30 calendar days ingested; collector runs unattended; at least 600 non-vehicle new-notice events; `verified` domain for at least 25% of technology-group non-fund issuers at 90%+ hand-checked precision.

## 6. Testing rules

- `vitest` for every module; tests must run offline with fixtures (local HTTP server, fake DNS resolver, saved sample index and Form D XML files).
- Required suites: `ssrf.test.ts` (40+ cases, static and render), `fetch-api.test.ts`, `diff.test.ts`, `p32-parser-dedupe.test.ts` (including re-run idempotency and amendment chain).
- A phase is not done until tests pass **and** `docker compose up --build` boots cleanly.

---

## 7. Phases and demos (one phase at a time; stop for approval after each)

| Phase (day) | Build | Verification / demo |
|---|---|---|
| **1** | Repo scaffold, `docker-compose.yml`, Postgres, `/healthz`, token auth + `create-token.ts`, `ssrf.ts` + `safe-fetch.ts`, 40-case suite; confirm arm64 Playwright image | `vitest`: all hostile URLs blocked (static) |
| **2** | Filtering proxy, Playwright pool (max 2, queue 10, 3g), `render` and `auto` modes, iframe/redirect cases | Rendered JS page works; all SSRF cases fail in browser mode too |
| **3** | Snapshots, noise filter, LCS diff, WebP screenshots, robots.txt, rate limits, retention script | `demo/change-monitor.ts` showing diff and screenshot |
| **4** | `/metrics`, `/v1/usage`, `docs/tos-and-robots.md`, `docs/egress-rules.md`, load test | p50/p95 latencies and busy-pool `429` |
| **5 to 6** | EDGAR client with 3 req/s limiter, index reader, XML parser, `signals` schema; count 4 daily indexes | 3 days parsed; DB row counts equal index counts |
| **7** | Dedupe, amendment chains, fund tagging, query API + CSV, backfill script | Feed query, CSV export, amendment demo, vehicle-share histogram |
| **8 to 10** | Domain derivation through FETCH, 50-row precision CSV, scheduled unattended collector | Verified-domain list and hand-check sheet |
| **11+** | Hardening, consumer wiring, metrics report, hand-over note | Full test suite and compose soak run |

## 8. Open decisions (owner decides; do not decide yourself, record assumptions in `docs/decisions.md`)

Hosting target (Oracle ARM VPS recommended); User-Agent contact mailbox and bot-info page; robots override (default: none); P11 evidence retention; whether related-person names may ever be shown to customers; own tokens vs a future shared token issuer; who wires consumers (PR #205 and #194 owners).

## 9. Reporting format (end of every phase)

1. What was built (files).
2. Tests run and the actual results.
3. Demo output.
4. UNVERIFIED items checked, with findings.
5. Deviations from this spec and why.
6. Open questions. Then stop and wait for approval.
