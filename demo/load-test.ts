import fs from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { Agent } from 'undici';
import { withDefaults, type AppConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

function percentile(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return sortedAsc[idx]!;
}

async function main(): Promise<void> {
  const tempShotsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fetch-load-test-'));
  const slowReleases: Array<() => void> = [];

  const fixtureServer = http.createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('User-agent: *\nAllow: /\n');
      return;
    }
    if (req.url === '/static-page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><head><title>Static Load Fixture</title></head>' +
          '<body><h1>Pricing</h1><p>Starter Plan $49/mo with instant provisioning and static HTML content.</p></body></html>',
      );
      return;
    }
    if (req.url === '/render-page') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><head><title>Render Load Fixture</title></head><body>' +
          '<div id="app"></div>' +
          '<script>document.getElementById("app").innerHTML = "<h1>Rendered Plan</h1><p>Enterprise $299/mo rendered dynamically.</p>";</script>' +
          '</body></html>',
      );
      return;
    }
    if (req.url?.startsWith('/slow-render')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.end('<html><head><title>Slow Page</title></head><body><p>Done waiting.</p></body></html>');
        }
      }, 600);
      slowReleases.push(() => {
        clearTimeout(timer);
        if (!res.writableEnded) {
          res.end('<html><head><title>Slow Page</title></head><body><p>Released.</p></body></html>');
        }
      });
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
  const fixturePort = (fixtureServer.address() as AddressInfo).port;

  const callerToken = generateRawToken();
  const metricsToken = generateRawToken();
  const tokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'load-test-caller',
          token_hash: hashToken(callerToken),
          requests_per_minute: 500,
          render_budget_per_day: 500,
          allowed_modes: ['static', 'render', 'auto'],
          max_bytes: 5 * 1024 * 1024,
        },
      ];
    },
  };

  const config: AppConfig = withDefaults({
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
    metricsToken,
  });

  const dnsLookup = async (hostname: string) => {
    if (hostname === 'fixture.example') {
      return [{ address: '93.184.216.34', family: 4 as const }];
    }
    return [{ address: '127.0.0.1', family: 4 as const }];
  };

  const app = await buildServer({
    config,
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

  try {
    const staticCount = 20;
    const staticLatencies: number[] = [];
    let staticOk = 0;

    console.log(`=== 1. Static load (${staticCount} requests against offline fixture) ===`);
    for (let i = 0; i < staticCount; i += 1) {
      const start = performance.now();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${callerToken}` },
        payload: { url: 'http://fixture.example/static-page', mode: 'static' },
      });
      const elapsed = performance.now() - start;
      staticLatencies.push(elapsed);
      if (res.statusCode === 200) staticOk += 1;
    }

    const staticSorted = [...staticLatencies].sort((a, b) => a - b);
    const staticP50 = percentile(staticSorted, 50);
    const staticP95 = percentile(staticSorted, 95);
    console.log(
      `Static: ${staticOk}/${staticCount} ok | p50=${staticP50.toFixed(1)}ms (target < 1500ms: ${staticP50 < 1500 ? 'PASS' : 'MISS'}) | p95=${staticP95.toFixed(1)}ms (target < 4000ms: ${staticP95 < 4000 ? 'PASS' : 'MISS'})\n`,
    );

    const renderCount = 10;
    const renderLatencies: number[] = [];
    let renderOk = 0;

    console.log(`=== 2. Render load (${renderCount} requests against offline fixture) ===`);
    for (let i = 0; i < renderCount; i += 1) {
      const start = performance.now();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/fetch',
        headers: { authorization: `Bearer ${callerToken}` },
        payload: { url: 'http://fixture.example/render-page', mode: 'render' },
      });
      const elapsed = performance.now() - start;
      renderLatencies.push(elapsed);
      if (res.statusCode === 200) renderOk += 1;
    }

    const renderSorted = [...renderLatencies].sort((a, b) => a - b);
    const renderP50 = percentile(renderSorted, 50);
    const renderP95 = percentile(renderSorted, 95);
    console.log(
      `Render: ${renderOk}/${renderCount} ok | p50=${renderP50.toFixed(1)}ms | p95=${renderP95.toFixed(1)}ms (target < 15000ms: ${renderP95 < 15000 ? 'PASS' : 'MISS'})\n`,
    );

    console.log('=== 3. Browser pool saturation test (16 concurrent renders; max 2 + queue 10 = 12) ===');
    const burst = await Promise.all(
      Array.from({ length: 16 }, (_, idx) =>
        app.inject({
          method: 'POST',
          url: '/v1/fetch',
          headers: { authorization: `Bearer ${callerToken}` },
          payload: { url: `http://fixture.example/slow-render?i=${idx}`, mode: 'render' },
        }),
      ),
    );
    const busyResponses = burst.filter((r) => r.statusCode === 429);
    const okBurst = burst.filter((r) => r.statusCode === 200);
    console.log(`Burst results: 200_ok=${okBurst.length}, 429_pool_busy=${busyResponses.length}`);
    if (busyResponses.length > 0) {
      console.log(
        `Sample 429 response: retry-after=${busyResponses[0]!.headers['retry-after']} body=${busyResponses[0]!.body}\n`,
      );
    }

    console.log('=== 4. GET /v1/usage & GET /metrics ===');
    const usageRes = await app.inject({
      method: 'GET',
      url: '/v1/usage',
      headers: { authorization: `Bearer ${callerToken}` },
    });
    console.log(`GET /v1/usage -> ${usageRes.statusCode} ${usageRes.body}`);

    const metricsUnauth = await app.inject({ method: 'GET', url: '/metrics' });
    const metricsAuth = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { authorization: `Bearer ${metricsToken}` },
    });
    console.log(`GET /metrics (no auth) -> ${metricsUnauth.statusCode}`);
    console.log(`GET /metrics (with token) -> ${metricsAuth.statusCode}`);
    console.log(metricsAuth.body);
  } finally {
    for (const release of slowReleases) release();
    await app.close();
    await new Promise<void>((resolve) => fixtureServer.close(() => resolve()));
    await fs.rm(tempShotsDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('load-test failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
