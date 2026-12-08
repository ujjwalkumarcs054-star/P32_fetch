import { execFileSync } from 'node:child_process';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { withDefaults, type AppConfig } from '../src/config.js';
import type { BlockedProxyEvent } from '../src/fetch/proxy.js';
import { buildServer } from '../src/server.js';
import { generateRawToken, hashToken, type TokenStore } from '../src/shared/auth.js';
import { sanitizeErrorMessage } from '../src/shared/sanitize.js';

const COMPOSE_BASE = 'http://127.0.0.1:3000';

async function main(): Promise<void> {
  console.log('=== 1. Create caller token inside Docker Compose app ===');
  const cliOut = execFileSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'app',
      'node',
      'dist/scripts/create-token.js',
      '--caller',
      'demo-phase2',
      '--modes',
      'static,render,auto',
      '--rotate',
    ],
    { encoding: 'utf8' },
  );

  const lines = cliOut.trim().split(/\r?\n/);
  const rawToken = lines[lines.length - 1]?.trim() ?? '';
  if (!rawToken.startsWith('nkf_')) {
    throw new Error('Unexpected create-token CLI output');
  }
  const maskedToken = `${rawToken.slice(0, 8)}...${rawToken.slice(-4)}`;
  console.log(lines.slice(0, -1).join('\n'));
  console.log(`[masked token for demo log]: ${maskedToken}\n`);

  console.log('=== 2. Check /healthz and browser SSRF block on live Docker Compose app ===');
  const healthRes = await fetch(`${COMPOSE_BASE}/healthz`);
  console.log(`GET /healthz -> ${healthRes.status} ${await healthRes.text()}`);

  for (const hostileUrl of ['http://169.254.169.254/latest/meta-data/', 'file:///etc/passwd']) {
    const blockedRes = await fetch(`${COMPOSE_BASE}/v1/fetch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rawToken}`,
      },
      body: JSON.stringify({ url: hostileUrl, mode: 'render' }),
    });
    console.log(`POST /v1/fetch (render, ${hostileUrl}) -> ${blockedRes.status} ${await blockedRes.text()}`);
  }
  console.log('');

  console.log('=== 3. Offline local fixture demo: JS render, auto fallback, and iframe SSRF block ===');
  const fixtureServer = http.createServer((req, res) => {
    if (req.url === '/js-only') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><head><title>Dynamic Demo</title></head><body><div id="root"></div>' +
          '<script>document.getElementById("root").textContent = "Rendered Plan $199";</script></body></html>',
      );
      return;
    }
    if (req.url === '/iframe-ssrf') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><head><title>Iframe Demo</title></head><body><p>Host page</p>' +
          '<iframe src="http://169.254.169.254/latest/meta-data/"></iframe>' +
          '<iframe src="http://127.0.0.1/secret"></iframe>' +
          '</body></html>',
      );
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise<void>((resolve) => fixtureServer.listen(0, '127.0.0.1', () => resolve()));
  const fixturePort = (fixtureServer.address() as AddressInfo).port;

  const localToken = generateRawToken();
  const localTokenStore: TokenStore = {
    async listActiveTokens() {
      return [
        {
          caller_name: 'demo-local-fixture',
          token_hash: hashToken(localToken),
          requests_per_minute: 60,
          render_budget_per_day: 100,
          allowed_modes: ['static', 'render', 'auto'],
          max_bytes: 5 * 1024 * 1024,
        },
      ];
    },
  };

  const demoConfig: AppConfig = withDefaults({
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
    shotsDir: '/tmp/phase2-unused',
    shotsMaxBytes: 5 * 1024 * 1024 * 1024,
    domainMinIntervalMs: 50,
    robotsCacheTtlMs: 86_400_000,
    metricsToken: null,
  });

  const proxyBlocks: BlockedProxyEvent[] = [];
  const dnsLookup = async (hostname: string) => {
    if (hostname === 'fixture.example') {
      return [{ address: '93.184.216.34', family: 4 as const }];
    }
    return [{ address: '127.0.0.1', family: 4 as const }];
  };

  const app = await buildServer({
    config: demoConfig,
    pool: null,
    tokenStore: localTokenStore,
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
      onBlocked: (ev) => proxyBlocks.push(ev),
    },
  });

  try {
    const staticRes = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${localToken}` },
      payload: { url: 'http://fixture.example/js-only', mode: 'static' },
    });
    console.log(
      `static on /js-only -> status=${staticRes.statusCode} mode_used=${staticRes.json().mode_used} text=${JSON.stringify(staticRes.json().text)}`,
    );

    const autoRes = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${localToken}` },
      payload: { url: 'http://fixture.example/js-only', mode: 'auto' },
    });
    console.log(
      `auto on /js-only   -> ${autoRenderSummary(autoRes.statusCode, autoRes.json())}`,
    );

    const iframeRes = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${localToken}` },
      payload: { url: 'http://fixture.example/iframe-ssrf', mode: 'render' },
    });
    console.log(
      `render /iframe-ssrf -> status=${iframeRes.statusCode} proxy_blocks=${JSON.stringify(proxyBlocks.map((b) => ({ url: b.url, code: b.code })))}`,
    );
  } finally {
    await app.close();
    await new Promise<void>((resolve, reject) =>
      fixtureServer.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

function autoRenderSummary(status: number, json: Record<string, unknown>): string {
  return `status=${status} mode_used=${String(json['mode_used'])} text=${JSON.stringify(json['text'])}`;
}

main().catch((err) => {
  console.error('Phase 2 demo failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
