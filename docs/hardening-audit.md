# Phase 11 hardening audit (audit only, no protected-file changes)

Branch `phase-11`, date 2026-12-04. Scope: security-sensitive files, the SSRF suite, and a secret/logging audit.
Rules kept: no change to `src/fetch/ssrf.ts`, `proxy.ts`, `safe-fetch.ts`, blocked ranges, robots allow/deny behaviour or
browser launch flags. Anything found there is a **senior-review flag**, not a fix. `.env` was never opened or printed.
No live requests (no sec.gov, no company website) were made for this audit.

Tags: `[OFFLINE]` = done offline in this phase. `[NOT CHECKED]` = could not be checked, reason given.

---

## 1. Senior-review list (read this first)

| # | Item | Status |
|---|---|---|
| 1 | **`64:ff9b::/96` decode question** (`src/fetch/ssrf.ts`). Whether to decode the embedded IPv4 inside RFC 6052 NAT64 addresses and apply the IPv4 rules, instead of rejecting the whole range. Today the whole range is blocked, so the production host must have direct IPv4 egress and a resolver without DNS64 (decisions.md, Phase 8). | **OPEN.** No change made. Needs a senior decision before deploy. |
| 2 | **`robots_reason` plumbing in `src/fetch/proxy.ts` and `src/fetch/safe-fetch.ts`** (commit `8b236ff`). Metadata only: the proxy tags denylist/robots blocks with a `robotsReason` and adds `robots_reason` to its 403 body; `safe-fetch.ts` passes `'denylist'` on the redirect-hop denylist error and `upstreamStatus` on `blocked_by_site`. `browser-pool.ts` and `extract.ts` only carry the value through. | Owner approved keeping it; **senior review required before any deploy** (decisions.md:161). |
| 3 | **Test child processes inherit the full environment** (`...process.env`, 8 sites, section 5). `loadTestDbUrls()` calls `process.loadEnvFile('.env')`, so everything in `.env` is in the vitest process environment and is handed to the spawned scripts. | **Flagged, not changed** (owner instruction). |
| 4 | **`.env.example` history: pending owner check** (section 4, F4). The file was not read (blocked by the permission settings, and the owner said not to read it). Three commits (`445d88c`, `7bce926`, `6144531`) touched it with a DB-URL-shaped value whose password part is 20+ characters. | **PENDING OWNER CHECK.** The owner will inspect those 3 commits and report the result. |
| 5 | **`scripts/soak-offline.ts` is a second token-creating code path** (auth-adjacent, spec 0.10). Spec 2.1 says tokens are created only by `scripts/create-token.ts`; this script inserts a temporary `soak-offline` row directly into `"fetch".api_tokens` (scopes `signals:read` and `signals:ops`, all modes, 600 rpm) and removes it at the end. The Dockerfile builds `scripts/` into `dist/` and the runtime stage copies all of `dist`, so it ships in the runtime image (as `create-token.js` already does: no new capability, but a second path). | **Flagged, not changed.** The owner decides whether to keep it out of the runtime image. |

---

## 2. Security-sensitive files (last change in git history)

`[OFFLINE]` from `git log --all --name-only`. "Flagged" = already on the senior-review list.

| File | Why sensitive | Last change commit | Flag |
|---|---|---|---|
| `src/fetch/ssrf.ts` | Layer 1 IP/host/scheme/port vetting | `445d88c` (Phase 1; **never modified since**) | review item 1 (design question only) |
| `src/fetch/safe-fetch.ts` | Layer 1 pinned fetch, redirects, byte caps | `8b236ff` | review item 2 |
| `src/fetch/proxy.ts` | Layer 2 filtering proxy for Chromium | `8b236ff` | review item 2 |
| `src/fetch/browser-pool.ts` | Chromium launch flags, contexts, recycling | `8b236ff` (only carries the reason) | review item 2 |
| `src/fetch/robots.ts` | robots allow/deny, hard denylist, sub-reasons | `8b236ff` | review item 2 |
| `src/shared/auth.ts` | token hashing, scopes | `6144531` | none |
| `src/config.ts` | the only reader of `process.env` (plus `loadTestDbUrls`) | `79982c8` | review item 3 (`loadEnvFile`) |
| `src/shared/sanitize.ts` | secret redaction in error text | `79982c8` | none |
| `src/shared/metrics.ts` | `/metrics`, bounded labels | `79982c8` | none |
| `src/p32/edgar-client.ts` | SEC 3 req/s cap, 403/429 pause | `a082cba` | none |
| `src/p32/alerts.ts` | Slack webhook, payload minimisation | `79982c8` | none |
| `scripts/create-token.ts` | creates hashed tokens | `6144531` | none |
| `scripts/migrate.ts` | owner-role migrations, role bootstrap | `6144531` | none |
| `docker/postgres-init/01-init-roles.sh` | DB roles at first start | `6144531` | none |
| `docker-compose.yml` / `docker-compose.dev.yml` | ports, memory limit, secrets via `${VAR:?}` | `79982c8` / `0dfd50e` | none |
| `Dockerfile` | non-root `pwuser`, Playwright base image | `5fd7885` | none |

Observed (not changed): `docker-compose.yml` publishes `app` only on `127.0.0.1`, publishes no database port (the dev override
adds `127.0.0.1:15432`), sets `mem_limit: 3g`, `shm_size: 512m`, and has no `--no-sandbox`, `SYS_ADMIN` or privileged mode.
`BOT_INFO_URL` defaults to `https://example.com/bot` in compose; `domain-verify` refuses to run with that placeholder.

---

## 3. SSRF suite

| Check | Result |
|---|---|
| `tests/ssrf.test.ts` on the host `[OFFLINE]` | 190 cases, all passing (verbose run, before this phase's full run) |
| Spec 2.4 acceptance, 40 or more hostile URLs | Met: a guard test asserts `HOSTILE_CASES` has at least 40 entries |
| Static **and** render parity | Confirmed: the same `HOSTILE_CASES` table feeds `it.each` at `tests/ssrf.test.ts:226` (static), `:236` (route) and `:624` (render mode). No test added |
| Full suite on the host `[OFFLINE]` | 14 files, **274 tests passed** |
| Full suite in the Playwright image `[OFFLINE]` | 14 files, **274 tests passed** (throwaway container, source mounted read-only, `--user pwuser`, no `--no-sandbox`) |
| Running compose app, hostile URLs (soak part 1) `[OFFLINE]` | 2240 probes in the valid soak windows (1680 + 560), every one rejected with HTTP 4xx (`blocked_address`, `bad_scheme`, or `robots_disallowed` with reason `denylist`); 0 rows with a 2xx status in `fetch_logs` for the soak caller. Details and the soak's limits in `docs/metrics-report.md` |

---

## 4. Secret and logging audit

Method and result per check. Matched values were **never printed**; history scans report file names and counts only.

| # | Check | Result |
|---|---|---|
| F1 | **Logging calls in `src/`** `[OFFLINE]` | Only 4 call sites: `routes.ts:494` (`request.log.warn` with caller name, target hostname, error code, bounded `robotsReason`; no URL, no body), `server.ts:114` and `:266` (both use `sanitizeErrorMessage`), `server.ts:250` (signal name only). |
| F2 | **Fastify request logging** `[OFFLINE]` | Logger redacts `req.headers.authorization`, `cookie` and `proxy-authorization` (`server.ts:124`). The offline soak scanned the app container log at the end (6179 lines, covering both soak runs): 0 DB-URL-shaped, 0 webhook, 0 `nkf_` token-shaped and 0 bearer-shaped strings, 0 hits for the real metrics token, the soak token or the DB passwords, and 0 error-level lines. 16 `/metrics` bodies were also checked for the same: 0 leaks. Caveat: the scan covers only the traffic the soak generated (hostile-URL rejections, reads, health), not real fetches of real sites. |
| F3 | **`catch` blocks** `[OFFLINE]` | 79 `catch` sites in `src/` across 18 files; `sanitizeErrorMessage` is referenced 34 times in 10 files. Files with `catch` but no `sanitizeErrorMessage` (`browser-pool`, `proxy`, `robots`, `safe-fetch`, `ssrf`, `storage`, `dedupe`, `db`, `config`) were read at every `err.message` / `String(err)` use (17 sites): none is logged. They build `FetchServiceError` text returned to the authenticated caller (SSRF/robots/browser messages that contain the caller's own target host, no secrets), or are used only to classify (`db.ts:78`, `collector.ts:412/489`). I did **not** prove every one of the 79 `catch` blocks individually; this is a targeted review, not a proof. |
| F4 | **`.env.example` history** `[PENDING OWNER CHECK]` | Not read: the Read tool is denied for this path by the permission settings, and the owner instructed not to read it. History facts only: 3 commits touched `.env.example` with a DB-URL pattern whose password part is 20+ characters (`445d88c`, `7bce926`, `6144531`). That is consistent with a long placeholder but does not prove it. **The owner will check the 3 commits and report; this finding stays open until then.** |
| F5 | **Git history scan: DB URLs with a password** `[OFFLINE]` | Files ever matching: 12 test/demo files, `docker-compose.yml` (variable templates) and `.env.example` (see F4). At `HEAD` (excluding `.env.example`): 20 matches in 12 files (4 demo files and 8 test files; compose now uses `${VAR}` templates and no longer matches), **0** with a 20+ character secret-like password. History: the only file with a 20+ character password-shaped value is `.env.example`. |
| F6 | **Git history scan: Slack webhook** `[OFFLINE]` | Matches in 2 files (`demo/p32-phase10-demo.ts`, `tests/p32-scheduler-alerts.test.ts`). **0** real-shaped webhook URLs (`T…/B…/20+ chars`) at `HEAD`, so these are fixtures. |
| F7 | **Git history scan: caller tokens (`nkf_…`)** `[OFFLINE]` | 0 files. |
| F8 | **`.env` ever committed** `[OFFLINE]` | No: no history for `.env` or `.env.local`; `.gitignore` lists `.env`, `exports/`, `*.log`. |
| F9 | **`process.env` reads** `[OFFLINE]` | In `src/`, `scripts/`, `demo/`: only `src/config.ts` (the one mention in `safe-fetch.ts:73` is a comment). Tests: 8 `...process.env` spreads, see section 5. |
| F10 | **`npm audit --omit=dev`** `[OFFLINE]`, read-only, queries the npm registry | `found 0 vulnerabilities`. No dependency changed. (Dev dependencies were omitted, so the earlier known `vitest` advisories are not re-checked here.) |
| F11 | **Stored data minimisation** `[OFFLINE]` | `fetch_logs.requested_url` stores the full requested URL (spec 2.6, 90-day retention); a caller who passes a URL with a secret query string would have it stored. By spec; noted for the hand-over. Related-person names and `raw_xml` are not exposed by any API view (decisions.md, Phase 7). |
| F12 | **Order of checks in `POST /v1/fetch`** `[OFFLINE]` | `routes.ts` runs the robots/denylist check before the SSRF vet. Observed on the running compose app (soak): IP literals and `localhost` return `blocked_address`, non-http schemes return `bad_scheme`, denylist domains return `robots_disallowed` (logged with `robots_reason = denylist`), with no 2xx result. I did not capture network traffic, so "no outbound request" rests on the check order in the code plus the all-4xx results. |
| F13 | **Layer 3 (`DOCKER-USER` egress rules)** `[NOT CHECKED]` | Applied by the platform owner at deploy time; cannot be tested locally. |

---

## 5. Test child processes that inherit `process.env`

All eight sites spread the whole environment into a child process. Because `loadTestDbUrls()` (`src/config.ts:121-124`) runs
`process.loadEnvFile('.env')` when `MIGRATION_DATABASE_URL` is unset, the vitest process environment contains every variable
in `.env`, and each child receives all of them. I did not open `.env`, so I cannot say which variables hold real values.

| File:line | Child process | What the child code reads from the inherited env (by source) | Notes |
|---|---|---|---|
| `tests/diff.test.ts:187` | `scripts/create-token.ts`, `migrate.ts`, `collect-p32.ts`, `backfill-p32.ts`, `retention.ts` (and `create-token` again with a bad `PORT`) | `DATABASE_URL`, `SIGNALS_DATABASE_URL`, `MIGRATION_DATABASE_URL`, the `*_DB_USER`/`*_DB_PASSWORD` set (migrate), `SEC_USER_AGENT`, `SEC_MAX_RPS`, `SLACK_ALERT_WEBHOOK_URL`, `METRICS_TOKEN`, `PORT` | The test overrides the DB URL(s) with a fake URL; the other variables pass through unchanged. `collect-p32` and `backfill-p32` run with a real-valued `SEC_USER_AGENT` if one is in `.env`; the tests rely on the fake signals DB failing before any SEC request (the SEC rate gate needs the signals DB). |
| `tests/metrics-usage.test.ts:364` | `src/server.ts` | `METRICS_TOKEN` (deleted or blanked by the test), `SIGNALS_RO_DATABASE_URL`, `BOT_INFO_URL`, others | Test asserts the fake DB password is not printed. |
| `tests/p32-parser-dedupe.test.ts:633` | `scripts/migrate.ts` | `MIGRATION_DATABASE_URL` (overridden), role passwords from `.env` | Fake migration URL fails first. |
| `tests/p32-pg-integration.test.ts:604` | `src/server.ts` | everything `loadConfig()` reads | Fake fetch URL; startup is expected to fail. |
| `tests/p32-scheduler-alerts.test.ts:144` | `scripts/collect-p32.ts --day 2026-02-30` | `SEC_USER_AGENT`, `SLACK_ALERT_WEBHOOK_URL`, signals URL (overridden) | Invalid day is rejected before any network call. |
| `tests/p32-scheduler-alerts.test.ts:163` | `scripts/p32-scheduler.ts` with `P32_SCHEDULER_ENABLED=false` | `SLACK_ALERT_WEBHOOK_URL`, DB URLs | Exits before the loop; no alert path. |
| `tests/p32-scheduler-alerts.test.ts:772` | `scripts/reset-permanent-failures.ts --all` | DB URLs (overridden with throwaway DB) | Uses the throwaway DB. |
| `tests/p32-scheduler-alerts.test.ts:800` | `scripts/reset-permanent-failures.ts --accession not-valid` | DB URLs (overridden) | Same. |

**Answer to "do the children read any secret from the spread?"** By source, yes, they can: the child scripts call
`loadConfig()` / `loadMigrationConfig()`, which read `METRICS_TOKEN`, `SEC_USER_AGENT`, `SLACK_ALERT_WEBHOOK_URL`,
`SIGNALS_RO_DATABASE_URL`, `MIGRATION_DATABASE_URL` and the DB role passwords from whatever is inherited. None of them is
printed by these tests (several assert the fake password is not printed). Whether real values are present depends on
`.env`, which was not opened. **Risk for the senior reviewer:** a future change that lets a child get past its fake DB could
send a real request carrying a real `SEC_USER_AGENT` or a real Slack webhook. Suggested follow-up (not done): pass an explicit
allowlisted environment instead of `...process.env`. No test was changed.

---

## 6. Findings that need a decision

1. Senior review of items 1 to 3 in section 1 before any deploy.
2. **Pending owner check:** the owner confirms the 3 `.env.example` commits hold placeholders only (F4).
3. Whether to replace the eight `...process.env` spreads with an explicit allowlist (section 5).
