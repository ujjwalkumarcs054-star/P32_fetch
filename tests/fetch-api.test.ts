import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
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
  maxTimeoutMs: 30000,
  defaultMaxBytes: 5 * 1024 * 1024,
  maxDecompressedBytes: 20 * 1024 * 1024,
};

describe('Token Auth & Fastify Phase 1 API', () => {
  let fixtureServer: http.Server;
  let fixturePort: number;

  const rawTokenStatic = generateRawToken();
  const rawTokenRenderOnly = generateRawToken();
  const tokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'change-monitor',
          token_hash: hashToken(rawTokenStatic),
          requests_per_minute: 60,
          render_budget_per_day: 100,
          allowed_modes: ['static'],
          max_bytes: 5 * 1024 * 1024,
        },
        {
          caller_name: 'render-only-caller',
          token_hash: hashToken(rawTokenRenderOnly),
          requests_per_minute: 10,
          render_budget_per_day: 10,
          allowed_modes: ['render'],
          max_bytes: 1024,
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
            '<body><h1>Plans</h1><a href="/signup">Sign up</a><p>Pro Plan $49</p></body></html>',
        );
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
    await new Promise<void>((resolve, reject) => {
      fixtureServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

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

    const caller = await authenticateBearerToken(tokenStore, `Bearer ${rawTokenStatic}`);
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

  it('rejects render/auto modes in Phase 1 and enforces caller allowed_modes', async () => {
    const app = await buildServer({
      config: testConfig,
      pool: null,
      tokenStore,
      healthCheck: async () => true,
    });

    const renderRes = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${rawTokenStatic}` },
      payload: { url: 'http://fixture.example/pricing', mode: 'render' },
    });
    expect(renderRes.statusCode).toBe(400);
    expect(renderRes.json().error).toBe('render_failed');

    const forbiddenModeRes = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${rawTokenRenderOnly}` },
      payload: { url: 'http://fixture.example/pricing', mode: 'static' },
    });
    expect(forbiddenModeRes.statusCode).toBe(403);

    await app.close();
  });

  it('performs static POST /v1/fetch against offline fixture server and blocks hostile URLs', async () => {
    const app = await buildServer({
      config: testConfig,
      pool: null,
      tokenStore,
      healthCheck: async () => true,
      testHooks: {
        dnsLookup: async (hostname) => {
          if (hostname === 'fixture.example') {
            return [{ address: '93.184.216.34', family: 4 }];
          }
          return [{ address: '127.0.0.1', family: 4 }];
        },
        createDispatcher: () =>
          new Agent({
            connect: (_options, callback) => {
              const socket = net.connect(fixturePort, '127.0.0.1', () => callback(null, socket));
              socket.once('error', (err) => callback(err, null));
              return socket;
            },
          }),
      },
    });

    const okRes = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${rawTokenStatic}` },
      payload: {
        url: 'http://fixture.example/pricing',
        mode: 'static',
        include: ['text', 'links', 'meta'],
      },
    });

    expect(okRes.statusCode).toBe(200);
    const body = okRes.json();
    expect(body.id).toMatch(/^ftc_/);
    expect(body.status).toBe(200);
    expect(body.mode_used).toBe('static');
    expect(body.title).toBe('Example Pricing');
    expect(body.text).toContain('Pro Plan $49');
    expect(body.html).toBeNull();
    expect(body.links).toEqual([{ href: '/signup', text: 'Sign up' }]);
    expect(body.meta).toEqual({ description: 'Plans' });
    expect(body.screenshot).toBeNull();
    expect(body.snapshot_id).toBeNull();
    expect(body.lander).toBeNull();

    const blockedRes = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${rawTokenStatic}` },
      payload: {
        url: 'http://169.254.169.254/latest/meta-data/',
        mode: 'static',
      },
    });
    expect(blockedRes.statusCode).toBe(400);
    expect(blockedRes.json().error).toBe('blocked_address');

    await app.close();
  });
});
