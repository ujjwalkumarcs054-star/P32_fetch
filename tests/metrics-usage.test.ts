import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Pool } from 'pg';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { createPgUsageLimiter } from '../src/fetch/rate-limit.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { ALLOWED_METRIC_ERROR_CODES, ALLOWED_SSRF_LAYERS } from '../src/shared/metrics.js';

describe('Phase 4: /metrics and /v1/usage', { timeout: 60_000 }, () => {
  let fixtureServer: http.Server;
  let fixturePort: number;
  let tempShotsDir: string;

  const secretDbPassword = 'super_secret_db_password_987';
  const secretMetricsToken = 'metrics_bearer_secret_token_xyz';
  const callerAToken = generateRawToken();
  const callerBToken = generateRawToken();

  const tokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'caller-alpha',
          token_hash: hashToken(callerAToken),
          requests_per_minute: 100,
          render_budget_per_day: 25,
          allowed_modes: ['static', 'render', 'auto'],
          max_bytes: 5 * 1024 * 1024,
        },
        {
          caller_name: 'caller-beta',
          token_hash: hashToken(callerBToken),
          requests_per_minute: 50,
          render_budget_per_day: 10,
          allowed_modes: ['static'],
          max_bytes: 1024 * 1024,
        },
      ];
    },
  };

  function makeConfig(metricsToken: string | null): AppConfig {
    return {
      port: 0,
      host: '127.0.0.1',
      logLevel: 'silent',
      databaseUrl: `postgres://fetch_user:${secretDbPassword}@postgres:5432/fetch_service`,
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
      metricsToken,
    };
  }

  beforeAll(async () => {
    tempShotsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fetch-metrics-usage-'));
    fixtureServer = http.createServer((req, res) => {
      if (req.url === '/robots.txt') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('User-agent: *\nAllow: /\n');
        return;
      }
      if (req.url === '/ok-page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>Metrics Fixture</title></head>' +
            '<body><p>Sufficient static body content for metrics and usage isolation testing.</p></body></html>',
        );
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
    fixturePort = (fixtureServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    await fs.rm(tempShotsDir, { recursive: true, force: true });
  });

  function makeApp(metricsToken: string | null) {
    const dnsLookup = async (hostname: string) => {
      if (hostname === 'fixture.example') {
        return [{ address: '93.184.216.34', family: 4 as const }];
      }
      return [{ address: '127.0.0.1', family: 4 as const }];
    };
    return buildServer({
      config: makeConfig(metricsToken),
      pool: null,
      tokenStore,
      healthCheck: async () => true,
      testHooks: {
        dnsLookup,
        createDispatcher: () =>
          new Agent({
            connect: (_opts, cb) => {
              const socket = net.connect(fixturePort, '127.0.0.1', () => cb(null, socket));
              socket.once('error', (err) => cb(err, null));
              return socket;
            },
          }),
      },
      browserTestHooks: {
        dnsLookup,
        connectOverride: () => ({ host: '127.0.0.1', port: fixturePort }),
      },
    });
  }

  it('requires Bearer METRICS_TOKEN on GET /metrics and fails closed when unset', async () => {
    const appNoToken = await makeApp(null);
    const appWithToken = await makeApp(secretMetricsToken);

    try {
      const resDisabled = await appNoToken.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: `Bearer ${secretMetricsToken}` },
      });
      expect(resDisabled.statusCode).toBe(401);

      const resMissing = await appWithToken.inject({ method: 'GET', url: '/metrics' });
      expect(resMissing.statusCode).toBe(401);

      const resWrong = await appWithToken.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: 'Bearer wrong-token' },
      });
      expect(resWrong.statusCode).toBe(401);

      const resCallerToken = await appWithToken.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: `Bearer ${callerAToken}` },
      });
      expect(resCallerToken.statusCode).toBe(401);

      const resValid = await appWithToken.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: `Bearer ${secretMetricsToken}` },
      });
      expect(resValid.statusCode).toBe(200);
      expect(resValid.headers['content-type']).toContain('text/plain');
    } finally {
      await appNoToken.close();
      await appWithToken.close();
    }
  });

  it('exposes bounded Prometheus metrics without leaking hostnames, URLs, callers, tokens, or DATABASE_URL', async () => {
    const app = await makeApp(secretMetricsToken);

    try {
      const okRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${callerAToken}` },
        payload: { url: 'http://fixture.example/ok-page', mode: 'static' },
      });
      expect(okRes.statusCode).toBe(200);

      const ssrfRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${callerAToken}` },
        payload: { url: 'http://169.254.169.254/latest/meta-data/', mode: 'static' },
      });
      expect(ssrfRes.statusCode).toBe(400);
      expect(ssrfRes.json().error).toBe('blocked_address');

      const denyRes = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${callerBToken}` },
        payload: { url: 'https://linkedin.com/in/example', mode: 'static' },
      });
      expect(denyRes.statusCode).toBe(403);

      const metricsRes = await app.inject({
        method: 'GET',
        url: '/metrics',
        headers: { authorization: `Bearer ${secretMetricsToken}` },
      });
      expect(metricsRes.statusCode).toBe(200);

      const body = metricsRes.body;
      expect(body).toContain('fetch_requests_total{mode_used="static",outcome="ok",error_code="none"} 1');
      expect(body).toContain(
        'fetch_requests_total{mode_used="static",outcome="error",error_code="blocked_address"} 1',
      );
      expect(body).toContain(
        'fetch_requests_total{mode_used="static",outcome="error",error_code="robots_disallowed"} 1',
      );
      expect(body).toContain('fetch_ssrf_blocked_total{layer="layer1"} 1');
      expect(body).toContain('fetch_robots_disallowed_total 1');
      expect(body).toContain('fetch_rate_limited_total ');
      expect(body).toContain('fetch_pool_busy_total ');
      expect(body).toContain('fetch_duration_ms_bucket{mode="static",le="+Inf"} ');
      expect(body).toContain('fetch_browser_active ');
      expect(body).toContain('fetch_browser_queued ');
      expect(body).toContain('fetch_browser_recycles_total ');
      expect(body).toContain('fetch_process_rss_bytes ');

      // Fixed label allowlists only
      for (const match of body.matchAll(/error_code="([^"]+)"/g)) {
        expect(ALLOWED_METRIC_ERROR_CODES).toContain(match[1]);
      }
      for (const match of body.matchAll(/layer="([^"]+)"/g)) {
        expect(ALLOWED_SSRF_LAYERS).toContain(match[1]);
      }

      // Zero sensitive/high-cardinality leaks anywhere in /metrics
      for (const forbidden of [
        'fixture.example',
        '/ok-page',
        '169.254.169.254',
        'linkedin.com',
        'caller-alpha',
        'caller-beta',
        callerAToken,
        callerBToken,
        secretMetricsToken,
        secretDbPassword,
        'postgres://',
        'fetch_user',
      ]) {
        expect(body).not.toContain(forbidden);
      }
    } finally {
      await app.close();
    }
  });

  it('enforces auth and two-token caller isolation on GET /v1/usage', async () => {
    const app = await makeApp(secretMetricsToken);

    try {
      const noAuth = await app.inject({ method: 'GET', url: '/v1/usage' });
      expect(noAuth.statusCode).toBe(401);

      const metricsTokOnUsage = await app.inject({
        method: 'GET',
        url: '/v1/usage',
        headers: { authorization: `Bearer ${secretMetricsToken}` },
      });
      expect(metricsTokOnUsage.statusCode).toBe(401);

      // Caller A performs 2 ok static fetches
      for (let i = 0; i < 2; i += 1) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/fetch',
          headers: { authorization: `Bearer ${callerAToken}` },
          payload: { url: 'http://fixture.example/ok-page', mode: 'static' },
        });
        expect(res.statusCode).toBe(200);
      }

      // Caller B performs 1 blocked SSRF static fetch
      const blockedB = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${callerBToken}` },
        payload: { url: 'http://127.0.0.1/secret', mode: 'static' },
      });
      expect(blockedB.statusCode).toBe(400);
      expect(blockedB.json().error).toBe('blocked_address');

      const usageA = await app.inject({
        method: 'GET',
        url: '/v1/usage',
        headers: { authorization: `Bearer ${callerAToken}` },
      });
      expect(usageA.statusCode).toBe(200);
      const bodyA = usageA.json();
      expect(bodyA.caller_name).toBe('caller-alpha');
      expect(bodyA.limits).toEqual({
        requests_per_minute: 100,
        render_budget_per_day: 25,
        allowed_modes: ['static', 'render', 'auto'],
        max_bytes: 5 * 1024 * 1024,
      });
      expect(bodyA.current).toEqual({ requests_this_minute: 2, renders_today_utc: 0 });
      expect(bodyA.totals.total_requests).toBe(2);
      expect(bodyA.totals.ok_requests).toBe(2);
      expect(bodyA.totals.error_requests).toBe(0);
      expect(bodyA.totals.total_bytes).toBeGreaterThan(0);

      const usageB = await app.inject({
        method: 'GET',
        url: '/v1/usage',
        headers: { authorization: `Bearer ${callerBToken}` },
      });
      expect(usageB.statusCode).toBe(200);
      const bodyB = usageB.json();
      expect(bodyB.caller_name).toBe('caller-beta');
      expect(bodyB.limits).toEqual({
        requests_per_minute: 50,
        render_budget_per_day: 10,
        allowed_modes: ['static'],
        max_bytes: 1024 * 1024,
      });
      expect(bodyB.current).toEqual({ requests_this_minute: 1, renders_today_utc: 0 });
      expect(bodyB.totals).toEqual({
        total_requests: 1,
        ok_requests: 0,
        error_requests: 1,
        total_bytes: 0,
      });
    } finally {
      await app.close();
    }
  });

  it('queries caller-scoped Postgres counters in createPgUsageLimiter.getCurrentUsage', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const mockPool = {
      async query(sql: string, params: unknown[] = []) {
        queries.push({ sql, params });
        if (sql.includes('caller_rate_windows')) {
          return { rows: [{ request_count: 7 }] };
        }
        return { rows: [{ render_count: 3 }] };
      },
    } as unknown as Pool;

    const limiter = createPgUsageLimiter(mockPool);
    const usage = await limiter.getCurrentUsage('caller-alpha');
    expect(usage).toEqual({ requests_this_minute: 7, renders_today_utc: 3 });
    expect(queries.length).toBe(2);
    expect(queries[0]!.params[0]).toBe('caller-alpha');
    expect(queries[1]!.params[0]).toBe('caller-alpha');
  });

  it('refuses to start server process when METRICS_TOKEN is missing or empty', async () => {
    const execFileAsync = promisify(execFile);
    for (const badMetricsToken of [undefined, '', '   ']) {
      const env: Record<string, string | undefined> = {
        ...process.env,
        DATABASE_URL: `postgres://fetch_user:${secretDbPassword}@127.0.0.1:1/fetch_service`,
      };
      if (badMetricsToken === undefined) {
        delete env['METRICS_TOKEN'];
      } else {
        env['METRICS_TOKEN'] = badMetricsToken;
      }

      let exitCode = 0;
      let combined = '';
      try {
        await execFileAsync(
          process.execPath,
          ['--import', 'tsx', path.resolve('src/server.ts')],
          { env, timeout: 10_000 },
        );
      } catch (err) {
        const execErr = err as { code?: number; stdout?: string; stderr?: string };
        exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
        combined = `${execErr.stdout ?? ''}\n${execErr.stderr ?? ''}`;
      }

      expect(exitCode).not.toBe(0);
      expect(combined).toContain('METRICS_TOKEN environment variable is required');
      expect(combined).not.toContain(secretDbPassword);
    }
  });
});
