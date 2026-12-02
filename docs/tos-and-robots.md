# Terms of Service, Politeness & `robots.txt` Stance

This document records the operational politeness, legal/terms boundary, and `robots.txt` compliance rules enforced by `namekart/fetch-service` (`FETCH`).

---

## 1. Honest Bot Identity & Zero Evasion

- **User-Agent:** `NamekartFetch/1.0 (+<BOT_INFO_URL>)` configured from `BOT_INFO_URL` in environment.
- **No evasion:** No stealth plugins, no `puppeteer-real-browser`, no CAPTCHA solving, no residential/paid anti-bot proxies, no caller-supplied cookies, no login/paywall circumvention, and no social-network scraping.
- **403 / 429 / bot-challenge handling:** Return `blocked_by_site` immediately and stop; **never** auto-retry on `403`, `429`, or challenge pages.

---

## 2. `robots.txt` Compliance (No Override)

- **Always obeyed:** `robots.txt` is fetched over Layer 1 SSRF-guarded `safeFetchStatic` and enforced before any `static`, `render`, or `auto` fetch. There is **no override** flag.
- **Caching & fail-closed behavior:**
  - `200 OK` parsed rules and `404`/`410` (no `robots.txt`) are cached in memory for **24 hours** (resets on container restart).
  - `5xx`, `429`, `401`/`403`, or unreachable/timeout responses **fail closed** (`robots_disallowed`) with a **5-minute** negative cache.
- **Redirects & sub-resources:**
  - `robots.txt` is re-checked on **every redirect hop's origin** in both `static` and `render` modes.
  - Non-navigation sub-resources (CSS, JS, images, fonts) on an already-allowed document are not blocked by `robots.txt` so pages render cleanly, while **all** requests and sub-resources remain gated by the SSRF guards and hard denylist.

---

## 3. Global Rate Limiting & Politeness

- **Per-target-domain cap:** At most **1 request per 2 seconds** (`2000 ms`) per target domain **across all callers**.
- **Server hints:** Honors `Crawl-delay` from `robots.txt` and `Retry-After` from `429`/`503` responses.
- **Collision handling:** Sleeps up to `2 s` (never while holding a browser pool slot, and deducted from the request's overall timeout), then returns `429 rate_limited` with `Retry-After`.
- **Per-caller limits:** Enforced atomically in Postgres (`requests_per_minute`, `render_budget_per_day`, `allowed_modes`, `max_bytes`).

---

## 4. Hard Denylist (Always Enforced, No Override)

Requests (including redirects and browser sub-resources) to any listed domain or subdomain (`*.domain`) are rejected immediately with `robots_disallowed`:

- **Social & professional networks:** `facebook.com`, `fb.com`, `instagram.com`, `threads.net`, `linkedin.com`, `x.com`, `twitter.com`, `tiktok.com`, `snapchat.com`, `reddit.com`, `pinterest.com`, `quora.com`
- **Banks & financial login portals:** `chase.com`, `bankofamerica.com`, `wellsfargo.com`, `citibank.com`, `citi.com`, `capitalone.com`, `americanexpress.com`, `paypal.com`, `hdfcbank.com`, `icicibank.com`, `sbi.co.in`, `onlinesbi.sbi`, `hsbc.com`, `barclays.co.uk`
- **Government login portals:** `login.gov`, `irs.gov`, `ssa.gov`, `usajobs.gov`, `gov.uk`, `service.gov.uk`, `uidai.gov.in`, `incometax.gov.in`, `my.gov.au`, `canada.ca`
