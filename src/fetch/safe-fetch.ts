import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { Agent, type Dispatcher } from 'undici';
import {
  extractContent,
  FetchServiceError,
  isBotChallengeResponse,
  sha256Prefixed,
  type FetchErrorCode,
  type IncludeField,
} from './extract.js';
import { filterNoise } from './noise.js';
import type { DomainRateLimiter } from './rate-limit.js';
import { isDenylistedHostname, type RobotsChecker } from './robots.js';
import {
  SsrfError,
  systemDnsLookup,
  vetUrl,
  type DnsLookupFn,
  type VettedTarget,
} from './ssrf.js';

export { FetchServiceError, type FetchErrorCode, type IncludeField };

export interface SafeFetchRequest {
  url: string;
  include?: IncludeField[];
  /** Limits are passed in from config; there are no fallbacks in this module. */
  maxBytes: number;
  timeoutMs: number;
  userAgent: string;
  maxDecompressedBytes: number;
  maxRedirects: number;
  /** Extracted-text cap (FETCH_MAX_TEXT_BYTES); omitted means the extractor's config default. */
  maxTextBytes?: number;
  robotsChecker?: RobotsChecker;
  rateLimiter?: DomainRateLimiter;
}

export interface InternalStaticResult {
  url: string;
  status: number;
  headers: Record<string, string>;
  contentType: string;
  body: string;
  bytes: number;
}

export interface SafeFetchResult {
  id: string;
  requested_url: string;
  final_url: string;
  redirects: string[];
  status: number;
  mode_used: 'static';
  content_type: string;
  bytes: number;
  truncated: boolean;
  fetched_at: string;
  timing_ms: {
    dns: number;
    total: number;
  };
  title: string | null;
  text: string;
  html: string | null;
  links?: Array<{ href: string; text: string }>;
  meta?: Record<string, string>;
  content_hash: string;
  text_hash: string;
  internal: InternalStaticResult;
}

/**
 * Code-only test hooks for offline unit/integration suites.
 * Never read from process.env or runtime config; defaults strictly to production behavior.
 */
export interface SafeFetchTestHooks {
  dnsLookup?: DnsLookupFn;
  createDispatcher?: (vetted: VettedTarget) => Dispatcher;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function createPinnedDispatcher(vetted: VettedTarget, timeoutMs: number): Agent {
  return new Agent({
    connect: {
      timeout: timeoutMs,
      lookup: (_hostname, options, callback) => {
        if (options && typeof options === 'object' && options.all) {
          callback(null, [{ address: vetted.pinnedIp, family: vetted.pinnedFamily }]);
          return;
        }
        callback(null, vetted.pinnedIp, vetted.pinnedFamily);
      },
    },
  });
}

function normalizeHeaders(
  rawHeaders: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

async function readStreamWithCaps(
  bodyStream: Readable,
  contentEncoding: string | undefined,
  maxWireBytes: number,
  maxDecompressedBytes: number,
  signal: AbortSignal,
): Promise<{ wireBytes: number; bodyBuffer: Buffer }> {
  let wireBytes = 0;
  let decompressedBytes = 0;
  const chunks: Buffer[] = [];

  const encoding = (contentEncoding ?? '').trim().toLowerCase();
  let decoder: NodeJS.ReadWriteStream | null = null;
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    decoder = zlib.createGunzip();
  } else if (encoding === 'deflate') {
    decoder = zlib.createInflate();
  } else if (encoding === 'br') {
    decoder = zlib.createBrotliDecompress();
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      bodyStream.destroy();
      if (decoder && 'destroy' in decoder && typeof decoder.destroy === 'function') {
        decoder.destroy();
      }
      reject(err);
    };

    const onAbort = () => {
      fail(new FetchServiceError('timeout', 'Request timed out while reading response body', 504));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };

    bodyStream.on('data', (chunk: Buffer) => {
      wireBytes += chunk.length;
      if (wireBytes > maxWireBytes) {
        cleanup();
        fail(
          new FetchServiceError(
            'too_large',
            `Response exceeded wire limit of ${maxWireBytes} bytes`,
            413,
          ),
        );
      }
    });

    bodyStream.on('error', (err) => {
      cleanup();
      fail(err);
    });

    const outputStream: NodeJS.ReadableStream = decoder ? bodyStream.pipe(decoder) : bodyStream;

    if (decoder) {
      decoder.on('error', () => {
        cleanup();
        fail(new FetchServiceError('render_failed', 'Failed to decode compressed response body', 502));
      });
    }

    outputStream.on('data', (chunk: Buffer) => {
      decompressedBytes += chunk.length;
      if (decompressedBytes > maxDecompressedBytes) {
        cleanup();
        fail(
          new FetchServiceError(
            'too_large',
            `Decompressed response exceeded limit of ${maxDecompressedBytes} bytes`,
            413,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });

    outputStream.on('end', () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        wireBytes,
        bodyBuffer: Buffer.concat(chunks),
      });
    });

    outputStream.on('error', (err) => {
      cleanup();
      fail(err);
    });
  });
}

/**
 * Safe static HTTP/HTTPS fetcher with Layer 1 SSRF protection, pinned DNS,
 * manual redirect re-vetting (max 5 hops, including robots.txt per hop), and byte/time limits.
 */
export async function safeFetchStatic(
  request: SafeFetchRequest,
  testHooks?: SafeFetchTestHooks,
): Promise<SafeFetchResult> {
  const totalStart = performance.now();
  const timeoutMs = request.timeoutMs;
  const maxWireBytes = request.maxBytes;
  const maxDecompressedBytes = request.maxDecompressedBytes;
  const maxRedirects = request.maxRedirects;
  const dnsLookup = testHooks?.dnsLookup ?? systemDnsLookup;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let currentUrl = request.url;
  const redirects: string[] = [];
  let totalDnsMs = 0;

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (hop > 0 && request.robotsChecker) {
        try {
          const hopHost = new URL(currentUrl).hostname;
          if (isDenylistedHostname(hopHost)) {
            throw new FetchServiceError(
              'robots_disallowed',
              `Domain is on the hard denylist: ${hopHost}`,
              403,
              undefined,
              undefined,
              'denylist',
            );
          }
        } catch (err) {
          if (err instanceof FetchServiceError) throw err;
        }
      }

      let vetted: VettedTarget;
      try {
        vetted = await vetUrl(currentUrl, dnsLookup);
      } catch (err) {
        if (err instanceof SsrfError) {
          throw new FetchServiceError(err.code, err.message, 400);
        }
        throw err;
      }
      totalDnsMs += vetted.dnsMs;

      if (hop > 0 && request.robotsChecker) {
        const hopRobots = await request.robotsChecker.checkUrl(currentUrl);
        if (request.rateLimiter) {
          const remainingMs = timeoutMs - Math.round(performance.now() - totalStart);
          await request.rateLimiter.acquire(vetted.hostname, hopRobots.crawlDelayMs, remainingMs);
        }
      }

      const ownDispatcher = !testHooks?.createDispatcher;
      const dispatcher = testHooks?.createDispatcher
        ? testHooks.createDispatcher(vetted)
        : createPinnedDispatcher(vetted, timeoutMs);

      try {
        const response = await dispatcher.request({
          origin: vetted.url.origin,
          path: `${vetted.url.pathname}${vetted.url.search}` || '/',
          method: 'GET',
          headers: {
            'user-agent': request.userAgent,
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'accept-encoding': 'gzip, deflate, br',
          },
          signal: controller.signal,
        });

        const headers = normalizeHeaders(
          response.headers as Record<string, string | string[] | undefined>,
        );

        if (REDIRECT_STATUSES.has(response.statusCode)) {
          // Drain redirect response body without buffering before following hop.
          response.body.resume();
          const location = headers['location'];
          if (!location) {
            throw new FetchServiceError(
              'render_failed',
              `Redirect ${response.statusCode} missing Location header`,
              502,
            );
          }
          if (hop >= maxRedirects) {
            throw new FetchServiceError(
              'render_failed',
              `Exceeded maximum redirect limit of ${maxRedirects}`,
              502,
            );
          }
          let nextUrl: string;
          try {
            nextUrl = new URL(location, vetted.url).toString();
          } catch {
            throw new FetchServiceError('bad_scheme', 'Malformed redirect Location URL', 400);
          }
          redirects.push(nextUrl);
          currentUrl = nextUrl;
          continue;
        }

        const { wireBytes, bodyBuffer } = await readStreamWithCaps(
          response.body,
          headers['content-encoding'],
          maxWireBytes,
          maxDecompressedBytes,
          controller.signal,
        );

        if (headers['retry-after'] && (response.statusCode === 429 || response.statusCode === 503)) {
          request.rateLimiter?.recordRetryAfter(vetted.hostname, headers['retry-after']);
        }

        const bodyText = bodyBuffer.toString('utf8');
        if (isBotChallengeResponse(response.statusCode, headers, bodyText)) {
          throw new FetchServiceError(
            'blocked_by_site',
            `Target returned status ${response.statusCode} or bot challenge`,
            422,
            undefined,
            response.statusCode,
          );
        }

        const contentType = headers['content-type']?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
        const includeSet = new Set<IncludeField>(request.include ?? ['text']);
        includeSet.add('text');

        const extracted = extractContent(bodyText, contentType, includeSet, request.maxTextBytes);
        const { cleanText } = filterNoise(extracted.text);
        const totalMs = Math.round(performance.now() - totalStart);
        const id = `ftc_${crypto.randomBytes(12).toString('hex')}`;

        const internal: InternalStaticResult = {
          url: vetted.url.toString(),
          status: response.statusCode,
          headers,
          contentType,
          body: bodyText,
          bytes: wireBytes,
        };

        return {
          id,
          requested_url: request.url,
          final_url: vetted.url.toString(),
          redirects,
          status: response.statusCode,
          mode_used: 'static',
          content_type: contentType,
          bytes: wireBytes,
          truncated: extracted.truncated,
          fetched_at: new Date().toISOString(),
          timing_ms: {
            dns: totalDnsMs,
            total: totalMs,
          },
          title: extracted.title,
          text: extracted.text,
          html: extracted.html,
          ...(extracted.links !== undefined ? { links: extracted.links } : {}),
          ...(extracted.meta !== undefined ? { meta: extracted.meta } : {}),
          content_hash: sha256Prefixed(bodyBuffer),
          text_hash: sha256Prefixed(cleanText),
          internal,
        };
      } catch (err) {
        if (err instanceof FetchServiceError) {
          throw err;
        }
        if (controller.signal.aborted) {
          throw new FetchServiceError('timeout', `Request timed out after ${timeoutMs}ms`, 504);
        }
        throw new FetchServiceError(
          'render_failed',
          err instanceof Error ? err.message : 'Static fetch failed',
          502,
        );
      } finally {
        if (ownDispatcher) {
          await dispatcher.close().catch(() => {});
        }
      }
    }

    throw new FetchServiceError('render_failed', 'Exceeded redirect loop limit', 502);
  } finally {
    clearTimeout(timer);
  }
}
