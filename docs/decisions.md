# Architecture & Phase Decisions

This file records `UNVERIFIED` checks, temporary assumptions for Section 8 open decisions, and implementation notes/deviations.

---

## Day-1 UNVERIFIED Checks

### 1. Official Playwright Docker base image with `arm64` support (Section 1)

- **Status:** **PENDING** (not yet runtime-verified)
- **Notes:**
  - Registry tag/manifest check saw `mcr.microsoft.com/playwright:v1.65.2-noble` with `linux/amd64` and `linux/arm64` manifest entries, but pulling and booting the image timed out locally.
  - **Phase 1 override:** Phase 1 uses `node:22-slim` because the Playwright base image download was too slow. Phase 2 must switch to a pinned Playwright image matching the npm Playwright version. The arm64 tag check is still pending.
  - **Runtime user (Phase 1):** `Dockerfile` uses `node:22-slim` and runs as non-root `USER node`.

---

## Section 8 Open Decisions (Temporary Assumptions Only — Owner Decides)

Per Section 0 rule 11, open decisions in Section 8 are not decided here; temporary Phase 1 assumptions are recorded below:

1. **Hosting target:** Assumed `linux/arm64` (`aarch64`) compatible container deployment; multi-arch image supports local development and ARM target hosts.
2. **User-Agent contact & bot-info URL:** `.env.example` uses placeholder `BOT_INFO_URL=https://example.com/bot` and `User-Agent: NamekartFetch/1.0 (+<BOT_INFO_URL>)` until the owner provides the live contact URL/mailbox.
3. **`robots.txt` override:** Assumed no override (always obey `robots.txt`, to be implemented in Phase 3).
4. **Caller tokens:** Standalone per-caller hashed tokens stored in `fetch.api_tokens` and created via `scripts/create-token.ts` until/unless a shared token issuer is chosen.

---

## Phase 1 Implementation Notes & Deviations

- **Static-only `POST /v1/fetch` in Phase 1:** Per phase plan, `POST /v1/fetch` is wired for `mode: "static"` only. `render` and `auto` modes return `400` / unsupported-mode error until Phase 2. `robots.txt` checking and per-domain rate limiting are not yet implemented (Phase 3); therefore Phase 1 manual/automated demos target only the local fixture HTTP server and never real external sites.
- **`safe-fetch.ts` written from scratch:** No `reference/` files were present, so `src/fetch/ssrf.ts` and `src/fetch/safe-fetch.ts` were implemented from scratch.
- **Test-only connector/DNS hooks for offline testing:** Production `ssrf.ts` (`vetUrl` / `isBlockedIp` / `isBlockedHostname`) is completely unmodified and strictly enforces `http:`/`https:`, ports `80`/`443`, no URL credentials, and blocks all private/loopback/CGNAT/link-local/metadata ranges. `safe-fetch.ts` accepts an optional, code-only `SafeFetchTestHooks` parameter (`dnsLookup` and `createDispatcher`) passed in code by tests/demo only and **never** read from `process.env` or runtime config (defaulting strictly to production DNS and pinned `undici` dispatcher). `tests/ssrf.test.ts` runs all 57 distinct hostile URL cases against unmodified `vetUrl` and `safeFetchStatic` with real production rules.
