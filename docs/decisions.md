# Architecture & Phase Decisions

This file records `UNVERIFIED` checks, temporary assumptions for Section 8 open decisions, and implementation notes/deviations.

---

## Day-1 UNVERIFIED Checks

### 1. Official Playwright Docker base image with `arm64` support (Section 1)

- **Checked on:** 2026-12-02
- **Commands / Sources:**
  - `npm view playwright version` -> `1.65.2`
  - `https://mcr.microsoft.com/v2/playwright/tags/list` -> confirmed `v1.65.2-noble`, `v1.65.2-noble-amd64`, `v1.65.2-noble-arm64`, `v1.65.2`, `v1.65.2-arm64`, `v1.65.2-jammy-arm64`
  - `docker manifest inspect mcr.microsoft.com/playwright:v1.65.2-noble`
- **Finding:** **Verified.** `mcr.microsoft.com/playwright:v1.65.2-noble` is a multi-architecture OCI index containing:
  - `linux/amd64` (`sha256:3f936b2fe433744e8e63bb238a2659b9eb1fdd201d7aa65e4c43f2a84726f97c`)
  - `linux/arm64` (`sha256:84e34788d938177a099ac64088e9419d3c470800a50c0c2ff1244e67136fb17a`)
- **Decision / Phase 1 override:** Phase 1 uses `node:22-slim` because the Playwright base image download was too slow; Phase 2 must switch to a pinned Playwright image matching the npm Playwright version, and the arm64 tag check is still pending.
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
- **Test-only overrides for offline testing:** Production `ssrf.ts` (`vetUrl` / `isBlockedIp`) strictly enforces `http:`/`https:`, ports `80`/`443`, no URL credentials, and blocks all private/loopback/CGNAT/link-local/metadata ranges. `safe-fetch.ts` accepts an optional, code-only `TestOverrides` parameter (custom DNS lookup, allowed local test ports, allow-private-ip flag) that is **never** read from `process.env` or runtime config and defaults to strict production enforcement. `tests/ssrf.test.ts` runs all 40+ hostile URL and port/IP blocking assertions against the unmodified production vetting rules without overrides.
