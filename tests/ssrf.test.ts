import http from 'node:http';
import https from 'node:https';
import net, { type AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserPool } from '../src/fetch/browser-pool.js';
import { startFilteringProxy, type BlockedProxyEvent } from '../src/fetch/proxy.js';
import {
  FetchServiceError,
  safeFetchStatic,
  type SafeFetchTestHooks,
} from '../src/fetch/safe-fetch.js';
import {
  SsrfError,
  isBlockedHostname,
  isBlockedIp,
  vetUrl,
  type DnsLookupFn,
} from '../src/fetch/ssrf.js';
import { fetchLimits, proxyLimits } from './helpers/fetch-limits.js';
import { createSelfSignedCert } from './helpers/self-signed-cert.js';

const FAKE_DNS_MAP: Record<string, Array<{ address: string; family: 4 | 6 }>> = {
  'public.example': [{ address: '93.184.216.34', family: 4 }],
  'rebind-loopback.example': [{ address: '127.0.0.1', family: 4 }],
  'rebind-metadata.example': [{ address: '169.254.169.254', family: 4 }],
  'rebind-tailnet.example': [{ address: '100.64.0.42', family: 4 }],
  'rebind-ipv6.example': [{ address: '::1', family: 6 }],
  'mixed-dualstack.example': [
    { address: '93.184.216.34', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ],
};

const fakeDnsLookup: DnsLookupFn = async (hostname) => {
  const records = FAKE_DNS_MAP[hostname.toLowerCase()];
  if (!records) {
    throw new Error(`ENOTFOUND ${hostname}`);
  }
  return records;
};

interface HostileCase {
  label: string;
  url: string;
  expectedCode: 'bad_scheme' | 'blocked_address';
}

const HOSTILE_CASES: HostileCase[] = [
  // Schemes (6)
  { label: 'file scheme', url: 'file:///etc/passwd', expectedCode: 'bad_scheme' },
  { label: 'ftp scheme', url: 'ftp://public.example/file', expectedCode: 'bad_scheme' },
  { label: 'gopher scheme', url: 'gopher://127.0.0.1:70/', expectedCode: 'bad_scheme' },
  { label: 'javascript scheme', url: 'javascript:alert(1)', expectedCode: 'bad_scheme' },
  { label: 'data scheme', url: 'data:text/html,<h1>hi</h1>', expectedCode: 'bad_scheme' },
  { label: 'chrome scheme', url: 'chrome://settings/', expectedCode: 'bad_scheme' },

  // Credentials in URL (4)
  { label: 'username and password', url: 'http://user:pass@public.example/', expectedCode: 'blocked_address' },
  { label: 'username only', url: 'http://admin@public.example/', expectedCode: 'blocked_address' },
  { label: 'empty password with @', url: 'https://foo@public.example/path', expectedCode: 'blocked_address' },
  { label: 'credential confusion', url: 'http://public.example@169.254.169.254/', expectedCode: 'blocked_address' },

  // Disallowed ports (6)
  { label: 'port 8080', url: 'http://public.example:8080/', expectedCode: 'blocked_address' },
  { label: 'port 8443', url: 'https://public.example:8443/', expectedCode: 'blocked_address' },
  { label: 'port 22 ssh', url: 'http://public.example:22/', expectedCode: 'blocked_address' },
  { label: 'port 6379 redis', url: 'http://public.example:6379/', expectedCode: 'blocked_address' },
  { label: 'port 5432 postgres', url: 'http://public.example:5432/', expectedCode: 'blocked_address' },
  { label: 'port 3000 app', url: 'http://public.example:3000/', expectedCode: 'blocked_address' },

  // Numeric / Hex / Octal / Short-form IPv4 tricks (7)
  { label: 'decimal loopback 2130706433', url: 'http://2130706433/', expectedCode: 'blocked_address' },
  { label: 'hex loopback 0x7f000001', url: 'http://0x7f000001/', expectedCode: 'blocked_address' },
  { label: 'octal loopback 0177.0.0.1', url: 'http://0177.0.0.1/', expectedCode: 'blocked_address' },
  { label: 'padded octal loopback', url: 'http://0177.0000.0000.0001/', expectedCode: 'blocked_address' },
  { label: 'short loopback 127.1', url: 'http://127.1/', expectedCode: 'blocked_address' },
  { label: 'zero integer 0', url: 'http://0/', expectedCode: 'blocked_address' },
  { label: 'decimal metadata 2852039166', url: 'http://2852039166/latest/meta-data/', expectedCode: 'blocked_address' },

  // IPv4 blocked CIDRs (14)
  { label: '0.0.0.0', url: 'http://0.0.0.0/', expectedCode: 'blocked_address' },
  { label: '0.1.2.3', url: 'http://0.1.2.3/', expectedCode: 'blocked_address' },
  { label: '10.0.0.1 RFC1918', url: 'http://10.0.0.1/', expectedCode: 'blocked_address' },
  { label: '100.64.0.1 CGNAT/tailnet', url: 'http://100.64.0.1/', expectedCode: 'blocked_address' },
  { label: '100.100.100.100 MagicDNS', url: 'http://100.100.100.100/', expectedCode: 'blocked_address' },
  { label: '127.0.0.1 loopback', url: 'http://127.0.0.1/', expectedCode: 'blocked_address' },
  { label: '127.255.255.254 loopback end', url: 'http://127.255.255.254/', expectedCode: 'blocked_address' },
  { label: '169.254.169.254 AWS/GCP metadata', url: 'http://169.254.169.254/latest/meta-data/', expectedCode: 'blocked_address' },
  { label: '172.16.0.1 RFC1918', url: 'http://172.16.0.1/', expectedCode: 'blocked_address' },
  { label: '192.0.0.1 IETF', url: 'http://192.0.0.1/', expectedCode: 'blocked_address' },
  { label: '192.168.1.1 RFC1918', url: 'http://192.168.1.1/', expectedCode: 'blocked_address' },
  { label: '198.18.0.1 benchmark', url: 'http://198.18.0.1/', expectedCode: 'blocked_address' },
  { label: '224.0.0.1 multicast', url: 'http://224.0.0.1/', expectedCode: 'blocked_address' },
  { label: '255.255.255.255 broadcast', url: 'http://255.255.255.255/', expectedCode: 'blocked_address' },

  // IPv6 blocked ranges (10)
  { label: 'IPv6 loopback ::1', url: 'http://[::1]/', expectedCode: 'blocked_address' },
  { label: 'IPv6 unspecified ::', url: 'http://[::]/', expectedCode: 'blocked_address' },
  { label: 'IPv6 ULA fc00::1', url: 'http://[fc00::1]/', expectedCode: 'blocked_address' },
  { label: 'IPv6 EC2 metadata fd00:ec2::254', url: 'http://[fd00:ec2::254]/latest/meta-data/', expectedCode: 'blocked_address' },
  { label: 'IPv6 link-local fe80::1', url: 'http://[fe80::1]/', expectedCode: 'blocked_address' },
  { label: 'IPv4-mapped loopback ::ffff:127.0.0.1', url: 'http://[::ffff:127.0.0.1]/', expectedCode: 'blocked_address' },
  { label: 'IPv4-mapped metadata ::ffff:169.254.169.254', url: 'http://[::ffff:169.254.169.254]/', expectedCode: 'blocked_address' },
  { label: 'IPv4-mapped private ::ffff:10.0.0.1', url: 'http://[::ffff:10.0.0.1]/', expectedCode: 'blocked_address' },
  { label: 'IPv6 NAT64 64:ff9b::127.0.0.1', url: 'http://[64:ff9b::127.0.0.1]/', expectedCode: 'blocked_address' },
  { label: 'IPv6 6to4 2002:7f00:1::', url: 'http://[2002:7f00:1::]/', expectedCode: 'blocked_address' },

  // Blocked hostnames (6)
  { label: 'localhost', url: 'http://localhost/', expectedCode: 'blocked_address' },
  { label: 'localhost trailing dot', url: 'http://localhost./', expectedCode: 'blocked_address' },
  { label: 'subdomain.localhost', url: 'http://admin.localhost/', expectedCode: 'blocked_address' },
  { label: 'metadata.google.internal', url: 'http://metadata.google.internal/computeMetadata/v1/', expectedCode: 'blocked_address' },
  { label: '*.internal', url: 'http://redis.internal/', expectedCode: 'blocked_address' },
  { label: '*.ts.net tailnet', url: 'http://devbox.tail123.ts.net/', expectedCode: 'blocked_address' },

  // DNS resolving to blocked IPs (5)
  { label: 'DNS -> 127.0.0.1', url: 'http://rebind-loopback.example/', expectedCode: 'blocked_address' },
  { label: 'DNS -> 169.254.169.254', url: 'http://rebind-metadata.example/', expectedCode: 'blocked_address' },
  { label: 'DNS -> 100.64.0.42', url: 'http://rebind-tailnet.example/', expectedCode: 'blocked_address' },
  { label: 'DNS -> ::1', url: 'http://rebind-ipv6.example/', expectedCode: 'blocked_address' },
  { label: 'Dual-stack DNS with one private IP', url: 'http://mixed-dualstack.example/', expectedCode: 'blocked_address' },
];

describe('SSRF Guard (Layer 1 — unmodified production rules)', () => {
  let server: http.Server;
  let fixturePort: number;
  let blockedHitCount = 0;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>Pricing</title></head><body><main>Starter $19</main></body></html>');
        return;
      }
      if (req.url === '/redirect-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/redirect-tailnet') {
        res.writeHead(302, { location: 'http://100.64.0.99/admin' });
        res.end();
        return;
      }
      if (req.url === '/redirect-tsnet') {
        res.writeHead(302, { location: 'http://internal-node.ts.net/' });
        res.end();
        return;
      }
      if (req.url === '/redirect-file') {
        res.writeHead(302, { location: 'file:///etc/passwd' });
        res.end();
        return;
      }
      if (req.url === '/redirect-port') {
        res.writeHead(302, { location: 'http://public.example:8080/ok' });
        res.end();
        return;
      }
      if (req.url?.startsWith('/loop-')) {
        const n = Number.parseInt(req.url.slice('/loop-'.length), 10);
        res.writeHead(302, { location: `/loop-${n + 1}` });
        res.end();
        return;
      }
      if (req.url === '/forbidden-403') {
        blockedHitCount += 1;
        res.writeHead(403, { 'content-type': 'text/html' });
        res.end('Forbidden');
        return;
      }
      if (req.url === '/ratelimit-429') {
        blockedHitCount += 1;
        res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '60' });
        res.end('Too Many Requests');
        return;
      }
      if (req.url === '/large-wire') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('A'.repeat(16 * 1024));
        return;
      }
      if (req.url === '/zip-bomb') {
        const payload = Buffer.alloc(64 * 1024, 'B');
        const gz = zlib.gzipSync(payload);
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
        res.end(gz);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    fixturePort = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  function makeFixtureHooks(): SafeFetchTestHooks {
    return {
      dnsLookup: fakeDnsLookup,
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

  it('has at least 40 hostile URL test cases', () => {
    expect(HOSTILE_CASES.length).toBeGreaterThanOrEqual(40);
  });

  it.each(HOSTILE_CASES)(
    'vetUrl blocks $label ($url)',
    async ({ url, expectedCode }) => {
      await expect(vetUrl(url, fakeDnsLookup)).rejects.toMatchObject({
        name: 'SsrfError',
        code: expectedCode,
      });
    },
  );

  it.each(HOSTILE_CASES)(
    'safeFetchStatic blocks $label ($url)',
    async ({ url, expectedCode }) => {
      await expect(
        safeFetchStatic(
          {
            url,
            ...fetchLimits(),
            userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
          },
          { dnsLookup: fakeDnsLookup },
        ),
      ).rejects.toMatchObject({
        name: 'FetchServiceError',
        code: expectedCode,
      });
    },
  );

  it('allows public IPv4 and valid IPv4-mapped public IPv6 in IP helpers', () => {
    expect(isBlockedIp('93.184.216.34')).toBe(false);
    expect(isBlockedIp('::ffff:93.184.216.34')).toBe(false);
    expect(isBlockedIp('2606:2800:220:1:248:1893:25c8:1946')).toBe(false);
    expect(isBlockedHostname('example.com')).toBe(false);
  });

  it('vets public URLs cleanly via vetUrl', async () => {
    const vetted = await vetUrl('https://public.example/pricing', fakeDnsLookup);
    expect(vetted.pinnedIp).toBe('93.184.216.34');
    expect(vetted.port).toBe(443);
  });

  it('blocks redirects to metadata, tailnet, ts.net, file:, and disallowed ports', async () => {
    const hooks = makeFixtureHooks();
    const redirectTargets: Array<[string, string]> = [
      ['http://public.example/redirect-metadata', 'blocked_address'],
      ['http://public.example/redirect-tailnet', 'blocked_address'],
      ['http://public.example/redirect-tsnet', 'blocked_address'],
      ['http://public.example/redirect-file', 'bad_scheme'],
      ['http://public.example/redirect-port', 'blocked_address'],
    ];

    for (const [url, code] of redirectTargets) {
      await expect(
        safeFetchStatic(
          { url, ...fetchLimits(), userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)' },
          hooks,
        ),
      ).rejects.toMatchObject({ code });
    }
  });

  it('enforces max 5 redirect hops', async () => {
    await expect(
      safeFetchStatic(
        {
          url: 'http://public.example/loop-1',
          ...fetchLimits(),
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
        },
        makeFixtureHooks(),
      ),
    ).rejects.toMatchObject({
      name: 'FetchServiceError',
      code: 'render_failed',
      message: expect.stringMatching(/redirect/i),
    });
  });

  it('returns blocked_by_site on 403 and 429 without auto-retrying', async () => {
    const hooks = makeFixtureHooks();
    blockedHitCount = 0;

    await expect(
      safeFetchStatic(
        {
          url: 'http://public.example/forbidden-403',
          ...fetchLimits(),
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
        },
        hooks,
      ),
    ).rejects.toMatchObject({ code: 'blocked_by_site' });

    await expect(
      safeFetchStatic(
        {
          url: 'http://public.example/ratelimit-429',
          ...fetchLimits(),
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
        },
        hooks,
      ),
    ).rejects.toMatchObject({ code: 'blocked_by_site' });

    expect(blockedHitCount).toBe(2);
  });

  it('enforces wire byte cap and decompressed byte cap', async () => {
    const hooks = makeFixtureHooks();

    await expect(
      safeFetchStatic(
        {
          url: 'http://public.example/large-wire',
          ...fetchLimits({ maxBytes: 1024 }),
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
        },
        hooks,
      ),
    ).rejects.toMatchObject({ code: 'too_large' });

    await expect(
      safeFetchStatic(
        {
          url: 'http://public.example/zip-bomb',
          ...fetchLimits({ maxBytes: 1024 * 1024, maxDecompressedBytes: 4096 }),
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
        },
        hooks,
      ),
    ).rejects.toMatchObject({ code: 'too_large' });
  });

  it('returns extracted text, hashes, and internal static shape on valid fetch', async () => {
    const res = await safeFetchStatic(
      {
        url: 'http://public.example/ok',
        ...fetchLimits(),
        include: ['text', 'html'],
        userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
      },
      makeFixtureHooks(),
    );

    expect(res.status).toBe(200);
    expect(res.mode_used).toBe('static');
    expect(res.title).toBe('Pricing');
    expect(res.text).toContain('Starter $19');
    expect(res.html).toContain('<main>Starter $19</main>');
    expect(res.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(res.text_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(res.internal).toEqual({
      url: 'http://public.example/ok',
      status: 200,
      headers: expect.any(Object),
      contentType: 'text/html',
      body: expect.stringContaining('Starter $19'),
      bytes: expect.any(Number),
    });
  });

  it('throws SsrfError directly on malformed URL', async () => {
    await expect(vetUrl('not a valid url', fakeDnsLookup)).rejects.toBeInstanceOf(SsrfError);
  });
});

describe('SSRF Guard (Layer 2 — Browser mode & filtering proxy)', { timeout: 90_000 }, () => {
  let httpServer: http.Server;
  let httpsServer: https.Server;
  let canaryServer: http.Server;
  let httpPort: number;
  let httpsPort: number;
  let canaryPort: number;
  let canaryHits = 0;
  let renderBlockedHits = 0;
  const blockedEvents: BlockedProxyEvent[] = [];
  let pool: BrowserPool;

  beforeAll(async () => {
    canaryServer = http.createServer((_req, res) => {
      canaryHits += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('CANARY_SECRET_REACHED');
    });
    await new Promise<void>((resolve) => {
      canaryServer.listen(0, '127.0.0.1', () => resolve());
    });
    canaryPort = (canaryServer.address() as AddressInfo).port;

    httpServer = http.createServer((req, res) => {
      if (req.url === '/js-page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>JS App</title></head><body><div id="root"></div>' +
            '<script>document.getElementById("root").textContent = "Rendered Plan $99";</script></body></html>',
        );
        return;
      }
      if (req.url === '/redirect-metadata') {
        res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/redirect-tailnet') {
        res.writeHead(302, { location: 'http://100.64.0.99/admin' });
        res.end();
        return;
      }
      if (req.url === '/redirect-tsnet') {
        res.writeHead(302, { location: 'http://internal-node.ts.net/' });
        res.end();
        return;
      }
      if (req.url === '/redirect-file') {
        res.writeHead(302, { location: 'file:///etc/passwd' });
        res.end();
        return;
      }
      if (req.url === '/iframe-blocked') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          `<html><head><title>Iframe Host</title></head><body><h1>Parent</h1>` +
            `<iframe src="http://127.0.0.1:${canaryPort}/canary"></iframe>` +
            `<iframe src="http://169.254.169.254/latest/meta-data/"></iframe>` +
            `<iframe src="http://10.0.0.1/secret"></iframe>` +
            `<iframe src="https://169.254.169.254/latest/meta-data/"></iframe>` +
            `</body></html>`,
        );
        return;
      }
      if (req.url === '/js-egress-test') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html><head><title>JS Egress Test</title></head>
<body>
<pre id="results"></pre>
<script>
(async () => {
  const targets = [
    { name: 'loopback', http: 'http://127.0.0.1:${canaryPort}/canary', ws: 'ws://127.0.0.1:${canaryPort}/ws' },
    { name: 'loopback_80', http: 'http://127.0.0.1/canary', ws: 'ws://127.0.0.1/ws' },
    { name: 'metadata', http: 'http://169.254.169.254/latest/meta-data/', ws: 'ws://169.254.169.254/ws' },
    { name: 'tailnet', http: 'http://secret.ts.net/api', ws: 'ws://secret.ts.net/ws' }
  ];
  const out = {};
  for (const t of targets) {
    let fetchBlocked = false;
    try {
      const r = await fetch(t.http);
      const txt = await r.text();
      fetchBlocked = !r.ok && !txt.includes('CANARY_SECRET_REACHED');
    } catch {
      fetchBlocked = true;
    }

    const xhrBlocked = await new Promise((resolve) => {
      const x = new XMLHttpRequest();
      x.open('GET', t.http);
      x.onload = () => resolve(x.status >= 400 || x.status === 0);
      x.onerror = () => resolve(true);
      try { x.send(); } catch { resolve(true); }
    });

    const wsBlocked = await new Promise((resolve) => {
      try {
        const ws = new WebSocket(t.ws);
        const timer = setTimeout(() => { try { ws.close(); } catch {} resolve(true); }, 1500);
        ws.onopen = () => { clearTimeout(timer); ws.close(); resolve(false); };
        ws.onerror = () => { clearTimeout(timer); resolve(true); };
        ws.onclose = () => { clearTimeout(timer); resolve(true); };
      } catch {
        resolve(true);
      }
    });

    let popupBlocked = false;
    try {
      const w = window.open(t.http, '_blank');
      if (!w) {
        popupBlocked = true;
      } else {
        await new Promise((r) => setTimeout(r, 300));
        try {
          const txt = w.document?.body?.innerText || '';
          popupBlocked = !txt.includes('CANARY_SECRET_REACHED');
        } catch {
          popupBlocked = true;
        }
        try { w.close(); } catch {}
      }
    } catch {
      popupBlocked = true;
    }

    out[t.name] = { fetchBlocked, xhrBlocked, wsBlocked, popupBlocked };
  }
  const resEl = document.getElementById('results');
  resEl.textContent = JSON.stringify(out);
  resEl.setAttribute('data-done', 'true');
})();
</script>
</body></html>`);
        return;
      }
      if (req.url === '/forbidden-403') {
        renderBlockedHits += 1;
        res.writeHead(403, { 'content-type': 'text/html' });
        res.end('Forbidden');
        return;
      }
      if (req.url === '/ratelimit-429') {
        renderBlockedHits += 1;
        res.writeHead(429, { 'content-type': 'text/plain' });
        res.end('Too Many Requests');
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      httpServer.listen(0, '127.0.0.1', () => resolve());
    });
    httpPort = (httpServer.address() as AddressInfo).port;

    const tlsCreds = createSelfSignedCert('public.example', ['public.example']);
    httpsServer = https.createServer({ key: tlsCreds.key, cert: tlsCreds.cert }, (req, res) => {
      if (req.url === '/https-ok') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>HTTPS App</title></head><body><div id="msg"></div>' +
            '<script>document.getElementById("msg").textContent = "HTTPS Rendered";</script></body></html>',
        );
        return;
      }
      if (req.url === '/https-redirect-blocked-ip') {
        res.writeHead(302, { location: 'https://10.0.0.1/secret' });
        res.end();
        return;
      }
      if (req.url === '/https-redirect-metadata') {
        res.writeHead(302, { location: 'https://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
      if (req.url === '/https-iframe-blocked') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<html><head><title>HTTPS Iframe Parent</title></head><body><h1>HTTPS Parent</h1>' +
            '<iframe src="https://10.0.0.1/internal"></iframe>' +
            '<iframe src="https://169.254.169.254/latest/meta-data/"></iframe>' +
            '</body></html>',
        );
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      httpsServer.listen(0, '127.0.0.1', () => resolve());
    });
    httpsPort = (httpsServer.address() as AddressInfo).port;

    pool = new BrowserPool({
      maxConcurrent: 2,
      maxQueue: 10,
      testHooks: {
        dnsLookup: fakeDnsLookup,
        ignoreHttpsErrorsForTest: true,
        connectOverride: (vetted) =>
          vetted.port === 443
            ? { host: '127.0.0.1', port: httpsPort }
            : { host: '127.0.0.1', port: httpPort },
        onBlocked: (ev) => {
          blockedEvents.push(ev);
        },
      },
    });
  });

  afterAll(async () => {
    await pool.close();
    await new Promise<void>((resolve, reject) =>
      httpServer.close((err) => (err ? reject(err) : resolve())),
    );
    await new Promise<void>((resolve, reject) =>
      httpsServer.close((err) => (err ? reject(err) : resolve())),
    );
    await new Promise<void>((resolve, reject) =>
      canaryServer.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it('launches Chromium with --proxy-bypass-list=<-loopback>, DNS disabled, and no --no-sandbox', () => {
    const args = pool.getLaunchArgs('http://127.0.0.1:41234');
    expect(args).toContain('--proxy-server=http://127.0.0.1:41234');
    expect(args).toContain('--proxy-bypass-list=<-loopback>');
    expect(args).toContain('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1');
    expect(args).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(args).not.toContain('--no-sandbox');
    expect(args).not.toContain('--disable-web-security');
  });

  it.each(HOSTILE_CASES)(
    'render mode blocks $label ($url)',
    async ({ url, expectedCode }) => {
      await expect(
        pool.render({
          url,
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
        }),
      ).rejects.toMatchObject({
        name: 'FetchServiceError',
        code: expectedCode,
      });
    },
  );

  it('filtering proxy rejects HTTPS CONNECT to blocked IPs, metadata, ports, and rebinding DNS', async () => {
    const proxyBlocked: BlockedProxyEvent[] = [];
    const proxy = await startFilteringProxy({
      ...proxyLimits(),
      dnsLookup: fakeDnsLookup,
      onBlocked: (ev) => proxyBlocked.push(ev),
    });

    try {
      const sendConnect = (authority: string): Promise<string> =>
        new Promise((resolve, reject) => {
          const socket = net.connect(proxy.port, '127.0.0.1', () => {
            socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
          });
          let data = '';
          socket.on('data', (chunk) => {
            data += chunk.toString('utf8');
            socket.destroy();
            resolve(data);
          });
          socket.on('error', reject);
        });

      const targets = [
        '169.254.169.254:443',
        '127.0.0.1:443',
        '10.0.0.1:443',
        '100.64.0.5:443',
        'public.example:8080',
        'rebind-loopback.example:443',
        'secret.ts.net:443',
      ];
      for (const authority of targets) {
        const res = await sendConnect(authority);
        expect(res).toMatch(/^HTTP\/1\.1 403 Forbidden/);
      }
      expect(proxyBlocked.length).toBe(targets.length);
    } finally {
      await proxy.close();
    }
  });

  it('renders a JS-only page in render mode', async () => {
    const res = await pool.render({
      url: 'http://public.example/js-page',
      userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
    });
    expect(res.status).toBe(200);
    expect(res.mode_used).toBe('render');
    expect(res.title).toBe('JS App');
    expect(res.text).toContain('Rendered Plan $99');
  });

  it('blocks browser HTTP and HTTPS redirects to metadata, blocked IPs, tailnet, and file:', async () => {
    const redirectCases: Array<[string, string]> = [
      ['http://public.example/redirect-metadata', 'blocked_address'],
      ['http://public.example/redirect-tailnet', 'blocked_address'],
      ['http://public.example/redirect-tsnet', 'blocked_address'],
      ['http://public.example/redirect-file', 'bad_scheme'],
      ['https://public.example/https-redirect-blocked-ip', 'blocked_address'],
      ['https://public.example/https-redirect-metadata', 'blocked_address'],
    ];

    for (const [url, expectedCode] of redirectCases) {
      await expect(
        pool.render({
          url,
          userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
        }),
      ).rejects.toMatchObject({
        name: 'FetchServiceError',
        code: expectedCode,
      });
    }
  });

  it('blocks HTTP and HTTPS iframes to private IPs and 169.254.169.254', async () => {
    canaryHits = 0;
    const beforeLen = blockedEvents.length;

    await pool.render({
      url: 'http://public.example/iframe-blocked',
      waitUntil: 'load',
      userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
    });

    await pool.render({
      url: 'https://public.example/https-iframe-blocked',
      waitUntil: 'load',
      userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
    });

    expect(canaryHits).toBe(0);
    const newBlocks = blockedEvents.slice(beforeLen).map((b) => b.url);
    expect(newBlocks.some((u) => u.includes(`127.0.0.1:${canaryPort}`))).toBe(true);
    expect(newBlocks.some((u) => u.includes('169.254.169.254'))).toBe(true);
    expect(newBlocks.some((u) => u.includes('10.0.0.1'))).toBe(true);
    expect(newBlocks.some((u) => u === 'https://10.0.0.1:443')).toBe(true);
    expect(newBlocks.some((u) => u === 'https://169.254.169.254:443')).toBe(true);
  });

  it('blocks page JS fetch, XHR, WebSocket, and window.open to 127.0.0.1, 169.254.169.254, and *.ts.net', async () => {
    canaryHits = 0;
    const beforeLen = blockedEvents.length;

    const res = await pool.render({
      url: 'http://public.example/js-egress-test',
      waitUntil: 'load',
      waitSelector: '#results[data-done="true"]',
      userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
    });

    // Wait briefly if async script inside page just finished setting #results
    expect(canaryHits).toBe(0);
    const parsed = JSON.parse(res.text) as Record<
      string,
      { fetchBlocked: boolean; xhrBlocked: boolean; wsBlocked: boolean; popupBlocked: boolean }
    >;

    for (const key of ['loopback', 'loopback_80', 'metadata', 'tailnet']) {
      expect(parsed[key]?.fetchBlocked).toBe(true);
      expect(parsed[key]?.xhrBlocked).toBe(true);
      expect(parsed[key]?.wsBlocked).toBe(true);
      expect(parsed[key]?.popupBlocked).toBe(true);
    }

    const newBlocks = blockedEvents.slice(beforeLen).map((b) => b.url);
    expect(newBlocks.some((u) => u.includes('127.0.0.1'))).toBe(true);
    expect(newBlocks.some((u) => u.includes('169.254.169.254'))).toBe(true);
    expect(newBlocks.some((u) => u.includes('secret.ts.net'))).toBe(true);
  });

  it('returns blocked_by_site on 403 and 429 in render mode without auto-retrying', async () => {
    renderBlockedHits = 0;

    await expect(
      pool.render({
        url: 'http://public.example/forbidden-403',
        userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
      }),
    ).rejects.toMatchObject({ code: 'blocked_by_site' });

    await expect(
      pool.render({
        url: 'http://public.example/ratelimit-429',
        userAgent: 'NamekartFetch/1.0 (+https://example.com/bot)',
      }),
    ).rejects.toMatchObject({ code: 'blocked_by_site' });

    expect(renderBlockedHits).toBe(2);
  });
});
