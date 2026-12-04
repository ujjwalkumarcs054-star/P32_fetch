import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { Agent } from 'undici';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FetchServiceError, type RobotsBlockReason } from '../src/fetch/extract.js';
import { RobotsChecker } from '../src/fetch/robots.js';
import type { SafeFetchTestHooks } from '../src/fetch/safe-fetch.js';
import type { DnsLookupFn } from '../src/fetch/ssrf.js';

/**
 * Offline unit coverage for every bounded robots_reason bucket produced by RobotsChecker.
 * Robots allow/deny behaviour is unchanged: every scenario below must still fail closed
 * (robots_disallowed, HTTP 403); only the recorded sub-reason is asserted here.
 */
describe('robots_reason buckets (RobotsChecker, offline fixtures)', { timeout: 30_000 }, () => {
  type Mode =
    | 'ua_disallow'
    | 'star_disallow'
    | '401'
    | '403'
    | '500'
    | '503'
    | '429'
    | '418'
    | 'hang'
    | 'too_large'
    | 'reset';

  let server: http.Server;
  let port: number;
  let closedPort: number;
  let mode: Mode = 'star_disallow';
  const openSockets = new Set<net.Socket>();

  const dnsLookup: DnsLookupFn = async () => [{ address: '93.184.216.34', family: 4 }];

  function hooksFor(targetPort: number): SafeFetchTestHooks {
    return {
      dnsLookup,
      createDispatcher: () =>
        new Agent({
          connect: (_opts, cb) => {
            const socket = net.connect(targetPort, '127.0.0.1', () => cb(null, socket));
            socket.once('error', (err) => cb(err, null));
            return socket;
          },
        }),
    };
  }

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url !== '/robots.txt') {
        res.writeHead(404);
        res.end('nope');
        return;
      }
      switch (mode) {
        case 'ua_disallow':
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('User-agent: NamekartFetch\nDisallow: /\n\nUser-agent: *\nAllow: /\n');
          return;
        case 'star_disallow':
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('User-agent: *\nDisallow: /\n');
          return;
        case '401':
        case '403':
        case '500':
        case '503':
        case '429':
        case '418':
          res.writeHead(Number(mode), { 'content-type': 'text/plain' });
          res.end('status body that must never be recorded');
          return;
        case 'too_large':
          res.writeHead(200, { 'content-type': 'text/plain' });
          // 600 KB > the 512 KB robots.txt wire cap
          res.end('# padding\n'.repeat(60_000));
          return;
        case 'reset':
          req.socket.destroy();
          return;
        case 'hang':
          // never respond; the checker's own fetch timeout must fire
          return;
      }
    });
    server.on('connection', (s) => {
      openSockets.add(s);
      s.on('close', () => openSockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;

    // A port that is guaranteed closed: listen, record, close.
    const tmp = net.createServer();
    await new Promise<void>((resolve) => tmp.listen(0, '127.0.0.1', () => resolve()));
    closedPort = (tmp.address() as AddressInfo).port;
    await new Promise<void>((resolve) => tmp.close(() => resolve()));
  });

  afterAll(async () => {
    for (const s of openSockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function reasonFor(
    scenario: Mode | 'refused',
    opts?: { fetchTimeoutMs?: number },
  ): Promise<RobotsBlockReason | undefined> {
    if (scenario !== 'refused') mode = scenario;
    const checker = new RobotsChecker({
      userAgent: 'NamekartFetch/1.0 (+https://bot.namekart-test.invalid/bot)',
      testHooks: hooksFor(scenario === 'refused' ? closedPort : port),
      ...(opts?.fetchTimeoutMs ? { fetchTimeoutMs: opts.fetchTimeoutMs } : {}),
    });
    try {
      await checker.checkUrl('http://bucket.example/page');
    } catch (err) {
      expect(err).toBeInstanceOf(FetchServiceError);
      const fe = err as FetchServiceError;
      // Allow/deny behaviour unchanged: always robots_disallowed / 403 (fail closed)
      expect(fe.code).toBe('robots_disallowed');
      expect(fe.httpStatus).toBe(403);
      // The sub-reason is a bounded enum value, never the upstream body or a URL
      expect(fe.message).not.toContain('status body that must never be recorded');
      return fe.robotsReason;
    }
    throw new Error(`expected robots_disallowed for scenario ${scenario}`);
  }

  it('explicit Disallow for our user-agent group -> disallow_user_agent', async () => {
    expect(await reasonFor('ua_disallow')).toBe('disallow_user_agent');
  });

  it('Disallow in the * group -> disallow_wildcard', async () => {
    expect(await reasonFor('star_disallow')).toBe('disallow_wildcard');
  });

  it('robots.txt HTTP 401 -> robots_http_401_403', async () => {
    expect(await reasonFor('401')).toBe('robots_http_401_403');
  });

  it('robots.txt HTTP 403 -> robots_http_401_403', async () => {
    expect(await reasonFor('403')).toBe('robots_http_401_403');
  });

  it('robots.txt HTTP 500 and 503 -> robots_http_5xx', async () => {
    expect(await reasonFor('500')).toBe('robots_http_5xx');
    expect(await reasonFor('503')).toBe('robots_http_5xx');
  });

  it('robots.txt HTTP 429 -> robots_http_429', async () => {
    expect(await reasonFor('429')).toBe('robots_http_429');
  });

  it('other unexpected robots.txt status (418) -> robots_http_other', async () => {
    expect(await reasonFor('418')).toBe('robots_http_other');
  });

  it('robots.txt that never responds -> robots_timeout', async () => {
    expect(await reasonFor('hang', { fetchTimeoutMs: 250 })).toBe('robots_timeout');
  });

  it('connection refused -> robots_connection_error', async () => {
    expect(await reasonFor('refused')).toBe('robots_connection_error');
  });

  it('connection reset by peer -> robots_connection_error', async () => {
    expect(await reasonFor('reset')).toBe('robots_connection_error');
  });

  it('robots.txt over the size cap (too_large) -> robots_too_large (own bucket; still fail-closed 403)', async () => {
    expect(await reasonFor('too_large')).toBe('robots_too_large');
  });

  it('hard denylist host -> denylist', async () => {
    const checker = new RobotsChecker({
      userAgent: 'NamekartFetch/1.0 (+https://bot.namekart-test.invalid/bot)',
      testHooks: hooksFor(port),
    });
    await expect(checker.checkUrl('https://www.linkedin.com/in/x')).rejects.toMatchObject({
      code: 'robots_disallowed',
      robotsReason: 'denylist',
    });
  });
});
