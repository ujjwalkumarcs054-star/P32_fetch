import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { BrowserPool } from '../src/fetch/browser-pool.js';
import { buildServer } from '../src/server.js';
import {
  authenticateBearerToken,
  constantTimeHashEquals,
  generateRawToken,
  hashToken,
  type TokenStore,
} from '../src/shared/auth.js';

const testConfig: AppConfig = {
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
};

describe('Token Auth & Fastify Phase 1+2 API', { timeout: 90_000 }, () => {
  let fixtureServer: http.Server;
  let fixturePort: number;
  let slowReleaseCallbacks: Array<() => void> = [];

  const rawTokenAllModes = generateRawToken();
  const rawTokenStaticOnly = generateRawToken();
  const tokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'change-monitor',
          token_hash: hashToken(rawTokenAllModes),
          requests_per_minute: 60,
          render_budget_per_day: 100,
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
    fixtureServer = http.createServer((req, res) => {
      if (req.url === '/pricing') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>Example Pricing</title><meta name="description" content="Plans"></head>' +
            '<body><h1>Plans</h1><a href="/signup">Sign up</a><p>Pro Plan $49 — full static pricing details and FAQ content.</p></body></html>',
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
    const app = await buildServer({
      config: testConfig,
      pool: null,
      tokenStore,
      healthCheck: async () => true,
    });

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

  it('enforces caller allowed_modes for render and auto', async () => {
    const app = await buildServer({
      config: testConfig,
      pool: null,
      tokenStore,
      healthCheck: async () => true,
    });

    const forbiddenRender = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${rawTokenStaticOnly}` },
      payload: { url: 'http://fixture.example/spa-shell', mode: 'render' },
    });
    expect(forbiddenRender.statusCode).toBe(403);

    const forbiddenAuto = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${rawTokenStaticOnly}` },
      payload: { url: 'http://fixture.example/spa-shell', mode: 'auto' },
    });
    expect(forbiddenAuto.statusCode).toBe(403);

    await app.close();
  });

  it('supports static, render (with wait_selector), and auto modes via POST /v1/fetch', async () => {
    const app = await buildServer({
      config: testConfig,
      pool: null,
      tokenStore,
      healthCheck: async () => true,
      testHooks: makeStaticHooks(),
      browserTestHooks: makeBrowserHooks(),
    });

    try {
      // Static fetch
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
      expect(staticBody.links).toEqual([{ href: '/signup', text: 'Sign up' }]);
      expect(staticBody.meta).toEqual({ description: 'Plans' });

      // Render mode with wait_selector
      const renderRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: {
          url: 'http://fixture.example/spa-shell',
          mode: 'render',
          wait_until: 'domcontentloaded',
          wait_selector: '#loaded',
        },
      });
      expect(renderRes.statusCode).toBe(200);
      const renderBody = renderRes.json();
      expect(renderBody.mode_used).toBe('render');
      expect(renderBody.text).toContain('Rendered SPA Tier $79');

      // Auto mode on normal HTML -> stays static
      const autoStaticRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: {
          url: 'http://fixture.example/pricing',
          mode: 'auto',
        },
      });
      expect(autoStaticRes.statusCode).toBe(200);
      expect(autoStaticRes.json().mode_used).toBe('static');

      // Auto mode on empty JS shell -> renders via Playwright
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
      const autoRenderBody = autoRenderRes.json();
      expect(autoRenderBody.mode_used).toBe('render');
      expect(autoRenderBody.text).toContain('Rendered SPA Tier $79');

      // Blocked SSRF in render mode via API
      const blockedRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: {
          url: 'http://169.254.169.254/latest/meta-data/',
          mode: 'render',
        },
      });
      expect(blockedRes.statusCode).toBe(400);
      expect(blockedRes.json().error).toBe('blocked_address');
    } finally {
      await app.close();
    }
  });

  it('enforces max 2 concurrent, queue of 10, and returns 429 pool_busy with Retry-After on overflow', async () => {
    const app = await buildServer({
      config: testConfig,
      pool: null,
      tokenStore,
      healthCheck: async () => true,
      testHooks: makeStaticHooks(),
      browserTestHooks: makeBrowserHooks(),
    });

    try {
      // Warm up Chromium once so the 12 slow requests hit the semaphore cleanly
      const warmup = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: { url: 'http://fixture.example/pricing', mode: 'render' },
      });
      expect(warmup.statusCode).toBe(200);

      // Start 2 active + 10 queued = 12 in-flight slow renders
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

      // Give the event loop a moment to enqueue all 12
      await new Promise((r) => setTimeout(r, 250));

      // 13th request must fail immediately with 429 pool_busy and Retry-After
      const overflowRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${rawTokenAllModes}` },
        payload: { url: 'http://fixture.example/pricing', mode: 'render' },
      });
      expect(overflowRes.statusCode).toBe(429);
      expect(overflowRes.headers['retry-after']).toBeDefined();
      expect(overflowRes.json().error).toBe('pool_busy');

      // Release all slow responses as they drain through the 2 slots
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
});
