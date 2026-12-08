# Review guide (pre-review packet for branch `phase-11`)

Written for the senior reviewer. It tells you what to read first and in what order, what each piece does, which tests cover it,
and how to run the suite and the stack. It does not repeat the audit or the hand-over:

- Full audit, findings and evidence: [hardening-audit.md](hardening-audit.md)
- Architecture, runbook, deviations and every pending item: [handover.md](handover.md)
- Every assumption and decision (history): [decisions.md](decisions.md)

Line numbers are for the current `phase-11` tree and will drift; use the function names.

---

## 1. Read in this order

| # | What | Where | Why first |
|---|---|---|---|
| 1 | **The `64:ff9b::/96` question** (an open decision, not a bug) | `src/fetch/ssrf.ts`, `isBlockedIpv6()`, the block starting at the comment `64:ff9b::/96 and 64:ff9b:1::/48 (NAT64)` (about line 201) | It needs a decision before deploy |
| 2 | `src/fetch/ssrf.ts` | `isBlockedIpv4`, `isBlockedIpv6`, `isBlockedIp`, `isBlockedHostname`, `vetUrl` | Layer 1 rules; unchanged since Phase 1 (`445d88c`) |
| 3 | `src/fetch/proxy.ts` | `startFilteringProxy` | Layer 2: Chromium can only reach the network through this proxy |
| 4 | `src/fetch/safe-fetch.ts` | `safeFetchStatic` | Static path: pinned connection, redirects, byte caps |
| 5 | Auth | `src/shared/auth.ts` (`authenticateBearerToken`, `makeAuthHook`, `makeScopeHook`, `hashToken`, `constantTimeHashEquals`), `scripts/create-token.ts` | Who may call what |
| 6 | `src/fetch/robots.ts` | `RobotsChecker.checkUrl`, `classifyRobotsErrorReason`, `HARD_DENYLIST_DOMAINS`, `isDenylistedHostname` | robots.txt allow/deny and the hard denylist |
| 7 | The `src/config.ts` helper | `buildChildProcessEnv` (plus `loadConfig`, `loadTestDbUrls`) | The only file allowed to read `process.env` |
| 8 | `demo/soak-offline.ts` | whole file | Dev-only tool that inserts a token directly |

## 2. What each one does and what covers it

### 1 and 2. `src/fetch/ssrf.ts` (and the `64:ff9b::/96` question)
- **Does:** decides whether a URL may be fetched: `http`/`https` only, ports 80 and 443 only, no credentials in the URL, blocks private,
  loopback, link-local, CGNAT, metadata, multicast and reserved IPv4 and IPv6 ranges (including IPv4-mapped IPv6), blocks
  hostnames such as `localhost`, `*.internal`, `*.ts.net`, and `vetUrl` resolves every A/AAAA record and rejects if any is blocked.
- **The question:** the whole `64:ff9b::/96` (and `64:ff9b:1::/48`) NAT64 range is rejected. The alternative is to decode the
  embedded IPv4 and apply the IPv4 rules to it. Today's behaviour is safe but means production needs direct IPv4 egress and a
  resolver without DNS64 (a DNS64 resolver turns IPv4-only sites into blocked `64:ff9b::` addresses). Context: `decisions.md`, Phase 8.
- **Tests:** `tests/ssrf.test.ts` (190 cases; the same `HOSTILE_CASES` table feeds the static test, the route test and the render-mode
  test; a guard test requires at least 40 cases).

### 3. `src/fetch/proxy.ts`
- **Does:** local forward proxy that Chromium is forced through (`--proxy-server`); vets each `CONNECT`/request target with the same
  rules, pins the upstream connection to the vetted IP, allows only http/https, applies robots/denylist checks, and returns a 403 JSON
  body (with the optional `robots_reason`) when it blocks.
- **Change to look at (already on the senior-review list):** `robotsReason` plumbing from `8b236ff`, metadata only
  ([hardening-audit.md](hardening-audit.md) section 1, item 2).
- **Tests:** `tests/ssrf.test.ts` ("Layer 2 - Browser mode & filtering proxy"), `tests/fetch-api.test.ts` (render mode, pool limits,
  recycling), `tests/robots-reason-buckets.test.ts`.

### 4. `src/fetch/safe-fetch.ts`
- **Does:** the static fetch: vets the URL, pins the connection to the vetted IP, re-vets every redirect hop (max 5), applies the
  hard denylist and robots check per hop, caps wire and decompressed bytes and total time, returns `blocked_by_site` on 403/429 or a
  bot challenge without retrying.
- **Change to look at:** `denylist` reason on the redirect-hop denylist error and `upstreamStatus` on `blocked_by_site` (`8b236ff`).
- **Tests:** `tests/ssrf.test.ts` (static cases and redirects), `tests/fetch-api.test.ts`, `tests/robots-ratelimit.test.ts`,
  `tests/robots-reason-buckets.test.ts`.

### 5. Auth: `src/shared/auth.ts`, `scripts/create-token.ts`
- **Does:** per-caller Bearer tokens, stored hashed, compared in constant time; per-caller modes and limits; scopes
  (`signals:read`, `signals:ops`) gate the P32 query endpoints. Tokens are created only by `create-token.ts`.
- **Tests:** `tests/fetch-api.test.ts` (token generation, hashing, 401s, allowed modes, caller isolation), `tests/p32-query-api.test.ts`
  (scopes, `signals_ro`), `tests/diff.test.ts` (the CLI scripts do not leak DB URLs on failure), `tests/metrics-usage.test.ts`
  (`/metrics` token, `/v1/usage`).

### 6. `src/fetch/robots.ts`
- **Does:** fetches and caches robots.txt (24 h positive, 5 min negative), fails closed on 401/403/429/5xx, timeout, connection error
  or an oversized file, enforces the hard denylist (no override), and records a bounded `robots_reason` for reporting.
- **Latest change (pre-review cleanup, reporting only):** a too-large robots.txt now has its own reason, `robots_too_large`
  (migration `012_fetch_logs_robots_too_large.sql`). Allow/deny behaviour is unchanged; the classifier only picks the label.
- **Tests:** `tests/robots-ratelimit.test.ts`, `tests/robots-reason-buckets.test.ts` (one test per bucket, including too-large),
  `tests/migration-011-idempotent.test.ts`, `tests/migration-012-idempotent.test.ts` (idempotent, enum enforced),
  `tests/p32-domain-verify.test.ts` (reporting split: robots vs unreachable).

### 7. `src/config.ts` helper: `buildChildProcessEnv`
- **Does:** builds the environment for child processes spawned by tests from an allowlist of OS variables plus explicitly named test
  variables, so no `.env` secret reaches a child. Kept in `config.ts` because that is the only file allowed to read `process.env`.
- **Tests:** `tests/child-env.test.ts`; all 10 child-process spawn sites in the tests use it.

### 8. `demo/soak-offline.ts`
- **Does:** drives the running compose `app` on loopback with hostile URLs, reads and health checks, records memory, restarts the app
  and Postgres, and scans the app log for secrets. It creates a temporary caller token by inserting directly into
  `"fetch".api_tokens`, and deletes it at the end. It refuses non-loopback URLs. It lives in `demo/` so it is not in the runtime image.
- **Tests:** **none automated** (it is a manual tool). Evidence of its runs is in [metrics-report.md](metrics-report.md) section 4.

## 3. Commands

All stack commands use the dev override (production uses `docker-compose.yml` only). Run from the repository root.

| Task | Command |
|---|---|
| Typecheck | `npm run typecheck` |
| Full suite on the host | `npx vitest run` |
| Full suite in the Playwright image | `docker build -q --target builder -t fetch-service-test .`, then the throwaway `docker run` in [decisions.md](decisions.md) ("Running the suite in the Playwright image") |
| Build and start the stack | `docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build -d` |
| Apply migrations (run before `app`; running it twice must change nothing). Build the image first: `migrate` is a separate image and `run` reuses the old one, so a new migration file is silently skipped ("No new migrations to apply") without the build | `docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile migrate build migrate`, then `docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile migrate run --rm migrate` (twice) |
| Health | `curl http://127.0.0.1:3000/healthz` (expects `{"ok":true,"db":"ok"}`) |
| Stack status | `docker compose -f docker-compose.yml -f docker-compose.dev.yml ps` |

## 4. Environment variable names the code and compose use (to compare with `.env.example`)

`.env.example` was **not** compared with the code by me: reading it is blocked by the permission settings. These are the names, taken
from `src/config.ts` and the compose files, so the owner can diff them against it. Values are never listed here.

- **`loadConfig()` (app, scheduler, scripts):** `DATABASE_URL`, `SIGNALS_DATABASE_URL`, `SIGNALS_RO_DATABASE_URL`, `BOT_INFO_URL`,
  `FETCH_DEFAULT_TIMEOUT_MS`, `FETCH_RENDER_TIMEOUT_MS`, `FETCH_MAX_TIMEOUT_MS`, `FETCH_DEFAULT_MAX_BYTES`,
  `FETCH_MAX_DECOMPRESSED_BYTES`, `SEC_USER_AGENT`, `SEC_MAX_RPS`, `PORT`, `HOST`, `LOG_LEVEL`, `BROWSER_MAX_CONCURRENT`,
  `BROWSER_MAX_QUEUE`, `BROWSER_RECYCLE_PAGES`, `BROWSER_RECYCLE_MINUTES`, `SHOTS_DIR`, `SHOTS_MAX_BYTES`, `DOMAIN_MIN_INTERVAL_MS`,
  `ROBOTS_CACHE_TTL_MS`, `METRICS_TOKEN`, `P32_SCHEDULER_ENABLED`, `P32_SCHEDULER_DAILY_HOUR_UTC`, `P32_SCHEDULER_WEEKLY_HOUR_UTC`,
  `P32_ENVIRONMENT`, `SLACK_ALERT_WEBHOOK_URL`.
- **`loadMigrationConfig()` (migrate service only):** `MIGRATION_DATABASE_URL`, `FETCH_DB_USER`, `FETCH_DB_PASSWORD`,
  `SIGNALS_DB_USER`, `SIGNALS_DB_PASSWORD`, `SIGNALS_RO_DB_USER`, `SIGNALS_RO_DB_PASSWORD`, `POSTGRES_DB`.
- **Compose only:** `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`, and (dev override) `POSTGRES_PORT`.
- **Host tests and demos (`loadTestDbUrls()`):** `MIGRATION_DATABASE_URL`, `SIGNALS_DATABASE_URL`, `SIGNALS_RO_DATABASE_URL`, `DATABASE_URL`.
- **Update (config-all):** the list above is the old minimum. Every threshold and limit is now an environment variable read in
  `src/config.ts`; the full list with defaults, bounds and the service that receives each one is [configuration.md](configuration.md).
  Compose passes all of them through blank (`VAR: ${VAR:-}`), including `FETCH_RENDER_TIMEOUT_MS` and the `BROWSER_*` variables that
  were not passed before, and there is a new one-shot `retention` service. `tests/config-guards.test.ts` fails if a variable read by
  `config.ts` is missing from `configuration.md` or from compose. `.env.example` is still not read by me; the block to add is in the
  pull request notes.

Rules while reviewing: no live requests to sec.gov or any company website, no `docker compose down -v` or volume deletion, the
scheduler (`P32_SCHEDULER_ENABLED`) stays off, and `.env` is never opened or printed (it holds the secrets; `.env.example` holds
the placeholders).
