# Consumer wiring notes (documentation only)

Written for whoever connects a consumer project to this service. Nothing in other repositories was touched
(spec section 0.1). **Who wires which consumer (PR #205 and #194 owners) is an open owner decision (spec section 8); this
note does not name an owner.** Assumption recorded in `docs/decisions.md`: consumers call the HTTP API with their own token;
no shared token issuer is assumed.

Tags: `[OFFLINE]` = verified offline in this phase; `[LIVE]` = needs a live request and was not done.

---

## 1. Tokens (one per consuming project)

Tokens are created only by the CLI, stored hashed, and shown once:

```
npx tsx scripts/create-token.ts --caller <name> --rpm <n> --render-budget <n> --modes static,render,auto --max-bytes <n> --scopes signals:read
```

- `--caller`: lowercase `[a-z0-9_-]`, up to 63 characters, unique. `--rotate` issues a new token for an existing caller.
- `--modes`: any of `static`, `render`, `auto`. Calls outside the allowed modes are refused.
- `--scopes`: `signals:read` (funding events, company events), `signals:ops` (collector status). A token with no scope gets
  `403` on every P32 query endpoint.
- Every `/v1/*` call needs `Authorization: Bearer <token>`. Per-caller `requests_per_minute`, `render_budget_per_day` and `max_bytes`
  are enforced in Postgres.

`[OFFLINE]` Current dev database (names, modes and scopes only; hashes never queried):

| caller | modes | scopes |
|---|---|---|
| `p32` | static | none (FETCH consumer for domain verification) |
| `p32-ops` | static | `signals:ops` |

There is **no `signals` caller with `signals:read` and no change-monitor token in the dev database** (the demo creates
in-memory tokens). Before a second consumer goes live, create it with its own token. For the P32 query API create one caller
with `signals:read` (the spec calls it `signals`).

## 2. FETCH call contract

`POST /v1/fetch` as in spec 2.2. Points consumers must handle:

- **Error body:** `{ "error": "<code>", "message": "..." }`. Codes: `blocked_address`, `bad_scheme`, `robots_disallowed`,
  `timeout`, `too_large`, `blocked_by_site`, `rate_limited`, `pool_busy`, `render_failed`.
- **`robots_reason` (additive, deviation from spec 2.2):** present only when `error` is `robots_disallowed`. Bounded values:
  `disallow_user_agent`, `disallow_wildcard`, `denylist`, `robots_http_401_403`, `robots_http_429`, `robots_http_5xx`,
  `robots_http_other`, `robots_timeout`, `robots_connection_error`, `robots_too_large` (added by migration 012). Consumers that
  read only `error` and `message` are unaffected.
  `robots_timeout`, `robots_connection_error` and `robots_too_large` mean the robots.txt file could not be read or was over the
  512 KB size cap (the request still fails closed); do
  not count them as the site refusing.
- **`blocked_by_site`:** a 403, 429 or bot challenge from the target. **Do not retry** (spec 0.8). Back off at the consumer level.
- **`rate_limited` / `pool_busy`:** HTTP 429 with `Retry-After`. Honour it. The service allows at most 1 request per 2 s per
  target domain across all callers.
- **`robots_disallowed`:** final; there is no override.
- Use `mode: "static"` unless the page is a JavaScript shell; render is limited to 2 concurrent contexts with a queue of 10.
- **`mode: "auto"` switches to render only on a near-empty JavaScript shell** (or when a screenshot is requested). The rule
  (`isEmptyJsShell`, `src/fetch/extract.ts`): the HTML must contain a `<script` tag **and** the static text must be empty,
  or under 200 characters together with an `id="root"`, `id="app"`, `id="__next"`, `id="__nuxt"` or `<noscript` marker, or under
  60 characters. A JavaScript page that already ships some static text (a header, a cookie banner, a text-heavy shell or a page
  that fills in its main content later) stays on the static result and is **not** rendered. The threshold is deliberately not
  changed. **Callers should request `mode: "render"` for pages known to need JavaScript** instead of relying on `auto`.

**Static result shape behind a flag (spec 2.2):** inside this repo, `safeFetchStatic` returns an `internal` field shaped like
`{ url, status, headers, contentType, body, bytes }` (`InternalStaticResult` in `src/fetch/safe-fetch.ts`). It is an
in-process library field only: the HTTP route does **not** send it. An HTTP consumer that wants to switch from its own fetcher
behind a feature flag has to build that shape itself from the JSON response (`final_url`, `status`, `content_type`, `text` or
`html`, `bytes`); response headers are not returned. If a consumer needs the raw headers over HTTP, that is a new field and needs
an owner decision.

`[OFFLINE]` Covered by `tests/fetch-api.test.ts`, `tests/robots-ratelimit.test.ts` and `tests/robots-reason-buckets.test.ts`.

## 3. P32 query API (internal only)

Needs a token with `signals:read` (events) or `signals:ops` (status).

- `GET /v1/funding-events` filters: `since`, `until`, `industry`, `state`, `min_amount`, `max_amount`, `exclude_funds`
  (default true), `include_vehicles` (default false), `has_domain`, `q`, `limit` (max 100 for JSON, max 1000 for CSV), `cursor` (JSON only).
- **A feed row is a round, not a filing** (spec 4.4: a funding event is a D). Each row is identified by the round root D
  (`accession_no` equals `round_root_accession`, `form_type` is `D`, `filed_date` is the D's filing date) and carries the
  chain's latest values (amounts, issuer fields), the root's domain fields, and `latest_revision_accession` (the newest D/A, or
  null) and `revision_count` (number of D/As, 0 if none). A D/A never appears as its own row; rounds whose root D has not been
  seen (orphan amendments) and rounds deleted from the SEC index are excluded. Counts count rounds.
- `Accept: text/csv`: at most 1,000 rows (the default when `limit` is not given; the maximum is `P32_API_CSV_MAX_ROWS`, and the JSON maximum of 100 is `P32_API_MAX_LIMIT`, see [configuration.md](configuration.md)). A given `limit` is respected and capped at
  1,000 (larger values are clamped to 1,000; zero or non-numeric is a 400). `X-Truncated: true` when more rows matched. CSV has
  the same two extra columns. Cells that start with `=`, `+`, `-`, `@`, tab or carriage return are prefixed with `'`.
- `GET /v1/funding-events/:accession_no` accepts the root D **or any of its D/A accessions** and returns that round as `event`
  plus every filing of the chain (root and revisions, oldest first) as `round_filings`. An orphan round returns 404.
- `GET /v1/companies/:cik/events` is a **filing history**: a D and each of its D/As are separate rows. Every row carries
  `round_root_accession`, so a consumer can group the rows into rounds (the root D has `accession_no` equal to it). See
  `docs/decisions.md`. `GET /v1/collector/status`.
- Related-person names and `raw_xml` are never returned.
- A Form D is a notice of an exempt offering, not a confirmed raise; consumers must not present it as one.
- `domain_confidence` values are `none`, `guess`, `verified`; the domain is a heuristic, not vendor data.

## 4. Operational rules for consumers

- Treat `/metrics` as internal; it needs the separate `METRICS_TOKEN`.
- Do not send secrets in URLs: the full requested URL is stored in `fetch_logs` (90-day retention).
- `GET /v1/usage` returns the caller's own counters.
- The scheduler (`P32_SCHEDULER_ENABLED`) is controlled by the owner and is off by default.
- `BOT_INFO_URL` must be a company URL before any consumer traffic reaches real sites; today it is a temporary personal page.

## 5. Not done (needs live traffic)

- `[LIVE]` A second real consumer exercising `/v1/fetch` against real sites.
- `[LIVE]` Real consumer latency and error rates.
