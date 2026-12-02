import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { AppConfig } from '../config.js';
import { makeAuthHook, type FetchMode, type TokenStore } from '../shared/auth.js';
import type { BrowserPool, RenderResult, WaitUntilOption } from './browser-pool.js';
import { FetchServiceError, isEmptyJsShell, type IncludeField } from './extract.js';
import { safeFetchStatic, type SafeFetchResult, type SafeFetchTestHooks } from './safe-fetch.js';

interface FetchBody {
  url?: unknown;
  mode?: unknown;
  wait_until?: unknown;
  wait_selector?: unknown;
  include?: unknown;
  max_bytes?: unknown;
  timeout_ms?: unknown;
  screenshot?: unknown;
  snapshot_key?: unknown;
}

export interface FetchRouteDeps {
  config: AppConfig;
  pool: Pool | null;
  tokenStore: TokenStore;
  browserPool: BrowserPool;
  testHooks?: SafeFetchTestHooks;
}

const VALID_MODES = new Set<FetchMode>(['static', 'render', 'auto']);
const VALID_WAIT_UNTIL = new Set<WaitUntilOption>(['domcontentloaded', 'load', 'networkidle']);
const VALID_INCLUDES = new Set<IncludeField>(['text', 'html', 'links', 'meta']);

async function logFetchAttempt(
  pool: Pool | null,
  entry: {
    id: string;
    callerName: string;
    requestedUrl: string;
    finalUrl: string | null;
    status: number | null;
    modeUsed: string;
    contentType: string | null;
    bytes: number;
    truncated: boolean;
    dnsMs: number | null;
    totalMs: number;
    contentHash: string | null;
    textHash: string | null;
    errorCode: string | null;
  },
): Promise<void> {
  if (!pool) return;
  await pool.query(
    `INSERT INTO "fetch".fetch_logs
      (id, caller_name, requested_url, final_url, status, mode_used, content_type, bytes, truncated, dns_ms, total_ms, content_hash, text_hash, error_code)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [
      entry.id,
      entry.callerName,
      entry.requestedUrl,
      entry.finalUrl,
      entry.status,
      entry.modeUsed,
      entry.contentType,
      entry.bytes,
      entry.truncated,
      entry.dnsMs,
      entry.totalMs,
      entry.contentHash,
      entry.textHash,
      entry.errorCode,
    ],
  );
}

export async function registerFetchRoutes(
  app: FastifyInstance,
  deps: FetchRouteDeps,
): Promise<void> {
  const requireAuth = makeAuthHook(deps.tokenStore);

  // TODO (Phase 3): robots.txt enforcement and per-domain rate limiting are not yet wired.
  // Until Phase 3 is implemented, only demo POST /v1/fetch against the local fixture server.
  app.post<{ Body: FetchBody }>(
    '/v1/fetch',
    { preHandler: requireAuth },
    async (request, reply) => {
      const caller = request.caller!;
      const body = request.body ?? {};

      if (typeof body.url !== 'string' || body.url.trim() === '') {
        return reply.code(400).send({
          error: 'bad_scheme',
          message: 'Field "url" must be a non-empty string',
        });
      }

      const modeRaw = body.mode ?? 'static';
      if (typeof modeRaw !== 'string' || !VALID_MODES.has(modeRaw as FetchMode)) {
        return reply.code(400).send({
          error: 'render_failed',
          message: 'Field "mode" must be one of: static, render, auto',
        });
      }
      const mode = modeRaw as FetchMode;

      if (!caller.allowedModes.includes(mode)) {
        return reply.code(403).send({
          error: 'unauthorized',
          message: `Caller "${caller.callerName}" is not permitted to use mode "${mode}"`,
        });
      }

      let waitUntil: WaitUntilOption = 'load';
      if (body.wait_until !== undefined) {
        if (
          typeof body.wait_until !== 'string' ||
          !VALID_WAIT_UNTIL.has(body.wait_until as WaitUntilOption)
        ) {
          return reply.code(400).send({
            error: 'render_failed',
            message: 'Field "wait_until" must be one of: domcontentloaded, load, networkidle',
          });
        }
        waitUntil = body.wait_until as WaitUntilOption;
      }

      let waitSelector: string | undefined;
      if (body.wait_selector !== undefined) {
        if (typeof body.wait_selector !== 'string' || body.wait_selector.trim() === '') {
          return reply.code(400).send({
            error: 'render_failed',
            message: 'Field "wait_selector" must be a non-empty string',
          });
        }
        waitSelector = body.wait_selector;
      }

      let include: IncludeField[] = ['text'];
      if (body.include !== undefined) {
        if (
          !Array.isArray(body.include) ||
          body.include.some((f) => typeof f !== 'string' || !VALID_INCLUDES.has(f as IncludeField))
        ) {
          return reply.code(400).send({
            error: 'render_failed',
            message: 'Field "include" must be an array of: text, html, links, meta',
          });
        }
        include = body.include as IncludeField[];
      }

      let requestedMaxBytes = Math.min(deps.config.defaultMaxBytes, caller.maxBytes);
      if (body.max_bytes !== undefined) {
        if (
          typeof body.max_bytes !== 'number' ||
          !Number.isInteger(body.max_bytes) ||
          body.max_bytes <= 0
        ) {
          return reply.code(400).send({
            error: 'too_large',
            message: 'Field "max_bytes" must be a positive integer',
          });
        }
        requestedMaxBytes = Math.min(body.max_bytes, caller.maxBytes, deps.config.defaultMaxBytes);
      }

      let timeoutMs =
        mode === 'render'
          ? deps.config.renderDefaultTimeoutMs
          : deps.config.defaultTimeoutMs;
      if (body.timeout_ms !== undefined) {
        if (
          typeof body.timeout_ms !== 'number' ||
          !Number.isInteger(body.timeout_ms) ||
          body.timeout_ms <= 0
        ) {
          return reply.code(400).send({
            error: 'timeout',
            message: 'Field "timeout_ms" must be a positive integer',
          });
        }
        timeoutMs = Math.min(body.timeout_ms, deps.config.maxTimeoutMs);
      }

      const startTime = performance.now();
      try {
        let result: SafeFetchResult | RenderResult;

        if (mode === 'static') {
          result = await safeFetchStatic(
            {
              url: body.url,
              include,
              maxBytes: requestedMaxBytes,
              timeoutMs,
              userAgent: deps.config.userAgent,
              maxDecompressedBytes: deps.config.maxDecompressedBytes,
            },
            deps.testHooks,
          );
        } else if (mode === 'render') {
          result = await deps.browserPool.render({
            url: body.url,
            waitUntil,
            ...(waitSelector !== undefined ? { waitSelector } : {}),
            include,
            maxBytes: requestedMaxBytes,
            timeoutMs,
            userAgent: deps.config.userAgent,
          });
        } else {
          // auto = static first, render if body is an empty JS shell
          const staticRes = await safeFetchStatic(
            {
              url: body.url,
              include,
              maxBytes: requestedMaxBytes,
              timeoutMs: Math.min(timeoutMs, deps.config.defaultTimeoutMs),
              userAgent: deps.config.userAgent,
              maxDecompressedBytes: deps.config.maxDecompressedBytes,
            },
            deps.testHooks,
          );

          const isHtml =
            staticRes.content_type.includes('text/html') ||
            staticRes.content_type.includes('application/xhtml+xml');

          if (
            isHtml &&
            staticRes.status >= 200 &&
            staticRes.status < 400 &&
            isEmptyJsShell(staticRes.internal.body, staticRes.text)
          ) {
            const renderTimeoutMs =
              body.timeout_ms !== undefined
                ? timeoutMs
                : deps.config.renderDefaultTimeoutMs;
            result = await deps.browserPool.render({
              url: body.url,
              waitUntil,
              ...(waitSelector !== undefined ? { waitSelector } : {}),
              include,
              maxBytes: requestedMaxBytes,
              timeoutMs: renderTimeoutMs,
              userAgent: deps.config.userAgent,
            });
          } else {
            result = staticRes;
          }
        }

        await logFetchAttempt(deps.pool, {
          id: result.id,
          callerName: caller.callerName,
          requestedUrl: result.requested_url,
          finalUrl: result.final_url,
          status: result.status,
          modeUsed: result.mode_used,
          contentType: result.content_type,
          bytes: result.bytes,
          truncated: result.truncated,
          dnsMs: result.timing_ms.dns,
          totalMs: result.timing_ms.total,
          contentHash: result.content_hash,
          textHash: result.text_hash,
          errorCode: null,
        });

        return reply.code(200).send({
          id: result.id,
          requested_url: result.requested_url,
          final_url: result.final_url,
          redirects: result.redirects,
          status: result.status,
          mode_used: result.mode_used,
          content_type: result.content_type,
          bytes: result.bytes,
          truncated: result.truncated,
          fetched_at: result.fetched_at,
          timing_ms: result.timing_ms,
          title: result.title,
          text: result.text,
          html: result.html,
          ...(result.links !== undefined ? { links: result.links } : {}),
          ...(result.meta !== undefined ? { meta: result.meta } : {}),
          content_hash: result.content_hash,
          text_hash: result.text_hash,
          robots: { allowed: true, checked_at: null },
          screenshot: null,
          snapshot_id: null,
          lander: null,
        });
      } catch (err) {
        const totalMs = Math.round(performance.now() - startTime);
        const errorCode = err instanceof FetchServiceError ? err.code : 'render_failed';
        const httpStatus = err instanceof FetchServiceError ? err.httpStatus : 500;
        const message = err instanceof Error ? err.message : 'Unexpected fetch error';

        if (err instanceof FetchServiceError && err.retryAfterSeconds !== undefined) {
          void reply.header('Retry-After', String(err.retryAfterSeconds));
        }

        await logFetchAttempt(deps.pool, {
          id: `ftc_${crypto.randomBytes(12).toString('hex')}`,
          callerName: caller.callerName,
          requestedUrl: body.url,
          finalUrl: null,
          status: null,
          modeUsed: mode,
          contentType: null,
          bytes: 0,
          truncated: false,
          dnsMs: null,
          totalMs,
          contentHash: null,
          textHash: null,
          errorCode,
        });

        return reply.code(httpStatus).send({
          error: errorCode,
          message,
        });
      }
    },
  );
}
