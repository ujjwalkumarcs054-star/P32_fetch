import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { FetchServiceError, type RobotsBlockReason } from './extract.js';
import { isDenylistedHostname, type RobotsChecker } from './robots.js';
import { SsrfError, systemDnsLookup, vetUrl, type DnsLookupFn, type VettedTarget } from './ssrf.js';

export interface BlockedProxyEvent {
  url: string;
  method: string;
  code: string;
  message: string;
  robotsReason?: RobotsBlockReason;
}

export interface FilteringProxyTestHooks {
  dnsLookup?: DnsLookupFn;
  connectOverride?: (vetted: VettedTarget) => { host: string; port: number };
  onBlocked?: (event: BlockedProxyEvent) => void;
}

export interface FilteringProxyOptions extends FilteringProxyTestHooks {
  robotsChecker?: RobotsChecker;
  /** Idle timeout (ms) for proxied upstream HTTP requests and CONNECT tunnels; passed in from config. */
  idleTimeoutMs: number;
}

export interface FilteringProxy {
  port: number;
  url: string;
  close(): Promise<void>;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed || trimmed.includes('@') || trimmed.includes('/') || trimmed.includes('\\')) {
    return null;
  }

  // [ipv6]:port
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1 || trimmed[closeIdx + 1] !== ':') {
      return null;
    }
    const host = trimmed.slice(0, closeIdx + 1);
    const portStr = trimmed.slice(closeIdx + 2);
    if (!/^\d+$/.test(portStr)) {
      return null;
    }
    const port = Number.parseInt(portStr, 10);
    if (port < 1 || port > 65535) {
      return null;
    }
    return { host, port };
  }

  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx <= 0) {
    return null;
  }
  const host = trimmed.slice(0, colonIdx);
  const portStr = trimmed.slice(colonIdx + 1);
  if (!host || host.includes(':') || !/^\d+$/.test(portStr)) {
    return null;
  }
  const port = Number.parseInt(portStr, 10);
  if (port < 1 || port > 65535) {
    return null;
  }
  return { host, port };
}

function sanitizeOutgoingHeaders(
  incoming: http.IncomingHttpHeaders,
  hostHeader: string,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = { host: hostHeader };
  for (const [rawKey, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || key === 'host') {
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * Layer 2 SSRF guard: local filtering forward proxy for Chromium.
 * Vets every HTTP request URL and every HTTPS CONNECT host:port through ssrf.ts
 * and pins upstream sockets directly to the vetted IP so Chromium never resolves DNS.
 */
export async function startFilteringProxy(
  testHooks: FilteringProxyOptions,
): Promise<FilteringProxy> {
  const dnsLookup = testHooks?.dnsLookup ?? systemDnsLookup;
  const activeSockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    void (async () => {
      const targetUrl = req.url ?? '';
      if (!targetUrl.toLowerCase().startsWith('http://')) {
        const code = targetUrl.includes('://') ? 'bad_scheme' : 'blocked_address';
        testHooks?.onBlocked?.({
          url: targetUrl,
          method: req.method ?? 'GET',
          code,
          message: `Disallowed proxy HTTP target: ${targetUrl}`,
        });
        res.writeHead(403, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: code, message: 'Only http:// proxy requests are allowed' }));
        return;
      }

      let vetted: VettedTarget;
      try {
        vetted = await vetUrl(targetUrl, dnsLookup);
      } catch (err) {
        const code = err instanceof SsrfError ? err.code : 'blocked_address';
        const message = err instanceof Error ? err.message : 'Blocked target';
        testHooks?.onBlocked?.({
          url: targetUrl,
          method: req.method ?? 'GET',
          code,
          message,
        });
        res.writeHead(403, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: code, message }));
        return;
      }

      if (isDenylistedHostname(vetted.hostname)) {
        const message = `Domain is on the hard denylist: ${vetted.hostname}`;
        testHooks?.onBlocked?.({
          url: targetUrl,
          method: req.method ?? 'GET',
          code: 'robots_disallowed',
          message,
          robotsReason: 'denylist',
        });
        res.writeHead(403, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ error: 'robots_disallowed', robots_reason: 'denylist', message }));
        return;
      }

      const acceptHeader = typeof req.headers['accept'] === 'string' ? req.headers['accept'] : '';
      if (testHooks?.robotsChecker && acceptHeader.includes('text/html')) {
        try {
          await testHooks.robotsChecker.checkUrl(targetUrl);
        } catch (err) {
          const code = err instanceof FetchServiceError ? err.code : 'robots_disallowed';
          const robotsReason = err instanceof FetchServiceError ? err.robotsReason : undefined;
          const message = err instanceof Error ? err.message : 'Disallowed by robots.txt';
          testHooks?.onBlocked?.({
            url: targetUrl,
            method: req.method ?? 'GET',
            code,
            message,
            ...(robotsReason ? { robotsReason } : {}),
          });
          res.writeHead(403, { 'content-type': 'application/json', connection: 'close' });
          res.end(
            JSON.stringify({
              error: code,
              ...(robotsReason ? { robots_reason: robotsReason } : {}),
              message,
            }),
          );
          return;
        }
      }

      const override = testHooks?.connectOverride?.(vetted);
      const connectHost = override?.host ?? vetted.pinnedIp;
      const connectPort = override?.port ?? vetted.port;

      const upstreamReq = http.request(
        {
          host: connectHost,
          port: connectPort,
          method: req.method ?? 'GET',
          path: `${vetted.url.pathname}${vetted.url.search}` || '/',
          headers: sanitizeOutgoingHeaders(req.headers, vetted.url.host),
          // Pin directly to vetted IP; never fall back to OS DNS.
          lookup: (_hostname, options, callback) => {
            const family = net.isIP(connectHost) === 6 ? 6 : 4;
            if (options && typeof options === 'object' && options.all) {
              callback(null, [{ address: connectHost, family }]);
              return;
            }
            callback(null, connectHost, family);
          },
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        },
      );

      upstreamReq.setTimeout(testHooks.idleTimeoutMs, () => {
        upstreamReq.destroy(new Error('Upstream HTTP request timed out'));
      });

      upstreamReq.on('error', () => {
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ error: 'render_failed', message: 'Upstream request failed' }));
        } else {
          res.destroy();
        }
      });

      req.on('aborted', () => upstreamReq.destroy());
      req.pipe(upstreamReq);
    })();
  });

  server.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.once('close', () => activeSockets.delete(socket));
  });

  // HTTPS / WSS requests are vetted at CONNECT time on host:port.
  server.on('connect', (req, clientSocket, head) => {
    activeSockets.add(clientSocket as net.Socket);
    clientSocket.once('close', () => activeSockets.delete(clientSocket as net.Socket));

    void (async () => {
      const authority = req.url ?? '';
      const parsedAuth = parseConnectAuthority(authority);
      if (!parsedAuth) {
        testHooks?.onBlocked?.({
          url: `https://${authority}`,
          method: 'CONNECT',
          code: 'blocked_address',
          message: `Malformed CONNECT authority: ${authority}`,
        });
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      let vetted: VettedTarget;
      try {
        vetted = await vetUrl(`https://${parsedAuth.host}:${parsedAuth.port}/`, dnsLookup);
      } catch (err) {
        const code = err instanceof SsrfError ? err.code : 'blocked_address';
        const message = err instanceof Error ? err.message : 'Blocked CONNECT target';
        testHooks?.onBlocked?.({
          url: `https://${authority}`,
          method: 'CONNECT',
          code,
          message,
        });
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      if (isDenylistedHostname(vetted.hostname)) {
        testHooks?.onBlocked?.({
          url: `https://${authority}`,
          method: 'CONNECT',
          code: 'robots_disallowed',
          message: `Domain is on the hard denylist: ${vetted.hostname}`,
        });
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
        return;
      }

      const override = testHooks?.connectOverride?.(vetted);
      const connectHost = override?.host ?? vetted.pinnedIp;
      const connectPort = override?.port ?? vetted.port;

      const upstreamSocket = net.connect({
        host: connectHost,
        port: connectPort,
      });
      activeSockets.add(upstreamSocket);
      upstreamSocket.once('close', () => activeSockets.delete(upstreamSocket));

      upstreamSocket.setTimeout(testHooks.idleTimeoutMs, () => {
        upstreamSocket.destroy();
        clientSocket.destroy();
      });

      upstreamSocket.once('connect', () => {
        if (clientSocket.destroyed) {
          upstreamSocket.destroy();
          return;
        }
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          upstreamSocket.write(head);
        }
        upstreamSocket.pipe(clientSocket);
        clientSocket.pipe(upstreamSocket);
      });

      upstreamSocket.on('error', () => {
        if (!clientSocket.destroyed) {
          clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
          clientSocket.destroy();
        }
      });

      clientSocket.on('error', () => {
        upstreamSocket.destroy();
      });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    url: `http://127.0.0.1:${addr.port}`,
    async close(): Promise<void> {
      for (const socket of activeSockets) {
        socket.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
