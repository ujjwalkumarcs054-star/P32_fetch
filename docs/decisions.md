# Architecture & Phase Decisions

This file records `UNVERIFIED` checks, temporary assumptions for Section 8 open decisions, and implementation notes/deviations.

---

## Day-1 UNVERIFIED Checks

### 1. Official Playwright Docker base image with `arm64` support (Section 1)

- **Status:** **PENDING** — manifest verified, runtime boot unverified; must be booted on the arm64 host before deploy.
- **Notes:**
  - Registry tag/manifest check saw `mcr.microsoft.com/playwright:v1.65.2-noble` with `linux/amd64` and `linux/arm64` manifest entries (plus `mcr.microsoft.com/playwright:v1.65.2-noble-arm64`).
  - **Phase 1 history:** Phase 1 used `node:22-slim` because the Playwright base image download was too slow.
  - **Phase 2 base image:** Switched [Dockerfile](../Dockerfile) to `mcr.microsoft.com/playwright:v1.65.2-noble` matching `"playwright": "1.65.2"` in `package.json`, running as non-root `USER pwuser` with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` during `npm ci`.
  - **Bundled Node runtime:** Verified inside `mcr.microsoft.com/playwright:v1.65.2-noble`: `node -v` is `v26.14.0` (different from Phase 1's `v22.23.5`).
  - **Postgres base image:** Pinned to `postgres:16-alpine@sha256:f2f98726820d0342055351c6e9d36e705f5bfffb3dd53ff556325114b08afb6d` (`PostgreSQL 16.16`).

---

## Section 8 Open Decisions (Temporary Assumptions Only — Owner Decides)

Per Section 0 rule 11, open decisions in Section 8 are not decided here; temporary assumptions are recorded below:

1. **Hosting target:** Assumed `linux/arm64` (`aarch64`) compatible container deployment; multi-arch image supports local development and ARM target hosts (arm64 runtime boot still pending).
2. **User-Agent contact & bot-info URL:** `.env.example` uses placeholder `BOT_INFO_URL=https://example.com/bot` and `User-Agent: NamekartFetch/1.0 (+<BOT_INFO_URL>)` until the owner provides the live contact URL/mailbox.
3. **`robots.txt` override:** Assumed no override (always obey `robots.txt`, to be implemented in Phase 3).
4. **Caller tokens:** Standalone per-caller hashed tokens stored in `fetch.api_tokens` and created via `scripts/create-token.ts` until/unless a shared token issuer is chosen.

---

## Phase 1 Implementation Notes & Deviations

- **Static-only `POST /v1/fetch` in Phase 1:** `POST /v1/fetch` was initially wired for `mode: "static"` only.
- **`safe-fetch.ts` written from scratch:** No `reference/` files were present, so `src/fetch/ssrf.ts` and `src/fetch/safe-fetch.ts` were implemented from scratch.
- **Test-only connector/DNS hooks for offline testing:** Production `ssrf.ts` (`vetUrl` / `isBlockedIp` / `isBlockedHostname`) is completely unmodified and strictly enforces `http:`/`https:`, ports `80`/`443`, no URL credentials, and blocks all private/loopback/CGNAT/link-local/metadata ranges. `safe-fetch.ts` accepts an optional, code-only `SafeFetchTestHooks` parameter (`dnsLookup` and `createDispatcher`) passed in code by tests/demo only and **never** read from `process.env` or runtime config.

---

## Phase 2 Implementation Notes & Decisions

- **Chromium `/dev/shm` and memory limit:** `docker-compose.yml` configures `mem_limit: 3g` and `shm_size: 512m` on `app` without `--disable-dev-shm-usage`.
- **Chromium sandbox:** Launched without `--no-sandbox`, `SYS_ADMIN`, privileged mode, or disabled seccomp profile.
- **HTTPS proxy vetting (`src/fetch/proxy.ts`):** HTTPS requests are vetted at `CONNECT` time on `host:port`. Because TLS traffic is encrypted end-to-end between Chromium and the destination server, the local filtering forward proxy validates the `CONNECT` authority (`host:port`), enforces ports `80`/`443`, rejects credentials, resolves all A/AAAA DNS records via `vetUrl`, rejects if any IP is blocked, and opens the upstream TCP socket directly to `vetted.pinnedIp`.
- **Defense in depth against browser DNS/loopback bypass:** Chromium is launched with `--proxy-server=http://127.0.0.1:<port>`, `--proxy-bypass-list=<-loopback>`, `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1`, and `--force-webrtc-ip-handling-policy=disable_non_proxied_udp` so Chromium cannot bypass the proxy for loopback targets or resolve DNS itself.
