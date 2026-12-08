import fs from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withDefaults, type AppConfig } from '../src/config.js';
import { BrowserPool } from '../src/fetch/browser-pool.js';
import { DomainRateLimiter } from '../src/fetch/rate-limit.js';
import { RobotsChecker } from '../src/fetch/robots.js';
import { buildServer } from '../src/server.js';
import {
  authenticateBearerToken,
  constantTimeHashEquals,
  generateRawToken,
  hashToken,
  type TokenStore,
} from '../src/shared/auth.js';

describe('Token Auth & Fastify Phase 1+2+3 API', { timeout: 90_000 }, () => {
  let fixtureServer: http.Server;
  let fixturePort: number;
  let tempShotsDir: string;
  let testConfig: AppConfig;
  let slowReleaseCallbacks: Array<() => void> = [];
  let pricingVisit = 0;

  const rawTokenAllModes = generateRawToken();
  const rawTokenOtherCaller = generateRawToken();
  const rawTokenStaticOnly = generateRawToken();
  const tokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'change-monitor',
          token_hash: hashToken(rawTokenAllModes),
          requests_per_minute: 200,
          render_budget_per_day: 200,
          allowed_modes: ['static', 'render', 'auto'],
          max_bytes: 5 * 1024 * 1024,
        },
        {
          caller_name: 'other-caller',
          token_hash: hashToken(rawTokenOtherCaller),
          requests_per_minute: 200,
          render_budget_per_day: 200,
          allowed_modes: ['static', 'render', 'auto'],
          max_bytes: 5 * 1024 * 1024,
        },
        {
          caller_name: 'static-only-caller',
          token_hash: hashToken(rawTokenStaticOnly),
          requests_per_minute: 10,
          render_budget_per_day: 0,
          allowed_modes: ['static'],
          max_bytes: 1024 * 1024,
        },
      ];
    },
  };

  beforeAll(async () => {
    tempShotsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fetch-api-shots-'));
    testConfig = withDefaults({
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      databaseUrl: 'postgres://unused:unused@127.0.0.1:5432/unused',
      botInfoUrl: 'https://example.com/bot',
      userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
      defaultTimeoutMs: 5000,
      renderDefaultTimeoutMs: 20000,
      maxTimeoutMs: 30000,
      defaultMaxBytes: 5 * 1024 * 1024,
      maxDecompressedBytes: 20 * 1024 * 1024,
      browserMaxConcurrent: 2,
      browserMaxQueue: 10,
      browserRecyclePages: 200,
      browserRecycleMinutes: 30,
      shotsDir: tempShotsDir,
      shotsMaxBytes: 5 * 1024 * 1024 * 1024,
      domainMinIntervalMs: 1,
      robotsCacheTtlMs: 86_400_000,
      metricsToken: null,
    });

    fixtureServer = http.createServer((req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('User-agent: *\nAllow: /\nDisallow: /private\n');
        return;
      }
      if (req.url === '/pricing') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>Example Pricing</title><meta name="description" content="Plans"></head>' +
            '<body><h1>Plans</h1><a href="/signup">Sign up</a><p>Pro Plan $49 — full static pricing details and FAQ content.</p></body></html>',
        );
        return;
      }
      if (req.url === '/changing') {
        pricingVisit += 1;
        const price = pricingVisit === 1 ? '$19/mo' : '$29/mo';
        const minsAgo = pricingVisit === 1 ? '3 minutes ago' : '9 minutes ago';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          `<html><head><title>Changing Page</title></head><body>` +
            `<h1>Plans</h1><p>Starter ${price}</p><p>Updated ${minsAgo}</p>` +
            `</body></html>`,
        );
        return;
      }
      if (req.url === '/tall-page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>Tall</title></head><body style="margin:0;height:12000px;"><p>Top</p></body></html>',
        );
        return;
      }
      if (req.url === '/spa-shell') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>SPA Shell</title></head><body>' +
            '<div id="root"></div>' +
            '<script>setTimeout(() => { const el = document.createElement("div"); el.id = "loaded"; el.textContent = "Rendered SPA Tier $79"; document.getElementById("root").appendChild(el); }, 40);</script>' +
            '</body></html>',
        );
        return;
      }
      if (req.url === '/slow') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.write('<html><head><title>Slow</title></head><body><p>Waiting...</p>');
        slowReleaseCallbacks.push(() => {
          res.end('</body></html>');
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      fixtureServer.listen(0, '127.0.0.1', () => resolve());
    });
    fixturePort = (fixtureServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    for (const release of slowReleaseCallbacks) {
      release();
    }
    slowReleaseCallbacks = [];
    await new Promise<void>((resolve, reject) => {
      fixtureServer.close((err) => (err ? reject(err) : resolve()));
    });
    await fs.rm(tempShotsDir, { recursive: true, force: true });
  });

  function makeStaticHooks() {
    return {
      dnsLookup: async (hostname: string) => {
        if (hostname === 'fixture.example') {
          return [{ address: '93.184.216.34', family: 4 as const }];
        }
        return [{ address: '127.0.0.1', family: 4 as const }];
      },
      createDispatcher: () =>
        new Agent({
          connect: (_options, callback) => {
            const socket = net.connect(fixturePort, '127.0.0.1', () => callback(null, socket));
            socket.once('error', (err) => callback(err, null));
            return socket;
          },
        }),
    };
  }

  function makeBrowserHooks() {
    return {
      dnsLookup: async (hostname: string) => {
        if (hostname === 'fixture.example') {
          return [{ address: '93.184.216.34', family: 4 as const }];
        }
        return [{ address: '127.0.0.1', family: 4 as const }];
      },
      connectOverride: () => ({ host: '127.0.0.1', port: fixturePort }),
    };
  }

  function buildTestServer(extra?: { rateLimiter?: DomainRateLimiter }) {
    const staticHooks = makeStaticHooks();
    return buildServer({
      config: testConfig,
      pool: null,
      tokenStore,
      healthCheck: async () => true,
      testHooks: staticHooks,
      browserTestHooks: makeBrowserHooks(),
      robotsChecker: new RobotsChecker({
        userAgent: testConfig.userAgent,
        testHooks: staticHooks,
      }),
      rateLimiter: extra?.rateLimiter ?? new DomainRateLimiter({ minIntervalMs: 1, maxSleepMs: 2000 }),
    });
  }

  it('generates high-entropy tokens and verifies hashes in constant time', async () => {
    const t1 = generateRawToken();
    const t2 = generateRawToken();
    expect(t1).not.toBe(t2);
    expect(t1.startsWith('nkf_')).toBe(true);
    expect(t1.length).toBeGreaterThanOrEqual(40);

    const h1 = hashToken(t1);
    const h2 = hashToken(t2);
    expect(constantTimeHashEquals(h1, h1)).toBe(true);
    expect(constantTimeHashEquals(h1, h2)).toBe(false);
    expect(constantTimeHashEquals(h1, 'short')).toBe(false);

    const caller = await authenticateBearerToken(tokenStore, `Bearer ${rawTokenAllModes}`);
    expect(caller?.callerName).toBe('change-monitor');
    expect(await authenticateBearerToken(tokenStore, 'Bearer invalid_token_value_12345')).toBeNull();
  });

  it('serves /healthz 200 when DB is reachable and 503 when unreachable', async () => {
    const healthyApp = await buildServer({
      config: testConfig,
      pool: null,
      tokenStore,
      healthCheck: async () => true,
    });
    const okRes = await healthyApp.inject({ method: 'GET', url: '/healthz' });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json()).toEqual({ ok: true, db: 'ok' });
    await healthyApp.close();

    const unhealthyApp = await buildServer({
      config: testConfig,
      pool: null,
      tokenStore,
      healthCheck: async () => false,
    });
    const failRes = await unhealthyApp.inject({ method: 'GET', url: '/healthz' });
    expect(failRes.statusCode).toBe(503);
    expect(failRes.json()).toEqual({ ok: false, db: 'unreachable' });
    await unhealthyApp.close();
  });

  it('rejects unauthenticated and invalid-token POST /v1/fetch requests with 401', async () => {
    const app = await buildTestServer();

    const missingAuth = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      payload: { url: 'http://fixture.example/pricing', mode: 'static' },
    });
    expect(missingAuth.statusCode).toBe(401);

    const badAuth = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: 'Bearer wrong_token_value_123456' },
      payload: { url: 'http://fixture.example/pricing', mode: 'static' },
    });
    expect(badAuth.statusCode).toBe(401);

    await app.close();
  });

  it('enforces caller allowed_modes and robots.txt disallow', async () => {
    const app = await buildTestServer();

    const forbiddenRender = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${rawTokenStaticOnly}` },
      payload: { url: 'http://fixture.example/spa-shell', mode: 'render' },
    });
    expect(forbiddenRender.statusCode).toBe(403);

    const robotsBlocked = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${rawTokenAllModes}` },
      payload: { url: 'http://fixture.example/private/admin', mode: 'static' },
    });
    expect(robotsBlocked.statusCode).toBe(403);
    expect(robotsBlocked.json().error).toBe('robots_disallowed');

    await app.close();
  });

  it('supports static, render, auto, snapshots, WebP screenshots (8000px cap), and diff', async () => {
    const app = await buildTestServer();

    try {
      const staticRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: {
          url: 'http://fixture.example/pricing',
          mode: 'static',
          include: ['text', 'links', 'meta'],
        },
      });
      expect(staticRes.statusCode).toBe(200);
      const staticBody = staticRes.json();
      expect(staticBody.mode_used).toBe('static');
      expect(staticBody.text).toContain('Pro Plan $49');
      expect(staticBody.robots.allowed).toBe(true);
      expect(staticBody.robots.checked_at).toBeTruthy();

      // Snapshot #1 + viewport WebP screenshot
      pricingVisit = 0;
      const snap1Res = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: {
          url: 'http://fixture.example/changing',
          mode: 'render',
          screenshot: 'viewport',
          snapshot_key: 'monitor:test',
          include: ['text', 'html'],
        },
      });
      expect(snap1Res.statusCode).toBe(200);
      const s1 = snap1Res.json();
      expect(s1.snapshot_id).toMatch(/^snap_[0-9a-f]{24}$/);
      expect(s1.screenshot).toMatchObject({
        id: expect.stringMatching(/^shot_[0-9a-f]{24}$/),
        width: 1280,
        height: 800,
      });

      // Snapshot #2
      const snap2Res = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: {
          url: 'http://fixture.example/changing',
          mode: 'static',
          snapshot_key: 'monitor:test',
        },
      });
      expect(snap2Res.statusCode).toBe(200);
      const s2 = snap2Res.json();

      // Diff endpoints
      const diffRes = await app.inject({
        method: 'POST',
        url: '/v1/diff',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: { a: s1.snapshot_id, b: 'latest:monitor:test' },
      });
      expect(diffRes.statusCode).toBe(200);
      expect(diffRes.json()).toMatchObject({
        changed: true,
        removed: ['Starter $19/mo'],
        added: ['Starter $29/mo'],
        noise_filtered: 2,
      });

      // Snapshot GET + list + Screenshot GET
      const getSnap = await app.inject({
        method: 'GET',
        url: `/v1/snapshots/${s1.snapshot_id}`,
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
      });
      expect(getSnap.statusCode).toBe(200);
      expect(getSnap.json().has_raw_html).toBe(true);

      const listSnap = await app.inject({
        method: 'GET',
        url: '/v1/snapshots?key=monitor:test&limit=30',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
      });
      expect(listSnap.statusCode).toBe(200);
      expect(listSnap.json().snapshots.length).toBe(2);

      const getShot = await app.inject({
        method: 'GET',
        url: s1.screenshot.url,
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
      });
      expect(getShot.statusCode).toBe(200);
      expect(getShot.headers['content-type']).toContain('image/webp');
      // RIFF....WEBP magic bytes
      expect(getShot.rawPayload.subarray(0, 4).toString('ascii')).toBe('RIFF');
      expect(getShot.rawPayload.subarray(8, 12).toString('ascii')).toBe('WEBP');

      // Full screenshot height capped at 8000 px
      const tallRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: {
          url: 'http://fixture.example/tall-page',
          mode: 'render',
          screenshot: 'full',
        },
      });
      expect(tallRes.statusCode).toBe(200);
      expect(tallRes.json().screenshot.height).toBe(8000);

      // Traversal and malformed screenshot/snapshot IDs rejected
      for (const badPath of [
        '/v1/screenshots/%2e%2e%2f%2e%2e%2fetc%2fpasswd.webp',
        '/v1/screenshots/..%2Fsecret.webp',
        '/v1/screenshots/sub/nested.webp',
        '/v1/screenshots/not_valid_id.webp',
        '/v1/snapshots/not_valid_id',
      ]) {
        const badRes = await app.inject({
          method: 'GET',
          url: badPath,
          headers: { authorization: `Bearer ${rawTokenAllModes}` },
        });
        expect(badRes.statusCode).toBe(400);
      }

      // Raw dot-dot segments (light-my-request normalizes .. before Fastify routing -> 404; wire socket -> 400)
      for (const dotPath of ['/v1/screenshots/../../etc/passwd', '/v1/screenshots/..']) {
        const dotRes = await app.inject({
          method: 'GET',
          url: dotPath,
          headers: { authorization: `Bearer ${rawTokenAllModes}` },
        });
        expect([400, 404]).toContain(dotRes.statusCode);
      }

      // Auto mode on SPA shell
      const autoRenderRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: {
          url: 'http://fixture.example/spa-shell',
          mode: 'auto',
          wait_selector: '#loaded',
        },
      });
      expect(autoRenderRes.statusCode).toBe(200);
      expect(autoRenderRes.json().mode_used).toBe('render');
      expect(autoRenderRes.json().text).toContain('Rendered SPA Tier $79');
    } finally {
      await app.close();
    }
  });

  it('enforces caller isolation across snapshots, snapshot lists, screenshots, and diffs', async () => {
    const app = await buildTestServer();

    try {
      // Caller A creates a snapshot under shared:key
      const resA = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: {
          url: 'http://fixture.example/pricing',
          mode: 'static',
          snapshot_key: 'shared:key',
        },
      });
      expect(resA.statusCode).toBe(200);
      const snapA = resA.json().snapshot_id as string;

      // Caller B creates snapshots under shared:key and b-only:key plus a screenshot
      const resB1 = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenOtherCaller}` },
        payload: {
          url: 'http://fixture.example/changing',
          mode: 'render',
          screenshot: 'viewport',
          snapshot_key: 'b-only:key',
        },
      });
      expect(resB1.statusCode).toBe(200);
      const snapB1 = resB1.json().snapshot_id as string;
      const shotB1Url = resB1.json().screenshot.url as string;

      const resB2 = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenOtherCaller}` },
        payload: {
          url: 'http://fixture.example/pricing',
          mode: 'static',
          snapshot_key: 'shared:key',
        },
      });
      expect(resB2.statusCode).toBe(200);
      const snapB2 = resB2.json().snapshot_id as string;

      // Caller A cannot read Caller B's snapshot id (404)
      const getB = await app.inject({
        method: 'GET',
        url: `/v1/snapshots/${snapB1}`,
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
      });
      expect(getB.statusCode).toBe(404);

      // Caller A cannot read Caller B's screenshot id (404)
      const getShotB = await app.inject({
        method: 'GET',
        url: shotB1Url,
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
      });
      expect(getShotB.statusCode).toBe(404);

      // Caller A querying Caller B's snapshot key gets 404
      const listBOnly = await app.inject({
        method: 'GET',
        url: '/v1/snapshots?key=b-only:key&limit=30',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
      });
      expect(listBOnly.statusCode).toBe(404);

      // Caller A querying shared:key sees only Caller A's snapshot, never Caller B's
      const listSharedA = await app.inject({
        method: 'GET',
        url: '/v1/snapshots?key=shared:key&limit=30',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
      });
      expect(listSharedA.statusCode).toBe(200);
      const idsForA = (listSharedA.json().snapshots as Array<{ id: string }>).map((s) => s.id);
      expect(idsForA).toEqual([snapA]);
      expect(idsForA).not.toContain(snapB2);

      // Caller A cannot diff using Caller B's snapshot id (in a, b, or latest:b-only:key) -> 404
      for (const payload of [
        { a: snapB1, b: snapA },
        { a: snapA, b: snapB1 },
        { a: snapA, b: 'latest:b-only:key' },
      ]) {
        const diffRes = await app.inject({
          method: 'POST',
          url: '/v1/diff',
          headers: { authorization: `Bearer ${rawTokenAllModes}` },
          payload,
        });
        expect(diffRes.statusCode).toBe(404);
      }
    } finally {
      await app.close();
    }
  });

  it('enforces max 2 concurrent, queue of 10, and returns 429 pool_busy with Retry-After on overflow', async () => {
    const app = await buildTestServer();

    try {
      const warmup = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: { url: 'http://fixture.example/pricing', mode: 'render' },
      });
      expect(warmup.statusCode).toBe(200);

      const inFlight: Array<Promise<Awaited<ReturnType<typeof app.inject>>>> = [];
      for (let i = 0; i < 12; i++) {
        inFlight.push(
          app.inject({
            method: 'POST',
            url: '/v1/fetch',
            headers: { authorization: `Bearer ${rawTokenAllModes}` },
            payload: { url: 'http://fixture.example/slow', mode: 'render', timeout_ms: 15000 },
          }),
        );
      }

      await new Promise((r) => setTimeout(r, 250));

      const overflowRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: { url: 'http://fixture.example/pricing', mode: 'render' },
      });
      expect(overflowRes.statusCode).toBe(429);
      expect(overflowRes.headers['retry-after']).toBeDefined();
      expect(overflowRes.json().error).toBe('pool_busy');

      const releaser = setInterval(() => {
        while (slowReleaseCallbacks.length > 0) {
          const fn = slowReleaseCallbacks.shift();
          fn?.();
        }
      }, 50);

      const results = await Promise.all(inFlight);
      clearInterval(releaser);
      for (const r of results) {
        expect(r.statusCode).toBe(200);
      }
    } finally {
      await app.close();
    }
  });

  it('recycles Chromium after reaching recyclePages threshold', async () => {
    const smallRecyclePool = new BrowserPool({
      maxConcurrent: 2,
      maxQueue: 10,
      recyclePages: 2,
      testHooks: makeBrowserHooks(),
    });

    try {
      await smallRecyclePool.render({
        url: 'http://fixture.example/pricing',
        userAgent: testConfig.userAgent,
      });
      await smallRecyclePool.render({
        url: 'http://fixture.example/pricing',
        userAgent: testConfig.userAgent,
      });
      expect(smallRecyclePool.getStats().recycleCount).toBe(1);

      await smallRecyclePool.render({
        url: 'http://fixture.example/pricing',
        userAgent: testConfig.userAgent,
      });
      expect(smallRecyclePool.getStats().pagesRendered).toBe(1);
    } finally {
      await smallRecyclePool.close();
    }
  });

  // Phase 11: offline proof of the remaining two recycle triggers (spec 2.3) with low thresholds
  // injected in code (BrowserPoolOptions), so no 30-minute wait and no real site is needed.
  it('recycles Chromium after the recycleMs age threshold (time-based trigger)', async () => {
    const agePool = new BrowserPool({
      maxConcurrent: 1,
      maxQueue: 1,
      recycleMs: 50,
      testHooks: makeBrowserHooks(),
    });

    try {
      // With a 50 ms age limit the browser is already "old" when the first render releases its
      // slot, so the pool recycles either at that release or before the next render.
      await agePool.render({
        url: 'http://fixture.example/pricing',
        userAgent: testConfig.userAgent,
      });
      await new Promise((r) => setTimeout(r, 150));

      await agePool.render({
        url: 'http://fixture.example/pricing',
        userAgent: testConfig.userAgent,
      });
      // Each release of an idle pool older than recycleMs recycles Chromium, and both renders
      // succeeded on a freshly launched browser.
      expect(agePool.getStats().recycleCount).toBeGreaterThanOrEqual(1);
    } finally {
      await agePool.close();
    }
  });

  it('recycles Chromium after a render timeout (crash/timeout trigger)', async () => {
    const timeoutPool = new BrowserPool({
      maxConcurrent: 1,
      maxQueue: 1,
      testHooks: makeBrowserHooks(),
    });

    try {
      await timeoutPool.render({
        url: 'http://fixture.example/pricing',
        userAgent: testConfig.userAgent,
      });
      expect(timeoutPool.getStats().recycleCount).toBe(0);

      await expect(
        timeoutPool.render({
          url: 'http://fixture.example/slow',
          userAgent: testConfig.userAgent,
          timeoutMs: 400,
        }),
      ).rejects.toMatchObject({ code: 'timeout' });

      while (slowReleaseCallbacks.length > 0) {
        slowReleaseCallbacks.shift()?.();
      }

      await timeoutPool.render({
        url: 'http://fixture.example/pricing',
        userAgent: testConfig.userAgent,
      });
      expect(timeoutPool.getStats().recycleCount).toBe(1);
      expect(timeoutPool.getStats().pagesRendered).toBe(1);
    } finally {
      await timeoutPool.close();
    }
  });
});
