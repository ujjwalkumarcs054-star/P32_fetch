import { execFileSync } from 'node:child_process';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { withDefaults, type AppConfig } from '../src/config.js';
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
      'demo-local',
      '--modes',
      'static',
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

  console.log('=== 2. Check /healthz on Docker Compose app ===');
  const healthRes = await fetch(`${COMPOSE_BASE}/healthz`);
  console.log(`GET /healthz -> ${healthRes.status} ${await healthRes.text()}\n`);

  console.log('=== 3. Verify unauthenticated request is rejected (401) ===');
  const unauthRes = await fetch(`${COMPOSE_BASE}/v1/fetch`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/', mode: 'static' }),
  });
  console.log(`POST /v1/fetch (no auth) -> ${unauthRes.status} ${await unauthRes.text()}\n`);

  console.log('=== 4. Blocked SSRF attempts on live Docker Compose app ===');
  const hostileUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://127.0.0.1:3000/healthz',
    'file:///etc/passwd',
    'http://2130706433/',
  ];
  for (const url of hostileUrls) {
    const res = await fetch(`${COMPOSE_BASE}/v1/fetch`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${rawToken}`,
      },
      body: JSON.stringify({ url, mode: 'static' }),
    });
    console.log(`POST /v1/fetch (${url}) -> ${res.status} ${await res.text()}`);
  }
  console.log('');

  console.log('=== 5. Static fetch against local offline fixture server ===');
  const fixtureServer = http.createServer((req, res) => {
    if (req.url === '/pricing') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><head><title>Fixture Pricing</title><meta name="description" content="Local fixture"></head>' +
          '<body><h1>Plans</h1><p>Starter $19/mo</p><a href="/docs">Docs</a></body></html>',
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
          allowed_modes: ['static'],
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
    shotsDir: '/tmp/phase1-unused',
    shotsMaxBytes: 5 * 1024 * 1024 * 1024,
    domainMinIntervalMs: 50,
    robotsCacheTtlMs: 86_400_000,
    metricsToken: null,
  });

  const app = await buildServer({
    config: demoConfig,
    pool: null,
    tokenStore: localTokenStore,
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
          connect: (_opts, cb) => {
            const socket = net.connect(fixturePort, '127.0.0.1', () => cb(null, socket));
            socket.once('error', (err) => cb(err, null));
            return socket;
          },
        }),
    },
  });

  try {
    const okRes = await app.inject({
      method: 'POST',
      url: '/v1/fetch',
      headers: { authorization: `Bearer ${localToken}` },
      payload: {
        url: 'http://fixture.example/pricing',
        mode: 'static',
        include: ['text', 'links', 'meta'],
      },
    });
    console.log(`POST /v1/fetch (http://fixture.example/pricing -> local fixture :${fixturePort}) -> ${okRes.statusCode}`);
    console.log(JSON.stringify(okRes.json(), null, 2));
  } finally {
    await app.close();
    await new Promise<void>((resolve, reject) =>
      fixtureServer.close((err) => (err ? reject(err) : resolve())),
    );
  }
}

main().catch((err) => {
  console.error('Demo failed:', sanitizeErrorMessage(err));
  process.exit(1);
});
