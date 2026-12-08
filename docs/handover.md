# Hand-over note: fetch-service (FETCH + P32)

Written for the engineer or team who takes over this repository. Branch state: `phase-11` (not merged to `main`).
Source of truth for decisions and open items is `docs/decisions.md`; the spec is `ANTIGRAVITY_SPEC.md`.
This note was written on 2026-12-04 and states what is verified, what is not, and what needs live data.

---

## 1. What this is

Two internal services in one repo, one Postgres, one Compose project:

- **FETCH:** a polite web fetch service (static fetch and Playwright render) for user-supplied URLs, with a three-layer SSRF
  guard, robots.txt enforcement with a hard denylist, per-caller limits, snapshots, diffs and WebP screenshots.
- **P32:** an SEC EDGAR Form D collector, a normalised funding-events table in the `signals` schema, an internal query API,
  heuristic company-domain verification (through FETCH), and an optional scheduler.

### Architecture in short
- **SSRF guard.** Layer 1: `src/fetch/ssrf.ts` + `safe-fetch.ts` (static path, pinned connections, redirect re-vetting).
  Layer 2: `src/fetch/proxy.ts`, a local filtering proxy that Chromium is forced through. Layer 3: the platform owner's
  `DOCKER-USER` egress rules (`docs/egress-rules.md`); **not implemented or testable in this repo**.
- **Database roles.** Owner role (migrations only, never given to `app`); `fetch_app` (`fetch` schema); `signals_app`
  (`signals` schema, used by the collector/scheduler); `signals_ro` (the running HTTP server; `SELECT` on three safe views only).
- **Services (Compose).** `postgres`, `app` (profile-less), `migrate` (profile `migrate`), `p32-scheduler` (profile `scheduler`,
  off by default).
- **Auth.** Per-caller Bearer tokens in `fetch.api_tokens`, hashed, with allowed modes, limits and scopes. `/metrics` has a
  separate `METRICS_TOKEN`.

## 2. Runbook (local; no deployment scripts exist or were written)

All commands use the dev override: `docker compose -f docker-compose.yml -f docker-compose.dev.yml ...`.
(Production uses `docker-compose.yml` only; the dev file adds a loopback Postgres port and public DNS for `app`.)

| Task | Command |
|---|---|
| Build and start | `... up --build -d` |
| Migrate (run before `app` on every upgrade; running it twice must change nothing) | first `... --profile migrate build migrate`, then `... --profile migrate run --rm migrate` (run it twice; the second run must say "No new migrations to apply") |
| Health | `GET http://127.0.0.1:3000/healthz` |
| Create a token | `npx tsx scripts/create-token.ts --caller <name> --modes static --scopes signals:read` |
| Tests on the host | `npx vitest run` |
| Tests in the Playwright image | build `--target builder -t fetch-service-test`, then the throwaway `docker run` in `docs/decisions.md` ("Running the suite in the Playwright image") |
| Manual SEC collection (live, capped) | `npx tsx --env-file=.env scripts/collect-p32.ts --day YYYY-MM-DD --max-requests N` |
| Backfill (live) | `npx tsx scripts/backfill-p32.ts --since 2026-10-01 --until <day>` |
| Domain verification (live, capped) | `scripts/domain-verify.ts` (`--limit`, `--max-sec-requests`, `--max-fetch-calls`, `--token-stdin`) |
| Reset permanent failures | `scripts/reset-permanent-failures.ts --all` or `--accession <no>` |
| Retention (fetch logs, snapshots, screenshots, and related-person data per [decision 128](decisions/128-related-person-retention.md)); needs `DATABASE_URL` and `SIGNALS_DATABASE_URL`; exits 1 if either part fails or `SIGNALS_DATABASE_URL` is missing; logs counts only | `docker compose --profile retention run --rm retention` (the owner schedules it on the server) |
| Configuration reference (every threshold and limit, its default and bounds) | [configuration.md](configuration.md) |
| Offline soak (loopback only; dev-only tool, not in the runtime image) | `npx tsx --env-file=.env demo/soak-offline.ts --duration-min 120 --log <file.jsonl>` |

Why the migrate build step: `migrate` is a separate image from `app` and `run` reuses whatever image already exists, so without the build a new `migrations/*.sql` file is not in it and the run prints "No new migrations to apply" while the migration is still pending (seen with migration 013).

Rules that stay in force: no `docker compose down -v` or volume deletion without asking; the scheduler
(`P32_SCHEDULER_ENABLED`) is controlled by the owner; no live SEC or company-website requests without explicit approval
and a request cap; abort on SEC 403 or repeated 429; no automatic retries in live runs.

## 3. Known limits and deviations from the spec

- **Node version.** The Playwright base image bundles Node v26.14.0, not Node 22 as the spec's stack line says (decisions.md, Day-1 check). A check of the suite on Node 22 was attempted in the pre-review cleanup but **not completed**, so there is no Node 22 result; the production Node version was not changed and moving it is the owner's decision.
- **`robots_reason` in the error body.** Additive field on `POST /v1/fetch` errors; documented in `docs/consumer-wiring.md`.
- **robots.txt `too_large`** has its own `robots_reason`, `robots_too_large` (migration 012, Phase 11 pre-review cleanup); it is still fail-closed and still reported as `unreachable` in domain-verify.
- **Static result shape** `{url,status,headers,contentType,body,bytes}` exists only as an in-process field, not over HTTP.
- **Browser flags.** No `--no-sandbox`, no `--disable-web-security`; Chromium runs as non-root `pwuser`.
- **`domain-verify` CLI defaults** are `--limit 45`, `--max-fetch-calls 150`; the library's own default cap is 50 calls per run.
  Check the effective cap before approving a live run.
- **Vitest on Windows** needs `resolve.preserveSymlinks: true` (`vitest.config.ts`) to avoid duplicate module instances.

## 4. Pending, UNVERIFIED and senior-review items (from `docs/decisions.md` and Phase 11)

**Senior review before any deploy (in this order):**
1. `64:ff9b::/96`: decode the embedded IPv4 and apply the IPv4 rules, or keep rejecting the whole range? Today it is rejected, so
   production needs direct IPv4 egress and a resolver without DNS64.
2. `robots_reason` plumbing in `src/fetch/proxy.ts` and `src/fetch/safe-fetch.ts` (metadata only; owner approved keeping it).
3. Test child-process environment allowlist: all ten child-process spawn sites in the tests (eight explicit `...process.env` spreads plus two in `p32-precision-csv.test.ts` that inherited the environment implicitly) now use `buildChildProcessEnv()` in `src/config.ts` (a security-sensitive file; read the helper and `tests/child-env.test.ts`). Details in `docs/hardening-audit.md` section 5.
4. `demo/soak-offline.ts` is a second token-creating path (inserts a temporary caller directly into `fetch.api_tokens`, outside `create-token.ts`). It lives in `demo/`, outside the build, and was verified absent from the runtime image's `dist/`; confirm a dev-only tool that writes tokens is acceptable.

Resolved: the `.env.example` history (commits `445d88c`, `7bce926`, `6144531`) was checked by the owner: placeholders only (`dev_*_change_me`), no rotation needed.

**Still PENDING or UNVERIFIED:**
- **arm64 runtime boot.** The Playwright image manifest lists `linux/arm64`, but nothing was booted on an arm64 host (this machine is not arm64). A local QEMU-emulated build was started and cancelled on the owner's instruction, so there is no arm64 result of any kind: the check is deferred to the real arm64 host and must be done before deploy.
- **`BOT_INFO_URL`** points to a temporary personal GitHub Pages page with a personal contact; it must move to a company domain and mailbox before production.
- **Related-person retention:** decided in [decision 128](decisions/128-related-person-retention.md) (names deleted after 90 days, configurable; personal addresses never stored). **Still to do by the owner:** schedule the `retention` compose job on the server; until it runs, names stay stored.
- **Hard denylist** was seeded in Phase 3; the owner will revisit before deploy.
- **Weekly rebuild index** (`master.YYYYMMDD.idx` / full index) never run live.
- **`-index.json` fallback** and rare Form D shapes (`aggregateNetAssetValueRange`, multi-issuer) never seen live.
- **Layer 3 egress rules** are the owner's job at deploy time.
- **Real-site latency, memory and Chromium recycle behaviour under load are unmeasured.** Part 2 of the soak was skipped by owner decision; recycling was proven offline with low thresholds injected in code (`tests/fetch-api.test.ts`). The 80-minute local soak is the local result; **a soak with Chromium rendering real sites is required on the deploy host** (`docs/metrics-report.md`).
- **Metrics targets that need live data** (30 days ingested, 600 events, parse rate at volume, verified-domain rate and precision, unattended collector): see `docs/metrics-report.md`.

## 5. Section 8 open decisions (owner decides; current assumptions only)

| Decision | Current assumption (recorded, not decided) |
|---|---|
| Hosting target | `linux/arm64` compatible; local Compose only, nothing deployed |
| User-Agent contact mailbox and bot-info page | Temporary personal page and email; must change before production |
| robots override | None (always obey) |
| P11 evidence retention | Not defined |
| Related-person names shown to customers | Never exposed by any API; names stored with the filing only |
| Own tokens vs a shared token issuer | Own hashed per-caller tokens |
| Who wires consumers (PR #205, #194 owners) | Not decided; `docs/consumer-wiring.md` is documentation only |

## 6. Where to look

- `docs/decisions.md`: every assumption, UNVERIFIED finding and deviation.
- `docs/review-guide.md`: what to review first and in what order, with the covering tests and the commands.
- `docs/hardening-audit.md`: Phase 11 audit and the senior-review list.
- `docs/consumer-wiring.md`: how to connect a consumer.
- `docs/metrics-report.md`: what was measured offline, what needs live data, soak results.
- `docs/tos-and-robots.md`, `docs/egress-rules.md`, `docs/precision-labeling.md`.
