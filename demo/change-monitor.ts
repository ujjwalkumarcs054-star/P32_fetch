import fs from 'node:fs/promises';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Agent } from 'undici';
import { withDefaults, type AppConfig } from '../src/config.js';
import { DomainRateLimiter } from '../src/fetch/rate-limit.js';
import { RobotsChecker } from '../src/fetch/robots.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

/**
 * Section 2.7 consumer demo (`demo/change-monitor.ts`):
 * 1. Fetches a local fixture page twice (changing price + "updated X minutes ago" noise line),
 *    shows noise filtered, the real change diffed, and the WebP screenshot saved.
 * 2. Fetches a JS-only page in static vs render mode, showing static vs rendered text.
 */
async function main(): Promise<void> {
  const tempShotsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fetch-demo-shots-'));
  let pricingVisit = 0;

  const fixtureServer = http.createServer((req, res) => {
    if (req.url === '/robots.txt') {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('User-agent: *\nAllow: /\n');
      return;
    }
    if (req.url === '/pricing') {
      pricingVisit += 1;
      const price = pricingVisit === 1 ? '$19/mo' : '$29/mo';
      const minsAgo = pricingVisit === 1 ? '3 minutes ago' : '8 minutes ago';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        `<html><head><title>Acme Pricing</title></head><body>` +
          `<h1>Acme Plans</h1>` +
          `<p>Pro Tier: ${price}</p>` +
          `<p>Updated ${minsAgo}</p>` +
          `<p>Includes 10 seats</p>` +
          `</body></html>`,
      );
      return;
    }
    if (req.url === '/js-only') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><head><title>JS Pricing</title></head><body><div id="root"></div>' +
          '<script>document.getElementById("root").textContent = "Enterprise Plan $199/mo";</script>' +
          '</body></html>',
      );
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
  const fixturePort = (fixtureServer.address() as AddressInfo).port;

  const demoToken = generateRawToken();
  const tokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'change-monitor',
          token_hash: hashToken(demoToken),
          requests_per_minute: 60,
          render_budget_per_day: 100,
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
    domainMinIntervalMs: 50, // Fast local demo interval (real default is 2000ms)
    robotsCacheTtlMs: 86_400_000,
    metricsToken: null,
  });

  const dnsLookup = async (hostname: string) => {
    if (hostname === 'fixture.example') {
      return [{ address: '93.184.216.34', family: 4 as const }];
    }
    return [{ address: '127.0.0.1', family: 4 as const }];
  };

  const staticHooks = {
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

  const app = await buildServer({
    config,
    pool: null,
    tokenStore,
    healthCheck: async () => true,
    testHooks: staticHooks,
    browserTestHooks: {
      dnsLookup,
      connectOverride: () => ({ host: '127.0.0.1', port: fixturePort }),
    },
    robotsChecker: new RobotsChecker({
      userAgent: config.userAgent,
      testHooks: staticHooks,
    }),
    rateLimiter: new DomainRateLimiter({ minIntervalMs: 50, maxSleepMs: 2000 }),
  });

  try {
    console.log('=== 1. Fetch pricing page twice (with snapshot_key + WebP screenshot) ===');
    const first = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${demoToken}` },
      payload: {
        url: 'http://fixture.example/pricing',
        mode: 'render',
        screenshot: 'viewport',
        snapshot_key: 'monitor:acme-pricing',
      },
    });
    const firstJson = first.json();
    console.log(
      `Fetch #1 -> status=${first.statusCode} snapshot_id=${firstJson.snapshot_id} screenshot=${JSON.stringify(firstJson.screenshot)} robots=${JSON.stringify(firstJson.robots)}`,
    );

    const second = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${demoToken}` },
      payload: {
        url: 'http://fixture.example/pricing',
        mode: 'render',
        screenshot: 'viewport',
        snapshot_key: 'monitor:acme-pricing',
      },
    });
    const secondJson = second.json();
    console.log(
      `Fetch #2 -> status=${second.statusCode} snapshot_id=${secondJson.snapshot_id} screenshot=${JSON.stringify(secondJson.screenshot)}`,
    );

    const diffRes = await app.inject({
      method: 'POST',
      url: '/v1/diff',
      headers: { authorization: `Bearer ${demoToken}` },
      payload: {
        a: firstJson.snapshot_id,
        b: 'latest:monitor:acme-pricing',
      },
    });
    console.log('=== 2. LCS Diff (noise filtered) ===');
    console.log(`POST /v1/diff -> ${diffRes.statusCode} ${JSON.stringify(diffRes.json())}`);

    const shotRes = await app.inject({
      method: 'GET',
      url: secondJson.screenshot.url,
      headers: { authorization: `Bearer ${demoToken}` },
    });
    console.log(
      `GET ${secondJson.screenshot.url} -> ${shotRes.statusCode} content-type=${shotRes.headers['content-type']} bytes=${shotRes.rawPayload.length}`,
    );

    console.log('=== 3. Static vs Render mode on JS-only page ===');
    const staticJs = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${demoToken}` },
      payload: { url: 'http://fixture.example/js-only', mode: 'static' },
    });
    const renderJs = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${demoToken}` },
      payload: { url: 'http://fixture.example/js-only', mode: 'render' },
    });
    console.log(`static -> text=${JSON.stringify(staticJs.json().text)}`);
    console.log(`render -> text=${JSON.stringify(renderJs.json().text)}`);
  } finally {
    await app.close();
    await new Promise<void>((resolve, reject) =>
      fixtureServer.close((err) => (err ? reject(err) : resolve())),
    );
    await fs.rm(tempShotsDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Change monitor demo failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
