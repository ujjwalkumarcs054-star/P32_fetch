import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserPool } from '../src/fetch/browser-pool.js';
import {
  createPgUsageLimiter,
  DomainRateLimiter,
  parseRetryAfterMs,
} from '../src/fetch/rate-limit.js';
import {
  HARD_DENYLIST_DOMAINS,
  isDenylistedHostname,
  isPathAllowedByRobots,
  parseRobotsTxt,
  RobotsChecker,
} from '../src/fetch/robots.js';
import { safeFetchStatic, type SafeFetchTestHooks } from '../src/fetch/safe-fetch.js';
import type { DnsLookupFn } from '../src/fetch/ssrf.js';
import { fetchLimits } from './helpers/fetch-limits.js';

describe('robots.txt, hard denylist, and rate limiting', { timeout: 60_000 }, () => {
  let fixtureServer: http.Server;
  let fixturePort: number;
  let currentNowMs = 1_700_000_000_000;
  let robotsFetchCount = 0;
  let robotsMode: 'allow' | 'disallow' | '404' | '500' | '429' | 'crawl_delay' = 'allow';

  const dnsLookup: DnsLookupFn = async (hostname) => {
    const h = hostname.toLowerCase();
    if (
      h === 'public.example' ||
      h === 'disallowed.example' ||
      h === 'flaky.example'
    ) {
      return [{ address: '93.184.216.34', family: 4 }];
    }
    throw new Error(`ENOTFOUND ${hostname}`);
  };

  function makeStaticHooks(): SafeFetchTestHooks {
    return {
      dnsLookup,
      createDispatcher: () =>
        new Agent({
          connect: (_opts, cb) => {
            const socket = net.connect(fixturePort, '127.0.0.1', () => cb(null, socket));
            socket.once('error', (err) => cb(err, null));
            return socket;
          },
        }),
    };
  }

  beforeAll(async () => {
    fixtureServer = http.createServer((req, res) => {
      const host = req.headers.host ?? '';
      if (req.url === '/robots.txt') {
        robotsFetchCount += 1;
        if (host.startsWith('disallowed.example')) {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('User-agent: *\nDisallow: /private\n');
          return;
        }
        if (robotsMode === '404') {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        if (robotsMode === '500') {
          res.writeHead(500);
          res.end('Server Error');
          return;
        }
        if (robotsMode === '429') {
          res.writeHead(429, { 'retry-after': '120' });
          res.end('Rate Limited');
          return;
        }
        if (robotsMode === 'crawl_delay') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('User-agent: NamekartFetch\nCrawl-delay: 5\nDisallow: /secret\n');
          return;
        }
        if (robotsMode === 'disallow') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('User-agent: *\nDisallow: /blocked\nAllow: /blocked/public\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('User-agent: *\nAllow: /\n');
        return;
      }

      if (req.url === '/allowed' || req.url === '/blocked/public') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body><p>Allowed Page</p></body></html>');
        return;
      }
      if (req.url === '/redirect-to-disallowed') {
        res.writeHead(302, { location: 'http://disallowed.example/private/secret' });
        res.end();
        return;
      }
      if (req.url === '/redirect-to-denylist') {
        res.writeHead(302, { location: 'https://linkedin.com/in/test' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    fixturePort = (fixtureServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      fixtureServer.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it('parses robots.txt groups, longest-match rules, and Crawl-delay', () => {
    const parsed = parseRobotsTxt(
      [
        'User-agent: *',
        'Disallow: /',
        '',
        'User-agent: NamekartFetch',
        'Crawl-delay: 4',
        'Disallow: /admin',
        'Allow: /admin/public',
      ].join('\n'),
    );

    expect(parsed.crawlDelayMs).toBe(4000);
    expect(isPathAllowedByRobots('/pricing', parsed)).toBe(true);
    expect(isPathAllowedByRobots('/admin/users', parsed)).toBe(false);
    expect(isPathAllowedByRobots('/admin/public/info', parsed)).toBe(true);
  });

  it('enforces configurable in-code hard denylist on exact and subdomains', () => {
    expect(HARD_DENYLIST_DOMAINS.length).toBeGreaterThan(10);
    expect(isDenylistedHostname('linkedin.com')).toBe(true);
    expect(isDenylistedHostname('www.linkedin.com')).toBe(true);
    expect(isDenylistedHostname('login.gov')).toBe(true);
    expect(isDenylistedHostname('chase.com')).toBe(true);
    expect(isDenylistedHostname('example.com')).toBe(false);
  });

  it('caches 200 and 404/410 for 24h, and fails closed for 5m on 5xx and 429', async () => {
    const checker = new RobotsChecker({
      userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
      now: () => currentNowMs,
      testHooks: makeStaticHooks(),
    });

    // 1. 200 parsed + 24h cache
    robotsMode = 'disallow';
    robotsFetchCount = 0;
    const okRes = await checker.checkUrl('http://public.example/blocked/public');
    expect(okRes.allowed).toBe(true);
    expect(robotsFetchCount).toBe(1);

    await expect(checker.checkUrl('http://public.example/blocked/secret')).rejects.toMatchObject({
      code: 'robots_disallowed',
    });
    expect(robotsFetchCount).toBe(1); // served from 24h cache

    // Advance 23h59m -> still cached
    currentNowMs += 23 * 60 * 60 * 1000 + 59 * 60 * 1000;
    await checker.checkUrl('http://public.example/allowed');
    expect(robotsFetchCount).toBe(1);

    // Advance past 24h -> re-fetches
    currentNowMs += 2 * 60 * 1000;
    robotsMode = '404';
    const afterExpiry = await checker.checkUrl('http://public.example/blocked/secret');
    expect(afterExpiry.allowed).toBe(true);
    expect(robotsFetchCount).toBe(2);

    // 2. 500 -> fails closed for 5m
    checker.clearCache();
    robotsMode = '500';
    robotsFetchCount = 0;
    await expect(checker.checkUrl('http://flaky.example/page')).rejects.toMatchObject({
      code: 'robots_disallowed',
    });
    expect(robotsFetchCount).toBe(1);

    // Within 5m negative cache -> does not re-fetch
    currentNowMs += 4 * 60 * 1000;
    await expect(checker.checkUrl('http://flaky.example/page')).rejects.toMatchObject({
      code: 'robots_disallowed',
    });
    expect(robotsFetchCount).toBe(1);

    // After 5m -> retries and allows if 200
    currentNowMs += 2 * 60 * 1000;
    robotsMode = 'allow';
    const recovered = await checker.checkUrl('http://flaky.example/page');
    expect(recovered.allowed).toBe(true);
    expect(robotsFetchCount).toBe(2);

    // 3. 429 on robots.txt -> fails closed
    checker.clearCache();
    robotsMode = '429';
    await expect(checker.checkUrl('http://flaky.example/page')).rejects.toMatchObject({
      code: 'robots_disallowed',
    });
  });

  it('re-checks robots.txt and denylist on every redirect hop in both static and render modes', async () => {
    robotsMode = 'allow';
    const checker = new RobotsChecker({
      userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
      testHooks: makeStaticHooks(),
    });

    // Static mode redirect to robots-disallowed origin
    await expect(
      safeFetchStatic(
        {
          url: 'http://public.example/redirect-to-disallowed',
          ...fetchLimits(),
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
          robotsChecker: checker,
        },
        makeStaticHooks(),
      ),
    ).rejects.toMatchObject({ code: 'robots_disallowed' });

    // Static mode redirect to denylist domain
    await expect(
      safeFetchStatic(
        {
          url: 'http://public.example/redirect-to-denylist',
          ...fetchLimits(),
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
          robotsChecker: checker,
        },
        makeStaticHooks(),
      ),
    ).rejects.toMatchObject({ code: 'robots_disallowed' });

    // Render mode redirect to robots-disallowed origin
    const pool = new BrowserPool({
      robotsChecker: checker,
      testHooks: {
        dnsLookup,
        connectOverride: () => ({ host: '127.0.0.1', port: fixturePort }),
      },
    });
    try {
      await expect(
        pool.render({
          url: 'http://public.example/redirect-to-disallowed',
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
          robotsChecker: checker,
        }),
      ).rejects.toMatchObject({ code: 'robots_disallowed' });
    } finally {
      await pool.close();
    }
  });

  it('sleeps up to 2s per domain then returns 429 rate_limited with Retry-After', async () => {
    let fakeNow = 10_000;
    const sleeps: number[] = [];
    const limiter = new DomainRateLimiter({
      minIntervalMs: 2000,
      maxSleepMs: 2000,
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
    });

    // Request 1: immediate
    const first = await limiter.acquire('example.com', null, 10_000);
    expect(first.waitedMs).toBe(0);

    // Request 2 at +500ms: sleeps 1500ms (<= 2000ms)
    fakeNow += 500;
    const second = await limiter.acquire('example.com', null, 10_000);
    expect(second.waitedMs).toBe(1500);
    expect(sleeps).toEqual([1500]);

    // Request 3 immediately: nextAllowedAt is +2000ms; Crawl-delay 5000ms pushes next window;
    // simulate rapid collision > 2000ms wait -> 429 rate_limited
    limiter.recordRetryAfter('example.com', '10');
    await expect(limiter.acquire('example.com', null, 10_000)).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
      retryAfterSeconds: 10,
    });

    // Wait exceeds remaining request timeout -> rate_limited
    const limiterShort = new DomainRateLimiter({
      minIntervalMs: 2000,
      maxSleepMs: 2000,
      now: () => 50_000,
      sleep: async () => {},
    });
    await limiterShort.acquire('slow.example', null, 5000);
    await expect(limiterShort.acquire('slow.example', null, 1000)).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
    });

    expect(parseRetryAfterMs('30', 1000)).toBe(30_000);
  });

  it('enforces per-caller RPM and daily render budget in Postgres usage limiter', async () => {
    let rpmCount = 0;
    let renderCount = 0;
    const mockPool = {
      async query(sql: string) {
        if (sql.includes('caller_rate_windows')) {
          rpmCount += 1;
          return { rows: [{ request_count: rpmCount }] };
        }
        if (sql.includes('caller_daily_renders')) {
          renderCount += 1;
          return { rows: [{ render_count: renderCount }] };
        }
        return { rows: [] };
      },
    } as unknown as Parameters<typeof createPgUsageLimiter>[0];

    const usage = createPgUsageLimiter(mockPool);
    await usage.consumeRequest('p32', 2);
    await usage.consumeRequest('p32', 2);
    await expect(usage.consumeRequest('p32', 2)).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
    });

    await usage.consumeRender('p32', 1);
    await expect(usage.consumeRender('p32', 1)).rejects.toMatchObject({
      code: 'rate_limited',
      httpStatus: 429,
    });
  });
});
