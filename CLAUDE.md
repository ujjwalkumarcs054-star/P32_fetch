# fetch-service: rules for Claude

Project: E:\fetch-service. A polite web fetch service (static + Playwright render) with SSRF protection,
robots.txt enforcement, and P32: an SEC Form D collector, query API, domain verification and scheduler.
The spec is ANTIGRAVITY_SPEC.md. Decisions and assumptions are in docs/decisions.md. Read both before planning work.

## Workflow
- Work on the current phase branch. Never merge to main. Never commit to main.
- Stop-and-wait: for any new phase or non-trivial change, give a plan first (files, tests, risks, open decisions) and wait for approval before writing code.
- After building: run `npx vitest run` on the host and inside the Playwright image, run the migrate service twice when migrations changed, then commit and report. Show real command output. Never say something passes without running it.
- Log every assumption and decision in docs/decisions.md.

## Hard rules
- Never touch anything outside E:\fetch-service.
- Never delete a Docker volume (`docker compose down -v`, `docker volume rm`) without asking.
- No new npm dependencies without asking first. Never run `npm audit fix --force`.
- Never read, print or paste the contents of .env. Never commit .env. Secrets come only from .env via src/config.ts.
- process.env is read only in src/config.ts. Test-only hooks are injected in code, never read from env or config.
- Thresholds and limits have one default each, in src/config.ts (CONFIG_DEFAULTS), and are documented in docs/configuration.md. A new limit needs a config variable, its docs row and a compose passthrough in the same change (tests/config-guards.test.ts enforces this).
- No --no-sandbox for Chromium.
- Use sanitizeErrorMessage in every catch. Never log database URLs, tokens, webhook URLs, raw XML or related-person names.
- Do not change SSRF rules (src/fetch/ssrf.ts, proxy.ts, safe-fetch.ts), blocked IP ranges, robots allow/deny behaviour or browser sandbox settings unless the task explicitly says so. Flag such changes for senior review.
- Tests and demos are offline only (fixtures, MockAgent, fake clock) and use throwaway databases that are dropped afterwards.

## Live requests
- No requests to sec.gov, data.sec.gov or any company website without explicit approval for that specific run, with a stated request cap.
- Abort on SEC 403 or repeated 429. No automatic retries in approved live runs.
- SEC request rate: the default stays 3 req/s. `SEC_MAX_RPS` may be raised, but the hard ceiling is now 10 req/s (SEC's published limit); a higher value fails startup. Approved live runs use the default unless the approval says otherwise.
- The scheduler (P32_SCHEDULER_ENABLED) is controlled by the owner. Do not enable or disable it yourself.

## Local dev notes
- Use the dev override: `docker compose -f docker-compose.yml -f docker-compose.dev.yml ...`
- The dev network uses carrier DNS64; app and p32-scheduler use dns 1.1.1.1/8.8.8.8 in docker-compose.dev.yml only. Keep 64:ff9b::/96 blocked.
- BOT_INFO_URL currently points to a temporary personal GitHub Pages bot page. It must move to a company domain before production.
