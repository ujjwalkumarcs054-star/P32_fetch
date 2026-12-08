# Configuration reference

Every threshold and limit in the service is configurable from the environment, with the value that used to be hard-coded as the default.

- **One place.** [src/config.ts](../src/config.ts) is the only file that reads `process.env`, and the only file that holds default values (`CONFIG_DEFAULTS`). Modules receive their limits as options; nothing else keeps a copy of a default.
- **Unset or blank means the default.** A blank value (`FOO=`) is the same as unset. Docker Compose passes every limit through blank (`FOO: ${FOO:-}`), so the default is never repeated in a compose file.
- **Lists replace, they never add.** A set list variable replaces the default list. An unset, blank or only-separator value means the default list. Lists are comma-separated keywords (trimmed, duplicates removed). Raw regular expressions are rejected; the code builds any regex from escaped keywords.
- **Fail fast.** Invalid values stop startup. The message names the variable and never echoes the value. Related values are cross-checked (see section 8).
- **Read once, at startup.** Changing a variable needs a restart of the service (or a new run of the one-shot job). Some values are stamped into stored data when it is written; see section 9.
- **`.env.example`** must carry the same variable names as this file. The block to add is in the pull request notes; `tests/config-guards.test.ts` fails if a variable is missing here or in the compose files.

Service column: **app** = `app` (fetch API and P32 query API), **sched** = `p32-scheduler`, **retention** = the one-shot `retention` job, **migrate** = the `migrate` job, **CLI** = scripts run by hand with `--env-file .env` (`domain-verify`, `collect-p32`, `backfill-p32`, `create-token`, `export-precision-sample`); CLI-only variables are not passed through compose.

## 1. Safety limits that move in the safe direction only

| Variable | Default | Allowed | Why |
|---|---|---|---|
| `SEC_MAX_RPS` | 3 | above 0, at most **10** | SEC's published limit is 10 requests/second; the default stays 3. A value above 10 fails startup (it is not silently clamped). The 3 req/s cap that used to be a hard maximum is now only the default. |
| `FETCH_MAX_REDIRECTS` | 5 | 0 to **5** | Every hop is still re-vetted (SSRF) and robots-checked. The ceiling is 5. |
| `SEC_PAUSE_ON_BLOCK_MS` | 600000 (10 min) | **at least** 600000 | The pause after a SEC 403/429 may be longer, never shorter. |
| `SEC_ABORT_CONSECUTIVE_403` | 3 | 1 to **3** | A run aborts after this many consecutive 403s; never more than 3. |
| `P32_SCHEDULER_MIN_ATTEMPT_SPACING_HOURS` | 6 | **at least** 6 | No daily run starts sooner than this after the last attempt. |
| `ROBOTS_CRAWL_DELAY_CAP_MS` | 60000 | **at least** 60000 | Cap on the `Crawl-delay` we honour; it can only be raised (more polite). |
| `RETRY_AFTER_CAP_MS` | 300000 | **at least** 300000 | Cap on the `Retry-After` we honour; it can only be raised. |

## 2. Fetch: timeouts, byte caps, text and snapshot limits (app)

| Variable | Default | Meaning |
|---|---|---|
| `FETCH_DEFAULT_TIMEOUT_MS` | 10000 | Default static fetch timeout |
| `FETCH_RENDER_TIMEOUT_MS` | 20000 | Default render timeout |
| `FETCH_MAX_TIMEOUT_MS` | 30000 | Largest timeout a caller may request |
| `FETCH_DEFAULT_MAX_BYTES` | 5242880 | Default wire byte cap (5 MiB) |
| `FETCH_MAX_DECOMPRESSED_BYTES` | 20971520 | Decompressed byte cap (20 MiB) |
| `PROXY_IDLE_TIMEOUT_MS` | 25000 | Idle timeout of the filtering proxy's upstream sockets |
| `FETCH_MAX_TEXT_BYTES` | 2097152 | Extracted text cap (2 MiB) |
| `SNAPSHOT_MAX_TEXT_BYTES` | 2097152 | Stored snapshot text cap (2 MiB, before gzip) |
| `SNAPSHOT_MAX_RAW_HTML_BYTES` | 5242880 | Stored raw HTML cap (5 MiB, before gzip) |
| `HTTP_BODY_LIMIT_BYTES` | 1048576 | Request body limit of the HTTP server (1 MiB; equals Fastify's own default) |
| `FETCH_AUTO_SHELL_MIN_TEXT_CHARS` | 200 | `mode: auto` renders when extracted text is shorter than this and an empty-shell marker is present |
| `FETCH_AUTO_SHELL_MARKER_TEXT_CHARS` | 60 | `mode: auto` renders when extracted text is shorter than this (must be at most the previous value) |
| `DIFF_MAX_LCS_LINES` | 2500 | Above this many lines the diff uses a cheaper approximation |

## 3. Politeness, robots and rate limiting (app)

| Variable | Default | Meaning |
|---|---|---|
| `DOMAIN_MIN_INTERVAL_MS` | 2000 | Minimum spacing per target domain |
| `DOMAIN_MAX_SLEEP_MS` | 2000 | Longest a request sleeps for a domain slot before answering `429 rate_limited` |
| `ROBOTS_CACHE_TTL_MS` | 86400000 | Positive robots.txt cache (24 h) |
| `ROBOTS_NEGATIVE_CACHE_TTL_MS` | 300000 | Cache for fail-closed robots results (5 min) |
| `ROBOTS_FETCH_TIMEOUT_MS` | 5000 | robots.txt fetch timeout |

Per-caller requests per minute, daily render budget and max bytes are columns on each API token (`"fetch".api_tokens`); `scripts/create-token.ts` uses `TOKEN_DEFAULT_RPM` (60), `TOKEN_DEFAULT_RENDER_BUDGET` (100) and `TOKEN_DEFAULT_MAX_BYTES` (5242880) as its flag defaults (CLI). Changing them does not change existing tokens.

## 4. Browser pool and screenshots (app)

| Variable | Default | Meaning |
|---|---|---|
| `BROWSER_MAX_CONCURRENT` | 2 | Concurrent renders |
| `BROWSER_MAX_QUEUE` | 10 | Queued renders before `429 pool_busy` |
| `BROWSER_RECYCLE_PAGES` | 200 | Recycle Chromium after this many pages |
| `BROWSER_RECYCLE_MINUTES` | 30 | Recycle Chromium after this many minutes |
| `BROWSER_BUSY_RETRY_AFTER_SECONDS` | 5 | `Retry-After` on `pool_busy` |
| `BROWSER_VIEWPORT_WIDTH` / `BROWSER_VIEWPORT_HEIGHT` | 1280 / 800 | Viewport (width 320-3840, height 240-2160) |
| `SCREENSHOT_MAX_HEIGHT_PX` | 8000 | Full-page screenshot height cap (at least the viewport height) |
| `SCREENSHOT_WEBP_QUALITY` | 85 | WebP quality, 1-100 |
| `SHOTS_MAX_BYTES` | 5368709120 | Screenshot volume cap (5 GiB); also used by retention |
| `APP_MEM_LIMIT` / `APP_SHM_SIZE` | 3g / 512m | Container memory and `/dev/shm` for the app (compose only, not read by `config.ts`) |

## 5. Retention (retention job; `RETENTION_RAW_HTML_DAYS` also on app)

| Variable | Default | Meaning |
|---|---|---|
| `RETENTION_FETCH_LOGS_DAYS` | 90 | `fetch_logs` |
| `RETENTION_SNAPSHOT_MAX_DAYS` | 90 | Maximum snapshot age (it used to reuse the fetch-log cutoff) |
| `RETENTION_SNAPSHOTS_PER_KEY` | 30 | Snapshots kept per caller and `snapshot_key` |
| `RETENTION_RATE_WINDOW_HOURS` | 24 | `caller_rate_windows` |
| `RETENTION_SCREENSHOT_DAYS` | 30 | Screenshots (then oldest first beyond `SHOTS_MAX_BYTES`) |
| `RETENTION_RAW_HTML_DAYS` | 7 | Raw HTML expiry, **stamped when the snapshot is stored** (a change affects new snapshots only) |
| `P32_RELATED_PERSON_RETENTION_DAYS` | 90 | Related-person names, see [decision 128](./decisions/128-related-person-retention.md). Positive integer, no way to keep them forever. |

Run it with `docker compose --profile retention run --rm retention` (scheduled by the owner on the server). It needs `DATABASE_URL` and `SIGNALS_DATABASE_URL`, logs counts only, and exits non-zero if either part fails or `SIGNALS_DATABASE_URL` is missing.

## 6. Database (app, sched, retention; migrate)

| Variable | Default | Meaning |
|---|---|---|
| `DB_POOL_MAX` | 10 | Pool size (1-200) |
| `DB_IDLE_TIMEOUT_MS` | 30000 | Idle connection timeout |
| `DB_CONNECT_TIMEOUT_MS` | 5000 | Connect timeout |
| `SIGNALS_RO_STATEMENT_TIMEOUT_MS` | 5000 | `statement_timeout` of the read-only `signals_ro` role; applied when the **migrate** job runs. `docker/postgres-init/01-init-roles.sh` still sets 5 s on a brand-new volume; the migrate job overrides it. |

## 7. SEC client, collector, scheduler, alerting (sched; `SEC_MAX_RPS` and `SEC_USER_AGENT` also on app)

| Variable | Default | Meaning |
|---|---|---|
| `SEC_MAX_RPS` | 3 | Requests per second (ceiling 10, section 1) |
| `SEC_REQUEST_TIMEOUT_MS` / `SEC_CONNECT_TIMEOUT_MS` | 15000 / 10000 | Request and connect timeouts |
| `SEC_MAX_REDIRECTS` | 3 | SEC redirect hops (0-10; only `www.sec.gov` and `data.sec.gov` are ever allowed) |
| `SEC_MAX_RETRIES` / `SEC_BACKOFF_BASE_MS` | 2 / 1000 | Retries and exponential backoff base. Live scripts pass `maxRetries: 0` in code. |
| `SEC_PAUSE_ON_BLOCK_MS`, `SEC_ABORT_CONSECUTIVE_403` | see section 1 | |
| `P32_FORM_D_MAX_BYTES` | 10485760 | Form D XML cap (10 MiB), used by the SEC client and the parser |
| `P32_PERMANENT_FAILURE_MAX_ATTEMPTS` | 3 | Parse-type failures before a filing is skipped |
| `P32_RECONCILE_MAX_DELETE_RATIO` | 0.05 | Weekly reconciliation aborts if more than this share would be flagged (0-1) |
| `P32_BACKFILL_MAX_DAYS` | 366 | Longest backfill range per call |
| `P32_COLLECT_DEFAULT_MAX_REQUESTS` | 350 | Default request cap of `collect-p32` (CLI) |
| `P32_SCHEDULER_DAILY_HOUR_UTC` / `P32_SCHEDULER_WEEKLY_HOUR_UTC` | 6 / 7 | Run hours (UTC) |
| `P32_SCHEDULER_WEEKLY_DAY_UTC` | 0 | Weekly day, 0 = Sunday |
| `P32_SCHEDULER_TICK_MS` | 60000 | Scheduler loop interval |
| `P32_SCHEDULER_DAILY_WINDOW_DAYS` / `P32_SCHEDULER_WEEKLY_WINDOW_DAYS` | 3 / 7 | Days collected daily / reconciled weekly (1-31) |
| `P32_SCHEDULER_CATCHUP_MAX_AGE_HOURS` | 24 | Catch-up run if the last success is older |
| `P32_SCHEDULER_MIN_ATTEMPT_SPACING_HOURS` | 6 | Section 1 |
| `P32_STALE_ALERT_HOURS` | 26 | Stale-collector alert (must exceed the catch-up age) |
| `P32_ALERT_FAILURE_RATIO` | 0.05 | Alert when more than this share of filings fail (0-1) |
| `SLACK_ALERT_TIMEOUT_MS` | 5000 | Slack webhook timeout |

`P32_SCHEDULER_ENABLED` is not a limit and stays owner-controlled (default `false`).

## 8. P32 domain verification, vehicle rules and query API

Domain verification uses one set of values for the library and the CLI; CLI flags override them per run.

| Variable | Default | Service | Meaning |
|---|---|---|---|
| `P32_DOMAIN_VERIFY_LIMIT_ISSUERS` | 100 | CLI | Issuers per run |
| `P32_DOMAIN_VERIFY_MAX_SEC_REQUESTS` | 45 | CLI | SEC submissions requests per run |
| `P32_DOMAIN_VERIFY_MAX_FETCH_CALLS` | 150 | CLI | `/v1/fetch` calls per run (the library default used to be 50; the CLI default 150) |
| `P32_DOMAIN_VERIFY_MAX_CONSECUTIVE_NETWORK_FAILURES` | 10 | CLI | Abort after this many consecutive network failures |
| `P32_PRECISION_SAMPLE_SIZE` | 50 | CLI | Default precision sample size |
| `P32_API_MAX_LIMIT` | 100 | app | JSON `limit` maximum (1-10000) |
| `P32_API_CSV_MAX_ROWS` | 1000 | app | CSV maximum rows (at least the JSON maximum) |
| `P32_STATUS_RECENT_RUNS` / `P32_STATUS_RECENT_FAILURES` | 30 / 20 | app | Rows in `/v1/collector/status` |

Lists (a set value **replaces** the default; an unset or blank value means the default):

| Variable | Service | Entry rule | Default list |
|---|---|---|---|
| `P32_DOMAIN_VERIFY_TLDS` | CLI | `.` plus lowercase letters | `.com`, `.ai`, `.io`, `.co` (at most this many candidates per company) |
| `P32_TECH_INDUSTRY_GROUPS` | CLI | letters, digits, spaces, `& , . ' / -` | `Other Technology`, `Technology`, `Computers`, `Telecommunications`, `Semiconductors`, `Electronics`, `Biotechnology` |
| `P32_PARKED_DOMAINS` | CLI | hostname, lowercased; matched as exact host or true subdomain, never substring | `sedoparking.com`, `sedo.com`, `bodis.com`, `hugedomains.com`, `dan.com`, `afternic.com`, `parkingcrew.net`, `above.com`, `domainmarket.com`, `buydomains.com`, `undeveloped.com`, `brandbucket.com`, `squadhelp.com`, `atom.com`, `godaddy.com`, `namecheap.com`, `dynadot.com`, `sav.com`, `domainagents.com`, `epik.com`, `porkbun.com`, `namesilo.com`, `efty.com`, `domainnamesales.com`, `uniregistry.com` |
| `P32_FOR_SALE_PATTERNS` | CLI | phrase, lowercased; substring match on page title and text; always `none` | `domain is for sale`, `this domain is for sale`, `domain name is for sale`, `may be for sale`, `buy this domain`, `buy now for`, `lease to own`, `inquire about this domain`, `make an offer on this domain`, `this domain has expired`, `this domain is parked`, `domain parked`, `parked by`, `parked free courtesy`, `courtesy of godaddy`, `sedo domain parking`, `related searches`, `get this domain`, `account suspended`, `welcome to nginx`, `apache2 ubuntu default page`, `apache2 debian default page`, `iis windows server`, `default web page` |
| `P32_PLACEHOLDER_PATTERNS` | CLI | as above; placeholder pages are never `verified` | `website coming soon`, `site coming soon`, `coming soon`, `launching soon`, `page under construction`, `under construction`, `placeholder page` |
| `P32_VEHICLE_NAME_KEYWORDS` | sched | keyword, lowercased; whole-word match on the company name (a space matches any whitespace) | `fund`, `funds`, `lp`, `l.p.`, `llp`, `partners`, `partnership`, `capital`, `trust`, `holdings`, `ventures`, `venture`, `series`, `real estate`, `properties`, `property`, `realty`, `investment`, `investments`, `investors`, `equity`, `feeder`, `spv`, `offshore`, `associates`, `management` |
| `P32_VEHICLE_EXEMPTIONS` | sched | lowercase exemption code | `3c`, `3c.1`, `3c.7` |
| `P32_VEHICLE_INDUSTRY_KEYWORDS` | sched | keyword; whole-word match on the industry group | `reit`, `reits` |

**Vehicle rules apply to new ingests only.** Rows already stored keep their `looks_like_vehicle` value. After changing a vehicle list, existing rows need a reclassify (as `migrations/007_reclassify_vehicles.sql` did); that is a separate, owner-approved step.

## 9. Cross-checks at startup

`FETCH_DEFAULT_TIMEOUT_MS` and `FETCH_RENDER_TIMEOUT_MS` must not exceed `FETCH_MAX_TIMEOUT_MS`; `FETCH_DEFAULT_MAX_BYTES` must not exceed `FETCH_MAX_DECOMPRESSED_BYTES`; `FETCH_AUTO_SHELL_MARKER_TEXT_CHARS` must not exceed `FETCH_AUTO_SHELL_MIN_TEXT_CHARS`; `SCREENSHOT_MAX_HEIGHT_PX` must be at least `BROWSER_VIEWPORT_HEIGHT`; `P32_STALE_ALERT_HOURS` must exceed `P32_SCHEDULER_CATCHUP_MAX_AGE_HOURS`; `P32_SCHEDULER_WEEKLY_WINDOW_DAYS` must be at least `P32_SCHEDULER_DAILY_WINDOW_DAYS`; `P32_API_CSV_MAX_ROWS` must be at least `P32_API_MAX_LIMIT`. A container only checks the variables it receives; the others use their defaults.

## 10. Deliberately fixed (not configurable)

These stay in code. Changing any of them is a code change for senior review.

- **SSRF** ([ssrf.ts](../src/fetch/ssrf.ts)): schemes `http`/`https`, ports 80/443, every blocked IPv4/IPv6 range (including `64:ff9b::/96` and `64:ff9b:1::/48`), blocked hostnames, URL credential and whitespace rules.
- **Proxy and fetch behaviour** ([proxy.ts](../src/fetch/proxy.ts), [safe-fetch.ts](../src/fetch/safe-fetch.ts)): loopback bind, DNS pinning, redirect status list (301, 302, 303, 307, 308), hop-by-hop headers. Their numeric limits (timeouts, byte caps, redirect count, idle timeout) have no fallback; the caller passes them from configuration.
- **Browser**: every Chromium launch flag, headless mode, no downloads, no permissions, no `--no-sandbox`.
- **robots**: always obey, fail closed on 401/403/429/5xx/timeout/too large, 404 and 410 allow, the robots user-agent token, the 512 KB wire / 1 MB decompressed robots.txt caps, the 36-domain hard denylist.
- **Bot-challenge detection** (403/429/503, body under 32 KB, challenge phrases): no retry on a challenge.
- **SEC**: allowed origins, refusal of explicit ports, the contact-email rule for the User-Agent, the live-run cap of 8 requests in `live-sec-check`, and `maxRetries: 0` / abort-on-403 in the live scripts.
- **Form D parser**: DOCTYPE/ENTITY rejection and the parser flags (`processEntities: false`, nesting limit).
- **Auth and database**: token length bounds and hashing, scopes, role grants, the three `signals_ro` views.
- **Locks**: advisory lock IDs 70320001, 70320002, 70329999 (if two processes disagreed on them mutual exclusion would silently break).
- **Formats and internals**: ID, accession, CIK and date patterns, the 128-character cursor and `snapshot_key` lengths, filter length limits, the CSV formula guard, metrics buckets and label allowlists, the 500-character error summary, the catalog retry count, the text heuristics inside domain verification (page word count, name length minimums), the `BOT_INFO_URL` placeholder guard, and the `backfill --since` default date.

## 11. Things that are not limits

`DATABASE_URL`, `SIGNALS_DATABASE_URL`, `SIGNALS_RO_DATABASE_URL`, `MIGRATION_DATABASE_URL`, `FETCH_DB_USER`, `FETCH_DB_PASSWORD`, `SIGNALS_DB_USER`, `SIGNALS_DB_PASSWORD`, `SIGNALS_RO_DB_USER`, `SIGNALS_RO_DB_PASSWORD`, `POSTGRES_DB`, `METRICS_TOKEN`, `SEC_USER_AGENT`, `SLACK_ALERT_WEBHOOK_URL`, `BOT_INFO_URL`, `PORT`, `HOST`, `LOG_LEVEL`, `SHOTS_DIR`, `P32_ENVIRONMENT`, `P32_SCHEDULER_ENABLED`. Secrets come only from `.env` through `src/config.ts` and are never logged.
